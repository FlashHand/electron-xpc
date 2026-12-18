'use strict';

var electron = require('electron');

// src/preload/xpcPreload.helper.ts

// src/shared/xpcDirect.helper.ts
var XPC_OPEN_BROADCAST = "__xpc_open_broadcast__";
var XPC_CLOSE_BROADCAST = "__xpc_close_broadcast__";
var PORT_WAIT_MS = 1e3;
var XpcDirectClient = class {
  constructor(host) {
    this.host = host;
    /** peer key → its direct port */
    this.ports = /* @__PURE__ */ new Map();
    /** handleName → peer key of its direct owner */
    this.routes = /* @__PURE__ */ new Map();
    /** names this process serves over direct ports */
    this.serving = /* @__PURE__ */ new Set();
    /** names whose latest local registration asked for direct; main's confirm re-enables serving only for these */
    this.declared = /* @__PURE__ */ new Set();
    /** call id → direct call waiting for its result */
    this.pending = /* @__PURE__ */ new Map();
    /** peer key → ids of the direct calls waiting on it */
    this.pendingByPeer = /* @__PURE__ */ new Map();
    /** handleName → calls to it still waiting through main; while > 0 the name does not switch to direct */
    this.viaMain = /* @__PURE__ */ new Map();
    this.streams = /* @__PURE__ */ new Map();
    /** openBroadcast waiting for ports; called on every port arrival and peer departure */
    this.portWaiters = /* @__PURE__ */ new Set();
  }
  /** handle() / removeHandle() of this process: whether `handleName` is served directly. */
  serve(handleName, direct) {
    this.routes.delete(handleName);
    if (direct) {
      this.serving.add(handleName);
      this.declared.add(handleName);
    } else {
      this.serving.delete(handleName);
      this.declared.delete(handleName);
    }
  }
  /** send(): direct when the route, the port and no pending call through main allow it; through main otherwise. */
  send(handleName, params) {
    const peer = this.routes.get(handleName);
    if (peer !== void 0 && !this.viaMain.has(handleName)) {
      const port = this.ports.get(peer);
      if (port) return this.sendDirect(peer, port, handleName, params);
    }
    return this.sendCounted(handleName, params);
  }
  getStats() {
    let viaMainPending = 0;
    for (const count of this.viaMain.values()) viaMainPending += count;
    return {
      ports: this.ports.size,
      routes: this.routes.size,
      pending: this.pending.size,
      viaMainPending,
      streams: this.streams.size
    };
  }
  // ───────────────────────────── control messages from main ─────────────────────────────
  /** `__xpc_port__ { peer }` with one port. */
  onPort(peer, port) {
    if (typeof peer !== "string" || port == null) return;
    if (this.ports.has(peer)) {
      this.dropPeer(peer);
    }
    this.ports.set(peer, port);
    this.host.bindPort(port, (data) => this.onPortData(peer, port, data));
    for (const waiter of [...this.portWaiters]) waiter();
  }
  /**
   * `__xpc_route__`: a route, a withdrawal (also: stop serving), main confirming this process as the direct owner
   * (`serve: true`), or an open stream's audience changed. A confirm follows any stop main sent earlier on the same
   * FIFO link, so a stop that raced a re-registration cannot leave the name unserved.
   */
  onRoute(message) {
    const handleName = message?.handleName;
    if (typeof handleName !== "string") return;
    if (message.serve === true) {
      if (this.declared.has(handleName)) this.serving.add(handleName);
      return;
    }
    if (message.broadcast === true) {
      const stream = this.streams.get(handleName);
      if (stream) void this.refresh(stream);
      return;
    }
    if (typeof message.peer === "string") {
      this.routes.set(handleName, message.peer);
      return;
    }
    this.routes.delete(handleName);
    this.serving.delete(handleName);
  }
  /** `__xpc_peer_gone__ { peer }`: close its port, drop routes to it, settle its calls with null. */
  onPeerGone(peer) {
    if (typeof peer !== "string") return;
    this.dropPeer(peer);
    for (const waiter of [...this.portWaiters]) waiter(peer);
  }
  // ───────────────────────────── broadcast streams ─────────────────────────────
  /** openBroadcast(): resolves once the ports to the current direct subscribers have arrived. */
  async openBroadcast(handleName) {
    let stream = this.streams.get(handleName);
    if (!stream) {
      stream = { handleName, peers: /* @__PURE__ */ new Set(), others: true, refs: 0, refreshing: null, dirty: false };
      this.streams.set(handleName, stream);
    }
    stream.refs++;
    const state = stream;
    await this.refresh(state);
    let closed = false;
    return {
      send: (params) => {
        if (closed) {
          console.warn(`[${this.host.tag}] send() on a closed broadcast stream "${handleName}" was dropped`);
          return;
        }
        this.streamSend(state, params);
      },
      close: () => {
        if (closed) return;
        closed = true;
        state.refs--;
        if (state.refs > 0 || this.streams.get(handleName) !== state) return;
        this.streams.delete(handleName);
        this.host.sendViaMain(XPC_CLOSE_BROADCAST, { handleName }).catch(() => void 0);
      }
    };
  }
  streamSend(stream, params) {
    const sent = [];
    let throughMain = stream.others;
    for (const peer of stream.peers) {
      const port = this.ports.get(peer);
      if (!port) {
        throughMain = true;
        continue;
      }
      try {
        port.postMessage({ handleName: stream.handleName, params });
        sent.push(peer);
      } catch (_e) {
        throughMain = true;
      }
    }
    if (throughMain) this.host.broadcastViaMain(stream.handleName, params, sent);
  }
  /**
   * Ask main for the stream's direct subscribers (main pairs us with each before it answers), then wait for those
   * ports. Re-runs while hints arrive during a refresh. Peers are only ever added: a subscriber stays direct for
   * the stream's lifetime, so its messages never alternate between two paths.
   */
  refresh(stream) {
    if (stream.refreshing) {
      stream.dirty = true;
      return stream.refreshing;
    }
    const run = async () => {
      do {
        stream.dirty = false;
        let answer = null;
        try {
          answer = await this.host.sendViaMain(XPC_OPEN_BROADCAST, { handleName: stream.handleName });
        } catch (_e) {
          answer = null;
        }
        if (!answer || !Array.isArray(answer.peers)) {
          stream.others = true;
          continue;
        }
        const peers = answer.peers.filter((peer) => typeof peer === "string");
        await this.waitForPorts(peers);
        let others = answer.others === true;
        for (const peer of peers) {
          if (this.ports.has(peer)) {
            stream.peers.add(peer);
          } else {
            others = true;
          }
        }
        stream.others = others;
      } while (stream.dirty && this.streams.get(stream.handleName) === stream);
    };
    stream.refreshing = run().finally(() => {
      stream.refreshing = null;
    });
    return stream.refreshing;
  }
  waitForPorts(peers) {
    const missing = new Set(peers.filter((peer) => !this.ports.has(peer)));
    if (missing.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.portWaiters.delete(check);
        resolve();
      };
      const check = (gonePeer) => {
        if (gonePeer !== void 0) missing.delete(gonePeer);
        for (const peer of [...missing]) {
          if (this.ports.has(peer)) missing.delete(peer);
        }
        if (missing.size === 0) finish();
      };
      const timer = setTimeout(finish, PORT_WAIT_MS);
      this.portWaiters.add(check);
    });
  }
  // ───────────────────────────── calls ─────────────────────────────
  async sendCounted(handleName, params) {
    this.viaMain.set(handleName, (this.viaMain.get(handleName) ?? 0) + 1);
    try {
      return await this.host.sendViaMain(handleName, params);
    } finally {
      const left = (this.viaMain.get(handleName) ?? 1) - 1;
      if (left > 0) {
        this.viaMain.set(handleName, left);
      } else {
        this.viaMain.delete(handleName);
      }
    }
  }
  sendDirect(peer, port, handleName, params) {
    const id = this.host.generateId();
    return new Promise((resolve) => {
      this.pending.set(id, { peer, handleName, params, resolve });
      let ids = this.pendingByPeer.get(peer);
      if (!ids) {
        ids = /* @__PURE__ */ new Set();
        this.pendingByPeer.set(peer, ids);
      }
      ids.add(id);
      try {
        port.postMessage({ id, handleName, params });
      } catch (_e) {
        this.forget(id);
        resolve(this.sendCounted(handleName, params));
      }
    });
  }
  forget(id) {
    const call = this.pending.get(id);
    if (!call) return void 0;
    this.pending.delete(id);
    const ids = this.pendingByPeer.get(call.peer);
    if (ids && ids.delete(id) && ids.size === 0) this.pendingByPeer.delete(call.peer);
    return call;
  }
  onPortData(peer, port, data) {
    if (this.ports.get(peer) !== port || data == null || typeof data !== "object") return;
    const hasId = typeof data.id === "string";
    const hasName = typeof data.handleName === "string";
    if (hasId && hasName) {
      void this.serveCall(peer, port, data);
    } else if (hasId) {
      this.onFinish(peer, data);
    } else if (hasName) {
      this.onBroadcast(data);
    }
  }
  async serveCall(peer, port, data) {
    const handler = this.serving.has(data.handleName) ? this.host.getHandler(data.handleName) : void 0;
    if (!handler) {
      post(port, { id: data.id, miss: true });
      return;
    }
    let ret = null;
    try {
      const payload = { id: data.id, handleName: data.handleName, params: data.params };
      ret = await (this.host.runHandler ? this.host.runHandler(handler, payload, peer) : handler(payload));
    } catch (error) {
      console.error(`[${this.host.tag}] error in direct handler`, data.handleName, error);
      ret = null;
    }
    if (!post(port, { id: data.id, ret: ret ?? null })) {
      post(port, { id: data.id, ret: null });
    }
  }
  onFinish(peer, data) {
    const call = this.pending.get(data.id);
    if (!call || call.peer !== peer) return;
    this.forget(data.id);
    if (data.miss === true) {
      if (this.routes.get(call.handleName) === peer) this.routes.delete(call.handleName);
      call.resolve(this.sendCounted(call.handleName, call.params));
      return;
    }
    call.resolve(data.ret ?? null);
  }
  onBroadcast(data) {
    const callback = this.host.getSubscriber(data.handleName);
    if (!callback) return;
    try {
      callback({ id: this.host.generateId(), handleName: data.handleName, params: data.params });
    } catch (_e) {
    }
  }
  dropPeer(peer) {
    const port = this.ports.get(peer);
    if (port) {
      this.ports.delete(peer);
      try {
        this.host.unbindPort(port);
      } catch (_e) {
      }
      try {
        port.close();
      } catch (_e) {
      }
    }
    for (const [handleName, owner] of [...this.routes.entries()]) {
      if (owner === peer) this.routes.delete(handleName);
    }
    const ids = this.pendingByPeer.get(peer);
    if (ids) {
      this.pendingByPeer.delete(peer);
      for (const id of ids) {
        const call = this.pending.get(id);
        this.pending.delete(id);
        call?.resolve(null);
      }
    }
    for (const stream of this.streams.values()) stream.peers.delete(peer);
  }
};
var post = (port, message) => {
  try {
    port.postMessage(message);
    return true;
  } catch (_e) {
    return false;
  }
};
var createXpcSession = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// src/preload/xpcId.helper.ts
var prefix = Math.random().toString(36).slice(2, 8);
var counter = 0;
var generateXpcId = () => {
  return `r-${prefix}-${(++counter).toString(36)}`;
};

