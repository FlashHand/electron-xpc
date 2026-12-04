import { contextBridge, ipcRenderer } from 'electron';
import { XpcBroadcastStream, XpcDirectStats, XpcHandleOptions, XpcPayload, XpcRendererApi } from '../shared/xpc.type';
import { XpcDirectClient, createXpcSession } from '../shared/xpcDirect.helper';
import { generateXpcId } from './xpcId.helper';

const XPC_REGISTER = '__xpc_register__';
const XPC_EXEC = '__xpc_exec__';
const XPC_FINISH = '__xpc_finish__';
const XPC_SUBSCRIBE = '__xpc_subscribe__';
const XPC_BROADCAST = '__xpc_broadcast__';
const XPC_BROADCAST_DISPATCH = '__xpc_broadcast_dispatch__';
// 1.4.0 direct ports (docs/features/direct-port.md)
const XPC_HELLO = '__xpc_hello__';
const XPC_PORT = '__xpc_port__';
const XPC_ROUTE = '__xpc_route__';
const XPC_PEER_GONE = '__xpc_peer_gone__';
/** The three channels this module listens on for direct ports. handle() / removeHandle() never touch them. */
const XPC_DIRECT_CHANNELS = new Set([XPC_PORT, XPC_ROUTE, XPC_PEER_GONE]);
const XPC_RESERVED_PREFIX = '__xpc_';

/**
 * Only the main frame's preload takes part in direct ports; a subframe keeps going through main. A sandboxed preload's
 * `process` has no isMainFrame, so fall back to the window: a subframe's `top` is another window. Main checks the
 * frame of every hello as well, so this only saves a subframe its listeners.
 */
const isMainFrame = ((): boolean => {
  const flag = (process as any).isMainFrame;
  if (typeof flag === 'boolean') return flag;
  const top = (globalThis as any).top;
  return top === undefined || top === null || top === globalThis;
})();

type XpcHandler = (payload: XpcPayload) => Promise<any>;

/** Global handlers map, extracted from XpcRenderer class */
export const xpcHandlers = new Map<string, XpcHandler>();

/** Global subscriber callbacks: handleName → callback */
const xpcSubscribers = new Map<string, (payload: XpcPayload) => void>();
let broadcastDispatchListenerSetup = false;
let directListenersSetup = false;

export type { XpcRendererApi } from '../shared/xpc.type';

/**
 * The 1.3.1 send path: ipcRenderer.invoke(__xpc_exec__), which blocks until the target finishes.
 */
const sendViaMain = async (handleName: string, params?: any): Promise<any> => {
  const payload: XpcPayload = {
    id: generateXpcId(),
    handleName,
    params,
    ret: null,
  };

  return await ipcRenderer.invoke(XPC_EXEC, payload);
};

/** The 1.3.1 broadcast path. `skip` is only added by an openBroadcast stream that reached some subscribers directly. */
const broadcastViaMain = (handleName: string, params: any, skip?: string[]): void => {
  ipcRenderer.send(XPC_BROADCAST, skip && skip.length > 0 ? { handleName, params, skip } : { handleName, params });
};

const directClient = new XpcDirectClient({
  sendViaMain,
  broadcastViaMain,
  getHandler: (handleName) => xpcHandlers.get(handleName),
  getSubscriber: (handleName) => xpcSubscribers.get(handleName),
  // A DOM MessagePort: assignment, so a port can never carry two listeners.
  bindPort: (port, onData) => {
    port.onmessage = (event: MessageEvent) => onData(event.data);
  },
  unbindPort: (port) => {
    port.onmessage = null;
  },
  generateId: generateXpcId,
  tag: 'xpcPreload',
});

/**
 * Register a handleName with the main process and bind a local async handler.
 * When another renderer calls send() with this handleName, xpcCenter will forward
 * the payload to this renderer, the handler executes, and result is sent back via __xpc_finish__.
 * `{ direct: true }` (1.4.0): later calls from other processes arrive over a direct port.
 */
const handle = (handleName: string, handler: XpcHandler, options?: XpcHandleOptions): void => {
  if (XPC_DIRECT_CHANNELS.has(handleName)) {
    console.error(`[xpcPreload] "${handleName}" is an internal channel and cannot be handled`);
    return;
  }
  let direct = options?.direct === true;
  if (direct && handleName.startsWith(XPC_RESERVED_PREFIX)) {
    // Same rule in every layer: registered, but not direct.
    console.error(`[xpcPreload] "${handleName}" is reserved and cannot be registered direct; registered without direct`);
    direct = false;
  }
  const directHere = direct && isMainFrame;

  // Remove existing listener to prevent stacking when the same handleName is re-registered
  if (xpcHandlers.has(handleName)) {
    ipcRenderer.removeAllListeners(handleName);
  }

  xpcHandlers.set(handleName, handler);
  directClient.serve(handleName, directHere);

  // Notify main process about this registration
  ipcRenderer.send(XPC_REGISTER, directHere ? { handleName, direct: true } : { handleName });

  // Listen for incoming handleName events forwarded by xpcCenter
  ipcRenderer.on(handleName, async (_event, payload: XpcPayload) => {
    let ret: any = null;
    const localHandler = xpcHandlers.get(handleName);
    if (localHandler) {
      try {
        ret = await localHandler(payload);
      } catch (error) {
        console.error('[xpcPreload.helper] error in', handleName, error);
        ret = null;
      }
    }
    // Send __xpc_finish__ back to main with result. No `params`: main reads only id and ret, and echoing
    // the request made main decode it a second time (docs/issues/finish-echoes-params.md).
    ipcRenderer.send(XPC_FINISH, {
      id: payload.id,
      handleName: payload.handleName,
      ret,
    } as XpcPayload);
  });
};

