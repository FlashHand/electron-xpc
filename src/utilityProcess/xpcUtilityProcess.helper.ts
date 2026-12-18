import { AsyncLocalStorage } from 'node:async_hooks';
import { Semaphore } from '@rig-lib/semaphore';
import { XpcBroadcastStream, XpcDirectStats, XpcHandleOptions, XpcPayload, XpcUtilityCaller, XpcUtilityHandleOptions } from '../shared/xpc.type';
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
const XPC_RESERVED_PREFIX = '__xpc_';

type XpcHandler = (payload: XpcPayload) => Promise<any>;

// 1.4.2: the caller of the handler running now, per call (follows awaits, never leaks into a concurrent call).
const callerStorage = new AsyncLocalStorage<XpcUtilityCaller>();

/**
 * Who called the utility-process handler this code runs inside (1.4.2), or `undefined` outside a handler call, or when main is
 * older than 1.4.2 (it does not say). Read it at handler entry; like main's getXpcCaller(), it is only the most recent hop.
 */
export const getXpcCaller = (): XpcUtilityCaller | undefined => callerStorage.getStore();

/** The caller main sent with a forwarded call; anything malformed is treated as unknown. */
const callerFromMain = (raw: any): XpcUtilityCaller | undefined => {
  if (!raw || typeof raw !== 'object') return undefined;
  if (raw.type === 'main') return { type: 'main', via: 'main' };
  if (raw.type === 'renderer') {
    return { type: 'renderer', via: 'main', webContentsId: raw.webContentsId, processId: raw.processId, frameId: raw.frameId };
  }
  if (raw.type === 'utility') return { type: 'utility', via: 'main', portId: raw.portId };
  return undefined;
};

/** The caller of a direct-port call: the peer the port belongs to (`r:<webContentsId>#<session>` or `u:<portId>`). */
const callerFromPeer = (peer: string): XpcUtilityCaller => {
  if (peer.startsWith('u:')) return { type: 'utility', via: 'direct', portId: peer.slice(2) };
  const id = Number(peer.slice(2, peer.indexOf('#')));
  return { type: 'renderer', via: 'direct', webContentsId: Number.isInteger(id) ? id : undefined };
};

export interface XpcUtilityProcessApi {
  handle: (handleName: string, handler: (payload: XpcPayload) => Promise<any>, options?: XpcUtilityHandleOptions) => void;
  removeHandle: (handleName: string) => void;
  send: (handleName: string, params?: any) => Promise<any>;
  subscribe: (handleName: string, callback: (payload: XpcPayload) => void, options?: XpcHandleOptions) => void;
  broadcast: (handleName: string, params?: any) => void;
  openBroadcast: (handleName: string) => Promise<XpcBroadcastStream>;
  getStats: () => XpcDirectStats;
}

/**
 * XpcUtilityProcess: runs in utility process.
 * Uses MessagePort for communication with main process.
 * Implements promisified send() using semaphore for async/await support.
 * 1.4.0: direct ports to other processes for handlers / subscriptions declared `{ direct: true }`.
 */
class XpcUtilityProcess implements XpcUtilityProcessApi {
  private port: any = null; // Electron.MessagePort in utility process
  private handlers = new Map<string, XpcHandler>();
  /** names registered `mainOnly` (1.4.2) */
  private mainOnly = new Set<string>();
  private pendingTasks = new Map<string, { semaphore: Semaphore; ret: any }>();
  private pendingHandlers: Array<{ handleName: string; handler: XpcHandler; direct: boolean; mainOnly: boolean }> = [];
  private subscriberCallbacks = new Map<string, (payload: XpcPayload) => void>();
  private pendingSubscribers: Array<{ handleName: string; callback: (payload: XpcPayload) => void; direct: boolean }> = [];
  private resolveReady!: () => void;
  /** Resolves when the port from main has arrived; openBroadcast() waits for it. */
  private ready = new Promise<void>(resolve => {
    this.resolveReady = resolve;
  });
  private direct = new XpcDirectClient({
    sendViaMain: (handleName, params) => this.sendViaMain(handleName, params),
    broadcastViaMain: (handleName, params, skip) => this.broadcastViaMain(handleName, params, skip),
    getHandler: (handleName) => this.handlers.get(handleName),
    getSubscriber: (handleName) => this.subscriberCallbacks.get(handleName),
    // Electron's MessagePortMain has no onmessage: a port arrives fresh and gets exactly this one listener.
    bindPort: (port, onData) => {
      port.on('message', (event: any) => onData(event?.data));
      port.start?.();
    },
    unbindPort: (port) => {
      port.removeAllListeners?.('message');
    },
    generateId: generateXpcId,
    runHandler: (handler, payload, peer) => callerStorage.run(callerFromPeer(peer), () => handler(payload)),
    tag: 'xpcUtilityProcess',
  });