// src/preload/xpcPreload.helper.ts
var XPC_REGISTER = "__xpc_register__";
var XPC_EXEC = "__xpc_exec__";
var XPC_FINISH = "__xpc_finish__";
var XPC_SUBSCRIBE = "__xpc_subscribe__";
var XPC_BROADCAST = "__xpc_broadcast__";
var XPC_BROADCAST_DISPATCH = "__xpc_broadcast_dispatch__";
var XPC_HELLO = "__xpc_hello__";
var XPC_PORT = "__xpc_port__";
var XPC_ROUTE = "__xpc_route__";
var XPC_PEER_GONE = "__xpc_peer_gone__";
var XPC_DIRECT_CHANNELS = /* @__PURE__ */ new Set([XPC_PORT, XPC_ROUTE, XPC_PEER_GONE]);
var XPC_RESERVED_PREFIX = "__xpc_";
var isMainFrame = (() => {
  const flag = process.isMainFrame;
  if (typeof flag === "boolean") return flag;
  const top = globalThis.top;
  return top === void 0 || top === null || top === globalThis;
})();
var xpcHandlers = /* @__PURE__ */ new Map();
var xpcSubscribers = /* @__PURE__ */ new Map();
var broadcastDispatchListenerSetup = false;
var directListenersSetup = false;
var sendViaMain = async (handleName, params) => {
  const payload = {
    id: generateXpcId(),
    handleName,
    params,
    ret: null
  };
  return await electron.ipcRenderer.invoke(XPC_EXEC, payload);
};
var broadcastViaMain = (handleName, params, skip) => {
  electron.ipcRenderer.send(XPC_BROADCAST, skip && skip.length > 0 ? { handleName, params, skip } : { handleName, params });
};
var directClient = new XpcDirectClient({
  sendViaMain,
  broadcastViaMain,
  getHandler: (handleName) => xpcHandlers.get(handleName),
  getSubscriber: (handleName) => xpcSubscribers.get(handleName),
  // A DOM MessagePort: assignment, so a port can never carry two listeners.
  bindPort: (port, onData) => {
    port.onmessage = (event) => onData(event.data);
  },
  unbindPort: (port) => {
    port.onmessage = null;
  },
  generateId: generateXpcId,
  tag: "xpcPreload"
});
var handle = (handleName, handler, options) => {
  if (XPC_DIRECT_CHANNELS.has(handleName)) {
    console.error(`[xpcPreload] "${handleName}" is an internal channel and cannot be handled`);
    return;
  }
  let direct = options?.direct === true;
  if (direct && handleName.startsWith(XPC_RESERVED_PREFIX)) {
    console.error(`[xpcPreload] "${handleName}" is reserved and cannot be registered direct; registered without direct`);
    direct = false;
  }
  const directHere = direct && isMainFrame;
  if (xpcHandlers.has(handleName)) {
    electron.ipcRenderer.removeAllListeners(handleName);
  }
  xpcHandlers.set(handleName, handler);
  directClient.serve(handleName, directHere);
  electron.ipcRenderer.send(XPC_REGISTER, directHere ? { handleName, direct: true } : { handleName });
  electron.ipcRenderer.on(handleName, async (_event, payload) => {
    let ret = null;
    const localHandler = xpcHandlers.get(handleName);
    if (localHandler) {
      try {
        ret = await localHandler(payload);
      } catch (error) {
        console.error("[xpcPreload.helper] error in", handleName, error);
        ret = null;
      }
    }
    electron.ipcRenderer.send(XPC_FINISH, {
      id: payload.id,
      handleName: payload.handleName,
      ret
    });
  });
};
var removeHandle = (handleName) => {
  if (XPC_DIRECT_CHANNELS.has(handleName)) {
    console.error(`[xpcPreload] "${handleName}" is an internal channel and cannot be removed`);
    return;
  }
  xpcHandlers.delete(handleName);
  directClient.serve(handleName, false);
  electron.ipcRenderer.removeAllListeners(handleName);
};
var send = (handleName, params) => directClient.send(handleName, params);
var subscribe = (handleName, callback, options) => {
  let direct = options?.direct === true;
  if (direct && handleName.startsWith(XPC_RESERVED_PREFIX)) {
    console.error(`[xpcPreload] "${handleName}" is reserved and cannot be subscribed direct; subscribed without direct`);
    direct = false;
  }
  if (xpcSubscribers.has(handleName)) {
    console.warn(
      `[xpcPreload] subscriber for "${handleName}" overwritten \u2014 the previous callback will never run again. subscribe() keeps ONE callback per channel; use a relay if several consumers need this channel.`
    );
  }
  xpcSubscribers.set(handleName, callback);
  electron.ipcRenderer.send(XPC_SUBSCRIBE, direct && isMainFrame ? { handleName, direct: true } : { handleName });
  if (!broadcastDispatchListenerSetup) {
    broadcastDispatchListenerSetup = true;
    electron.ipcRenderer.on(XPC_BROADCAST_DISPATCH, (_event, payload) => {
      const cb = xpcSubscribers.get(payload.handleName);
      if (cb) {
        try {
          cb(payload);
        } catch (_e) {
        }
      }
    });
  }
};
var broadcast = (handleName, params) => {
  broadcastViaMain(handleName, params);
};
var openBroadcast = (handleName) => directClient.openBroadcast(handleName);
var getStats = () => directClient.getStats();
var setupDirectPorts = () => {
  if (directListenersSetup || !isMainFrame) return;
  directListenersSetup = true;
  electron.ipcRenderer.on(XPC_PORT, (event, message) => {
    directClient.onPort(message?.peer, event?.ports?.[0]);
  });
  electron.ipcRenderer.on(XPC_ROUTE, (_event, message) => {
    directClient.onRoute(message);
  });
  electron.ipcRenderer.on(XPC_PEER_GONE, (_event, message) => {
    directClient.onPeerGone(message?.peer);
  });
  electron.ipcRenderer.send(XPC_HELLO, { session: createXpcSession(), direct: 1 });
};
var createXpcRendererApi = () => {
  return {
    handle: (handleName, handler, options) => {
      handle(handleName, handler, options);
    },
    removeHandle: (handleName) => {
      removeHandle(handleName);
    },
    send: (handleName, params) => {
      return send(handleName, params);
    },
    subscribe: (handleName, callback, options) => {
      subscribe(handleName, callback, options);
    },
    broadcast: (handleName, params) => {
      broadcast(handleName, params);
    },
    openBroadcast: (handleName) => {
      return openBroadcast(handleName);
    },
    getStats: () => {
      return getStats();
    }
  };
};
setupDirectPorts();
var xpcRenderer = createXpcRendererApi();
if (process.contextIsolated) {
  try {
    electron.contextBridge.exposeInMainWorld("xpcRenderer", xpcRenderer);
  } catch (error) {
    console.error("[xpcPreload] exposeInMainWorld failed:", error);
  }
} else {
  globalThis.xpcRenderer = xpcRenderer;
}