/**
 * Remove a registered handler.
 */
const removeHandle = (handleName: string): void => {
  if (XPC_DIRECT_CHANNELS.has(handleName)) {
    console.error(`[xpcPreload] "${handleName}" is an internal channel and cannot be removed`);
    return;
  }
  xpcHandlers.delete(handleName);
  directClient.serve(handleName, false);
  ipcRenderer.removeAllListeners(handleName);
};

/**
 * Send a message to another renderer (or any registered handler).
 * Through main by default (ipcRenderer.invoke(__xpc_exec__), which blocks until the target finishes); over a
 * direct port once main has routed this name to a direct owner (1.4.0).
 * Returns the ret value from the target handler, or null.
 */
const send = (handleName: string, params?: any): Promise<any> => directClient.send(handleName, params);

/**
 * Subscribe to a handleName. When another process broadcasts to this handleName,
 * the callback will be invoked with the full XpcPayload.
 * `{ direct: true }` (1.4.0): an openBroadcast stream reaches this subscription over a direct port.
 */
const subscribe = (handleName: string, callback: (payload: XpcPayload) => void, options?: XpcHandleOptions): void => {
  let direct = options?.direct === true;
  if (direct && handleName.startsWith(XPC_RESERVED_PREFIX)) {
    console.error(`[xpcPreload] "${handleName}" is reserved and cannot be subscribed direct; subscribed without direct`);
    direct = false;
  }
  // Overwrite is the intended semantics — it is what keeps a re-subscribing consumer from
  // accumulating listeners, which matters because there is deliberately no unsubscribe().
  // But it is silent, so TWO DIFFERENT consumers on one channel means the earlier one is
  // permanently dead with no error anywhere. Say so at the moment it happens.
  // See docs/issues/duplicate-subscribe-is-silent.md
  if (xpcSubscribers.has(handleName)) {
    console.warn(
      `[xpcPreload] subscriber for "${handleName}" overwritten — the previous callback will never run again. subscribe() keeps ONE callback per channel; use a relay if several consumers need this channel.`
    );
  }
  xpcSubscribers.set(handleName, callback);

  // Notify main process about this subscription
  ipcRenderer.send(XPC_SUBSCRIBE, direct && isMainFrame ? { handleName, direct: true } : { handleName });

  // Setup broadcast dispatch listener once
  if (!broadcastDispatchListenerSetup) {
    broadcastDispatchListenerSetup = true;
    ipcRenderer.on(XPC_BROADCAST_DISPATCH, (_event, payload: XpcPayload) => {
      const cb = xpcSubscribers.get(payload.handleName);
      if (cb) {
        try { cb(payload); } catch (_e) { /* ignore */ }
      }
    });
  }
};

/**
 * Broadcast to all subscribers of a handleName, excluding this renderer (self).
 * Fire-and-forget: does not wait for subscriber responses.
 */
const broadcast = (handleName: string, params?: any): void => {
  broadcastViaMain(handleName, params);
};

/**
 * Open a broadcast stream (1.4.0): resolves once ports to the direct subscribers are in place, so the stream's
 * messages to each subscriber keep their order. Subscribers without `direct` still receive through main.
 */
const openBroadcast = (handleName: string): Promise<XpcBroadcastStream> => directClient.openBroadcast(handleName);

/** Direct-port tables of this preload. */
const getStats = (): XpcDirectStats => directClient.getStats();

/**
 * The three direct-port channels: registered once per preload load, behind a flag, and only in the main frame.
 * Then hello with a new session, so main treats a reload as a new peer.
 */
const setupDirectPorts = (): void => {
  if (directListenersSetup || !isMainFrame) return;
  directListenersSetup = true;
  ipcRenderer.on(XPC_PORT, (event: any, message: { peer?: string }) => {
    directClient.onPort(message?.peer, event?.ports?.[0]);
  });
  ipcRenderer.on(XPC_ROUTE, (_event, message: any) => {
    directClient.onRoute(message);
  });
  ipcRenderer.on(XPC_PEER_GONE, (_event, message: { peer?: string }) => {
    directClient.onPeerGone(message?.peer);
  });
  ipcRenderer.send(XPC_HELLO, { session: createXpcSession(), direct: 1 });
};

/**
 * Returns a contextBridge-safe object for exposeInMainWorld.
 */
const createXpcRendererApi = (): XpcRendererApi => {
  return {
    handle: (handleName: string, handler: (payload: XpcPayload) => Promise<any>, options?: XpcHandleOptions): void => {
      handle(handleName, handler, options);
    },
    removeHandle: (handleName: string): void => {
      removeHandle(handleName);
    },
    send: (handleName: string, params?: any): Promise<any> => {
      return send(handleName, params);
    },
    subscribe: (handleName: string, callback: (payload: XpcPayload) => void, options?: XpcHandleOptions): void => {
      subscribe(handleName, callback, options);
    },
    broadcast: (handleName: string, params?: any): void => {
      broadcast(handleName, params);
    },
    openBroadcast: (handleName: string): Promise<XpcBroadcastStream> => {
      return openBroadcast(handleName);
    },
    getStats: (): XpcDirectStats => {
      return getStats();
    },
  };
};

setupDirectPorts();

/** The xpcRenderer API instance */
export const xpcRenderer: XpcRendererApi = createXpcRendererApi();

// Auto-expose xpcRenderer to window on import
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('xpcRenderer', xpcRenderer);
  } catch (error) {
    console.error('[xpcPreload] exposeInMainWorld failed:', error);
  }
} else {
  (globalThis as any).xpcRenderer = xpcRenderer;
}