  /**
   * Initialize with a MessagePort from the main process.
   * Must be called before using handle() or send().
   */
  init(port: any): void {
    this.port = port;
    this.setupListeners();
    // Must call start() to begin receiving messages on Electron's MessagePort
    this.port.start();

    // Direct ports supported. Sent before any registration, so main knows before a `direct` register arrives.
    this.port.postMessage({ type: XPC_HELLO, session: createXpcSession(), direct: 1 });
    
    // Register any pending handlers that were called before init
    for (const { handleName, handler, direct, mainOnly } of this.pendingHandlers) {
      this.registerHandler(handleName, handler, direct, mainOnly);
    }
    this.pendingHandlers = [];

    // Register any pending subscribers that were called before init
    for (const { handleName, callback, direct } of this.pendingSubscribers) {
      this.registerSubscriber(handleName, callback, direct);
    }
    this.pendingSubscribers = [];
    this.resolveReady();
  }

  /**
   * Register a handler for incoming messages with the given handleName.
   * When main process sends a message to this handleName, the handler executes
   * and the result is sent back via __xpc_finish__.
   * `{ direct: true }` (1.4.0): later calls from other processes arrive over a direct port.
   */
  handle(handleName: string, handler: XpcHandler, options?: XpcUtilityHandleOptions): void {
    const mainOnly = options?.mainOnly === true;
    // A main-only handler is never served over a direct port: no direct call comes from main (1.4.2).
    let direct = options?.direct === true && !mainOnly;
    if (direct && handleName.startsWith(XPC_RESERVED_PREFIX)) {
      // Same rule in every layer: registered, but not direct.
      console.error(`[xpcUtilityProcess] "${handleName}" is reserved and cannot be registered direct; registered without direct`);
      direct = false;
    }
    if (!this.port) {
      // Queue handler registration until port is initialized
      this.pendingHandlers.push({ handleName, handler, direct, mainOnly });
      return;
    }

    this.registerHandler(handleName, handler, direct, mainOnly);
  }

  private registerHandler(handleName: string, handler: XpcHandler, direct = false, mainOnly = false): void {
    // Remove existing handler to prevent stacking
    if (this.handlers.has(handleName)) {
      this.handlers.delete(handleName);
    }

    this.handlers.set(handleName, handler);
    if (mainOnly) this.mainOnly.add(handleName);
    else this.mainOnly.delete(handleName);
    this.direct.serve(handleName, direct);

    // Notify main process about this registration. Optional fields only when set, so a plain handler sends what 1.3.1 sent.
    const message: Record<string, unknown> = { type: XPC_REGISTER, handleName };
    if (direct) message.direct = true;
    if (mainOnly) message.mainOnly = true;
    this.port?.postMessage(message);
  }

  /**
   * Remove a registered handler.
   */
  removeHandle(handleName: string): void {
    this.handlers.delete(handleName);
    this.mainOnly.delete(handleName);
    this.direct.serve(handleName, false);
  }

  /**
   * Subscribe to a handleName. When another process broadcasts to this handleName,
   * the callback will be invoked with the full XpcPayload.
   * `{ direct: true }` (1.4.0): an openBroadcast stream reaches this subscription over a direct port.
   */
  subscribe(handleName: string, callback: (payload: XpcPayload) => void, options?: XpcHandleOptions): void {
    let direct = options?.direct === true;
    if (direct && handleName.startsWith(XPC_RESERVED_PREFIX)) {
      console.error(`[xpcUtilityProcess] "${handleName}" is reserved and cannot be subscribed direct; subscribed without direct`);
      direct = false;
    }
    if (!this.port) {
      this.pendingSubscribers.push({ handleName, callback, direct });
      return;
    }
    this.registerSubscriber(handleName, callback, direct);
  }

  private registerSubscriber(handleName: string, callback: (payload: XpcPayload) => void, direct = false): void {
  // Overwrite is the intended semantics — it is what keeps a re-subscribing consumer from
  // accumulating listeners, which matters because there is deliberately no unsubscribe().
  // But it is silent, so TWO DIFFERENT consumers on one channel means the earlier one is
  // permanently dead with no error anywhere. Say so at the moment it happens.
  // See docs/issues/duplicate-subscribe-is-silent.md
    if (this.subscriberCallbacks.has(handleName)) {
      console.warn(
        `[xpcUtilityProcess] subscriber for "${handleName}" overwritten — the previous callback will never run again. subscribe() keeps ONE callback per channel; use a relay if several consumers need this channel.`
      );
    }
    this.subscriberCallbacks.set(handleName, callback);
    this.port?.postMessage(
      direct
        ? { type: XPC_SUBSCRIBE, handleName, direct: true }
        : {
            type: XPC_SUBSCRIBE,
            handleName,
          }
    );
  }

  /**
   * Broadcast to all subscribers of a handleName, excluding this utility process (self).
   * Fire-and-forget: does not wait for subscriber responses.
   */
  broadcast(handleName: string, params?: any): void {
    this.broadcastViaMain(handleName, params);
  }