// src/shared/xpc.decorator.ts
var XPC_IGNORE = /* @__PURE__ */ Symbol("xpc:ignore");
var xpcIgnore = (target, propertyKey) => {
  const descriptor = Object.getOwnPropertyDescriptor(target, propertyKey);
  if (descriptor && typeof descriptor.value === "function") {
    descriptor.value[XPC_IGNORE] = true;
  }
};

// src/shared/xpcHandler.type.ts
var buildXpcChannel = (className, methodName) => {
  return `${className}/${methodName}`;
};
var getHandlerMethodNames = (prototype) => {
  const names = [];
  const keys = Object.getOwnPropertyNames(prototype);
  for (const key of keys) {
    if (key === "constructor") continue;
    if (key.startsWith("_") || key.startsWith("$")) continue;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
    if (descriptor && typeof descriptor.value === "function") {
      if (descriptor.value[XPC_IGNORE]) continue;
      names.push(key);
    }
  }
  return names;
};

// src/preload/xpcPreload.handler.ts
var XpcPreloadHandler = class {
  constructor(options) {
    const className = this.constructor.name;
    const methodNames = getHandlerMethodNames(Object.getPrototypeOf(this));
    for (const methodName of methodNames) {
      const channel = buildXpcChannel(className, methodName);
      const method = this[methodName].bind(this);
      xpcRenderer.handle(channel, async (payload) => {
        try {
          return await method(payload.params);
        } catch (error) {
          console.error("[XpcPreloadHandler] error in", channel, error);
          return null;
        }
      }, options);
    }
  }
};

// src/preload/xpcPreload.emitter.ts
var createXpcPreloadEmitter = (className) => {
  return new Proxy({}, {
    get(_target, prop) {
      const channel = buildXpcChannel(className, prop);
      return (params) => xpcRenderer.send(channel, params);
    }
  });
};

exports.XpcPreloadHandler = XpcPreloadHandler;
exports.createXpcPreloadEmitter = createXpcPreloadEmitter;
exports.xpcHandlers = xpcHandlers;
exports.xpcIgnore = xpcIgnore;
exports.xpcRenderer = xpcRenderer;
//# sourceMappingURL=index.js.map
//# sourceMappingURL=index.js.map