'use strict';

var async_hooks = require('async_hooks');
var semaphore = require('@rig-lib/semaphore');

// src/utilityProcess/xpcUtilityProcess.helper.ts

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

// src/utilityProcess/xpcId.helper.ts
var prefix = Math.random().toString(36).slice(2, 8);
var counter = 0;
var generateXpcId = () => {
  return `${prefix}-${(++counter).toString(36)}`;
};

// src/utilityProcess/xpcUtilityProcess.helper.ts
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
var XPC_RESERVED_PREFIX = "__xpc_";
var callerStorage = new async_hooks.AsyncLocalStorage();
var getXpcCaller = () => callerStorage.getStore();
var callerFromMain = (raw) => {
  if (!raw || typeof raw !== "object") return void 0;
  if (raw.type === "main") return { type: "main", via: "main" };
  if (raw.type === "renderer") {
    return { type: "renderer", via: "main", webContentsId: raw.webContentsId, processId: raw.processId, frameId: raw.frameId };
  }
  if (raw.type === "utility") return { type: "utility", via: "main", portId: raw.portId };
  return void 0;
};
var callerFromPeer = (peer) => {
  if (peer.startsWith("u:")) return { type: "utility", via: "direct", portId: peer.slice(2) };
  const id = Number(peer.slice(2, peer.indexOf("#")));
  return { type: "renderer", via: "direct", webContentsId: Number.isInteger(id) ? id : void 0 };
};
var XpcUtilityProcess = class {
  constructor() {
    this.port = null;
    // Electron.MessagePort in utility process
    this.handlers = /* @__PURE__ */ new Map();
    /** names registered `mainOnly` (1.4.2) */
    this.mainOnly = /* @__PURE__ */ new Set();
    this.pendingTasks = /* @__PURE__ */ new Map();
    this.pendingHandlers = [];
    this.subscriberCallbacks = /* @__PURE__ */ new Map();
    this.pendingSubscribers = [];
    /** Resolves when the port from main has arrived; openBroadcast() waits for it. */
    this.ready = new Promise((resolve) => {
      this.resolveReady = resolve;
    });
    this.direct = new XpcDirectClient({
      sendViaMain: (handleName, params) => this.sendViaMain(handleName, params),
      broadcastViaMain: (handleName, params, skip) => this.broadcastViaMain(handleName, params, skip),
      getHandler: (handleName) => this.handlers.get(handleName),
      getSubscriber: (handleName) => this.subscriberCallbacks.get(handleName),
      // Electron's MessagePortMain has no onmessage: a port arrives fresh and gets exactly this one listener.
      bindPort: (port, onData) => {
        port.on("message", (event) => onData(event?.data));
        port.start?.();
      },
      unbindPort: (port) => {
        port.removeAllListeners?.("message");
      },
      generateId: generateXpcId,
      runHandler: (handler, payload, peer) => callerStorage.run(callerFromPeer(peer), () => handler(payload)),
      tag: "xpcUtilityProcess"
    });
  }
  /**
   * Initialize with a MessagePort from the main process.
   * Must be called before using handle() or send().
   */
  init(port) {
    this.port = port;
    this.setupListeners();
    this.port.start();
    this.port.postMessage({ type: XPC_HELLO, session: createXpcSession(), direct: 1 });
    for (const { handleName, handler, direct, mainOnly } of this.pendingHandlers) {
      this.registerHandler(handleName, handler, direct, mainOnly);
    }
    this.pendingHandlers = [];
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
  handle(handleName, handler, options) {
    const mainOnly = options?.mainOnly === true;
    let direct = options?.direct === true && !mainOnly;
    if (direct && handleName.startsWith(XPC_RESERVED_PREFIX)) {
      console.error(`[xpcUtilityProcess] "${handleName}" is reserved and cannot be registered direct; registered without direct`);
      direct = false;
    }
    if (!this.port) {
      this.pendingHandlers.push({ handleName, handler, direct, mainOnly });
      return;
    }
    this.registerHandler(handleName, handler, direct, mainOnly);
  }
  registerHandler(handleName, handler, direct = false, mainOnly = false) {
    if (this.handlers.has(handleName)) {
      this.handlers.delete(handleName);
    }
    this.handlers.set(handleName, handler);
    if (mainOnly) this.mainOnly.add(handleName);
    else this.mainOnly.delete(handleName);
    this.direct.serve(handleName, direct);
    const message = { type: XPC_REGISTER, handleName };
    if (direct) message.direct = true;
    if (mainOnly) message.mainOnly = true;
    this.port?.postMessage(message);
  }
  /**
   * Remove a registered handler.
   */
  removeHandle(handleName) {
    this.handlers.delete(handleName);
    this.mainOnly.delete(handleName);
    this.direct.serve(handleName, false);
  }
  /**
   * Subscribe to a handleName. When another process broadcasts to this handleName,
   * the callback will be invoked with the full XpcPayload.
   * `{ direct: true }` (1.4.0): an openBroadcast stream reaches this subscription over a direct port.
   */
  subscribe(handleName, callback, options) {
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
  registerSubscriber(handleName, callback, direct = false) {
    if (this.subscriberCallbacks.has(handleName)) {
      console.warn(
        `[xpcUtilityProcess] subscriber for "${handleName}" overwritten \u2014 the previous callback will never run again. subscribe() keeps ONE callback per channel; use a relay if several consumers need this channel.`
      );
    }
    this.subscriberCallbacks.set(handleName, callback);
    this.port?.postMessage(
      direct ? { type: XPC_SUBSCRIBE, handleName, direct: true } : {
        type: XPC_SUBSCRIBE,
        handleName
      }
    );
  }
  /**
   * Broadcast to all subscribers of a handleName, excluding this utility process (self).
   * Fire-and-forget: does not wait for subscriber responses.
   */
  broadcast(handleName, params) {
    this.broadcastViaMain(handleName, params);
  }
  broadcastViaMain(handleName, params, skip) {
    if (!this.port) {
      throw new Error("[xpcUtilityProcess] MessagePort not initialized. Call init() first.");
    }
    const payload = {
      id: generateXpcId(),
      handleName,
      params
    };
    this.port.postMessage(
      skip && skip.length > 0 ? { type: XPC_BROADCAST, payload, skip } : {
        type: XPC_BROADCAST,
        payload
      }
    );
  }
  /**
   * Open a broadcast stream (1.4.0). Waits for the port from main, then for the ports to the direct subscribers,
   * so the stream's messages to each subscriber keep their order. Subscribers without `direct` still receive
   * through main.
   */
  async openBroadcast(handleName) {
    await this.ready;
    return this.direct.openBroadcast(handleName);
  }
  /** Direct-port tables of this process. */
  getStats() {
    return this.direct.getStats();
  }
  /**
   * Send a message to main process (or another registered handler) via MessagePort, or over a direct port once
   * main has routed this name to a direct owner (1.4.0).
   * Returns the ret value from the target handler, or null.
   */
  async send(handleName, params) {
    if (!this.port) {
      throw new Error("[xpcUtilityProcess] MessagePort not initialized. Call init() first.");
    }
    return this.direct.send(handleName, params);
  }
  /**
   * The 1.3.1 send path: post __xpc_exec__ to main and block on a semaphore until __xpc_finish__.
   */
  async sendViaMain(handleName, params) {
    if (!this.port) {
      throw new Error("[xpcUtilityProcess] MessagePort not initialized. Call init() first.");
    }
    const payload = {
      id: generateXpcId(),
      handleName,
      params,
      ret: null
    };
    const semaphore$1 = new semaphore.Semaphore(1);
    semaphore$1.take(() => {
    });
    const taskInfo = { semaphore: semaphore$1, ret: null };
    this.pendingTasks.set(payload.id, taskInfo);
    this.port.postMessage({
      type: XPC_EXEC,
      payload
    });
    await semaphore$1.takeAsync();
    const result = taskInfo.ret;
    this.pendingTasks.delete(payload.id);
    return result ?? null;
  }
  setupListeners() {
    if (!this.port) return;
    this.port.on("message", async (event) => {
      const { type, payload, handleName } = event.data;
      if (type === "exec" && handleName) {
        const handler = this.handlers.get(handleName);
        let ret = null;
        const caller = callerFromMain(event.data.caller);
        const refused = this.mainOnly.has(handleName) && caller !== void 0 && caller.type !== "main";
        if (handler && payload && !refused) {
          try {
            ret = await (caller ? callerStorage.run(caller, () => handler(payload)) : handler(payload));
          } catch (_e) {
            ret = null;
          }
        }
        this.port?.postMessage({
          type: XPC_FINISH,
          payload: {
            id: payload.id,
            handleName: payload.handleName,
            ret
          }
        });
      }
      if (type === XPC_FINISH && payload) {
        const taskInfo = this.pendingTasks.get(payload.id);
        if (taskInfo) {
          taskInfo.ret = payload.ret ?? null;
          taskInfo.semaphore.leave();
        }
      }
      if (type === XPC_BROADCAST_DISPATCH && payload) {
        const cb = this.subscriberCallbacks.get(payload.handleName);
        if (cb) {
          try {
            cb(payload);
          } catch (_e) {
          }
        }
      }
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
};
var xpcUtilityProcess = new XpcUtilityProcess();
if (typeof process !== "undefined" && process.parentPort) {
  process.parentPort.on("message", (event) => {
    if (event.data?.type === "xpc:init" && event.ports?.length > 0) {
      xpcUtilityProcess.init(event.ports[0]);
    }
  });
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

// src/utilityProcess/xpcUtilityProcess.handler.ts
var XpcUtilityProcessHandler = class {
  constructor(options) {
    const className = this.constructor.name;
    const methodNames = getHandlerMethodNames(Object.getPrototypeOf(this));
    for (const methodName of methodNames) {
      const channel = buildXpcChannel(className, methodName);
      const method = this[methodName].bind(this);
      xpcUtilityProcess.handle(channel, async (payload) => {
        try {
          return await method(payload.params);
        } catch (error) {
          console.error("[XpcUtilityProcessHandler] error in", channel, error);
          return null;
        }
      }, options);
    }
  }
};

// src/utilityProcess/xpcUtilityProcess.emitter.ts
var createXpcUtilityProcessEmitter = (className) => {
  return new Proxy({}, {
    get(_target, prop) {
      const channel = buildXpcChannel(className, prop);
      return (params) => xpcUtilityProcess.send(channel, params);
    }
  });
};

exports.XpcUtilityProcessHandler = XpcUtilityProcessHandler;
exports.createXpcUtilityProcessEmitter = createXpcUtilityProcessEmitter;
exports.getXpcCaller = getXpcCaller;
exports.xpcIgnore = xpcIgnore;
exports.xpcUtilityProcess = xpcUtilityProcess;
//# sourceMappingURL=index.js.map
//# sourceMappingURL=index.js.map