  private broadcastViaMain(handleName: string, params: any, skip?: string[]): void {
    if (!this.port) {
      throw new Error('[xpcUtilityProcess] MessagePort not initialized. Call init() first.');
    }

    const payload: XpcPayload = {
      id: generateXpcId(),
      handleName,
      params,
    };

    // `skip`: only from an openBroadcast stream that reached some subscribers directly.
    this.port.postMessage(
      skip && skip.length > 0
        ? { type: XPC_BROADCAST, payload, skip }
        : {
            type: XPC_BROADCAST,
            payload,
          }
    );
  }

  /**
   * Open a broadcast stream (1.4.0). Waits for the port from main, then for the ports to the direct subscribers,
   * so the stream's messages to each subscriber keep their order. Subscribers without `direct` still receive
   * through main.
   */
  async openBroadcast(handleName: string): Promise<XpcBroadcastStream> {
    await this.ready;
    return this.direct.openBroadcast(handleName);
  }

  /** Direct-port tables of this process. */
  getStats(): XpcDirectStats {
    return this.direct.getStats();
  }

  /**
   * Send a message to main process (or another registered handler) via MessagePort, or over a direct port once
   * main has routed this name to a direct owner (1.4.0).
   * Returns the ret value from the target handler, or null.
   */
  async send(handleName: string, params?: any): Promise<any> {
    if (!this.port) {
      throw new Error('[xpcUtilityProcess] MessagePort not initialized. Call init() first.');
    }
    return this.direct.send(handleName, params);
  }

  /**
   * The 1.3.1 send path: post __xpc_exec__ to main and block on a semaphore until __xpc_finish__.
   */
  private async sendViaMain(handleName: string, params?: any): Promise<any> {
    if (!this.port) {
      throw new Error('[xpcUtilityProcess] MessagePort not initialized. Call init() first.');
    }

    const payload: XpcPayload = {
      id: generateXpcId(),
      handleName,
      params,
      ret: null,
    };

    // Create semaphore for this task
    const semaphore = new Semaphore(1);
    semaphore.take(() => {}); // Take immediately to block

    const taskInfo = { semaphore, ret: null };
    this.pendingTasks.set(payload.id, taskInfo);

    // Send exec message to main process
    this.port.postMessage({
      type: XPC_EXEC,
      payload,
    });

    // Block until __xpc_finish__ is received
    await semaphore.takeAsync();

    // Cleanup and return result
    const result = taskInfo.ret;
    this.pendingTasks.delete(payload.id);

    return result ?? null;
  }

  private setupListeners(): void {
    if (!this.port) return;

    this.port.on('message', async (event: any) => {
      const { type, payload, handleName } = event.data;

      // Handle incoming execution requests
      if (type === 'exec' && handleName) {
        const handler = this.handlers.get(handleName);
        let ret: any = null;
        // 1.4.2: main says who asked (absent from an older main). A main-only handler does not run for anyone else.
        const caller = callerFromMain(event.data.caller);
        const refused = this.mainOnly.has(handleName) && caller !== undefined && caller.type !== 'main';

        if (handler && payload && !refused) {
          try {
            ret = await (caller ? callerStorage.run(caller, () => handler(payload as XpcPayload)) : handler(payload as XpcPayload));
          } catch (_e) {
            ret = null;
          }
        }

        // Send result back to main process. No `params`: main reads only id and ret
        // (docs/issues/finish-echoes-params.md).
        this.port?.postMessage({
          type: XPC_FINISH,
          payload: {
            id: payload.id,
            handleName: payload.handleName,
            ret,
          } as XpcPayload,
        });
      }

      // Handle finish responses for our pending send() calls
      if (type === XPC_FINISH && payload) {
        const taskInfo = this.pendingTasks.get(payload.id);
        if (taskInfo) {
          taskInfo.ret = payload.ret ?? null;
          taskInfo.semaphore.leave(); // Unblock the waiting send()
        }
      }

      // Handle broadcast dispatch from main process
      if (type === XPC_BROADCAST_DISPATCH && payload) {
        const cb = this.subscriberCallbacks.get(payload.handleName);
        if (cb) {
          try { cb(payload); } catch (_e) { /* ignore */ }
        }
      }

      // 1.4.0 direct ports: recognised on this same listener, no new listener on the main port.
      if (type === XPC_PORT) {
        this.direct.onPort(event.data.peer, event.ports?.[0]);
      }

      if (type === XPC_ROUTE) {
        this.direct.onRoute(event.data);
      }

      if (type === XPC_PEER_GONE) {
        this.direct.onPeerGone(event.data.peer);
      }
    });
  }
}

export const xpcUtilityProcess = new XpcUtilityProcess();

// Auto-initialize via process.parentPort (Electron utility process API)
if (typeof process !== 'undefined' && (process as any).parentPort) {
  (process as any).parentPort.on('message', (event: any) => {
    if (event.data?.type === 'xpc:init' && event.ports?.length > 0) {
      xpcUtilityProcess.init(event.ports[0]);
    }
  });
}
