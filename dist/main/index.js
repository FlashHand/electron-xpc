'use strict';

var electron = require('electron');
var semaphore = require('@rig-lib/semaphore');
var async_hooks = require('async_hooks');
var crypto = require('crypto');

// src/main/xpcCenter.helper.ts
var XpcTask = class {
  constructor(payload) {
    this.id = payload.id;
    this.handleName = payload.handleName;
    this.params = payload.params;
    this.ret = payload.ret ?? null;
    this.semaphore = new semaphore.Semaphore(1);
    this.semaphore.take(() => {
    });
  }
  /** Block until unblock() is called */
  block() {
    return this.semaphore.takeAsync();
  }
  /** Release the semaphore, unblocking the waiting block() call */
  unblock() {
    this.semaphore.leave();
  }
  /** Convert to a plain XpcPayload (serializable for IPC) */
  toPayload() {
    return {
      id: this.id,
      handleName: this.handleName,
      params: this.params,
      ret: this.ret
    };
  }
};

// src/main/xpcId.helper.ts
var prefix = Math.random().toString(36).slice(2, 8);
var counter = 0;
var generateXpcId = () => {
  return `${prefix}-${(++counter).toString(36)}`;
};
var storage = new async_hooks.AsyncLocalStorage();
var runWithXpcCaller = (caller, run) => storage.run(caller, run);
var readFrame = (frame, key) => {
  if (!frame) return "";
  try {
    return frame[key];
  } catch {
    return "";
  }
};
var createRendererCaller = (event) => {
  const frame = event.senderFrame ?? null;
  return {
    type: "renderer",
    webContents: event.sender,
    frame,
    processId: event.processId,
    frameId: event.frameId,
    origin: readFrame(frame, "origin"),
    url: readFrame(frame, "url")
  };
};
var getXpcCaller = () => storage.getStore();
var isMainFrameCaller = (caller, webContents2) => {
  if (!caller || caller.type !== "renderer" || !caller.frame || !webContents2) return false;
  try {
    if (webContents2.isDestroyed() || caller.webContents.isDestroyed()) return false;
    if (caller.webContents.id !== webContents2.id) return false;
    if (!Number.isInteger(caller.processId) || !Number.isInteger(caller.frameId)) return false;
    const mainFrame = webContents2.mainFrame;
    return caller.processId === mainFrame.processId && caller.frameId === mainFrame.routingId;
  } catch {
    return false;
  }
};
var XPC_REGISTER = "__xpc_register__";
var XPC_EXEC = "__xpc_exec__";
var XPC_FINISH = "__xpc_finish__";
var XPC_SUBSCRIBE = "__xpc_subscribe__";
var XPC_BROADCAST = "__xpc_broadcast__";
var XPC_HELLO = "__xpc_hello__";
var XpcMain = class {
  constructor() {
    this.handlers = /* @__PURE__ */ new Map();
  }
  /**
   * Register a handler in the main process.
   * When another renderer calls send() with this handleName, xpcCenter will
   * invoke this handler directly (webContentsId = 0) without forwarding to a renderer.
   */
  handle(handleName, handler) {
    this.handlers.set(handleName, handler);
    xpcCenter.registerMainHandler(handleName);
  }
  /**
   * Get the registered handler for a given handleName.
   */
  getHandler(handleName) {
    return this.handlers.get(handleName);
  }
  /**
   * Send a message to a registered handler by handleName.
   * Delegates to xpcCenter.exec() which handles both main-process and renderer targets.
   */
  async send(handleName, params) {
    return xpcCenter.exec(handleName, params);
  }
  /**
   * Subscribe to a handleName in the main process.
   * The callback will be invoked when another process broadcasts to this handleName.
   */
  subscribe(handleName, callback) {
    xpcCenter.registerMainSubscriber(handleName, callback);
  }
  /**
   * Broadcast to all subscribers of a handleName, excluding the main process (self).
   * Fire-and-forget: does not wait for subscriber responses.
   */
  broadcast(handleName, params) {
    xpcCenter.broadcast(handleName, params, { type: "main", id: 0 });
  }
};
var xpcMain = new XpcMain();
function createUtilityProcess(options) {
  const { modulePath, args, ...forkOptions } = options;
  const { port1, port2 } = new electron.MessageChannelMain();
  const portId = xpcCenter.registerPort(port2);
  const child = electron.utilityProcess.fork(modulePath, args, { stdio: "pipe", ...forkOptions });
  child.postMessage({ type: "xpc:init" }, [port1]);
  let gone = false;
  const shutdown = () => {
    if (gone) return;
    gone = true;
    xpcCenter.unregisterPort(portId);
    try {
      port2.close();
    } catch (_e) {
    }
  };
  port2.on("message", async (event) => {
    if (gone) return;
    const message = event.data;
    const { type, payload, handleName } = message;
    if (type === XPC_HELLO && message.direct === 1) {
      xpcCenter.helloPort(portId);
    }
    if (type === XPC_REGISTER && handleName) {
      console.log(`[xpcMain] Utility process registered handler: ${handleName}`);
      xpcCenter.registerPortHandler(handleName, portId, message.direct === true, message.mainOnly === true);
    }
    if (type === XPC_EXEC && payload) {
      const ret = await xpcCenter.execAs({ type: "utility", portId }, payload.handleName, payload.params);
      if (gone) return;
      port2.postMessage({
        type: XPC_FINISH,
        payload: { id: payload.id, handleName: payload.handleName, ret: ret ?? null }
      });
    }
    if (type === XPC_FINISH && payload) {
      xpcCenter.handleUtilityFinish(payload, portId);
    }
    if (type === XPC_SUBSCRIBE && handleName) {
      xpcCenter.subscribePort(handleName, portId, message.direct === true);
    }
    if (type === XPC_BROADCAST && payload) {
      xpcCenter.broadcast(payload.handleName, payload.params, { type: "port", id: portId }, message.skip);
    }
  });
  port2.start();
  child.on("exit", shutdown);
  const kill = () => {
    shutdown();
    try {
      return child.kill();
    } catch (_e) {
      return false;
    }
  };
  return {
    child,
    kill
  };
}
var XPC_REGISTER2 = "__xpc_register__";
var XPC_EXEC2 = "__xpc_exec__";
var XPC_FINISH2 = "__xpc_finish__";
var XPC_SUBSCRIBE2 = "__xpc_subscribe__";
var XPC_BROADCAST2 = "__xpc_broadcast__";
var XPC_BROADCAST_DISPATCH = "__xpc_broadcast_dispatch__";
var XPC_HELLO2 = "__xpc_hello__";
var XPC_PORT = "__xpc_port__";
var XPC_ROUTE = "__xpc_route__";
var XPC_PEER_GONE = "__xpc_peer_gone__";
var XPC_OPEN_BROADCAST = "__xpc_open_broadcast__";
var XPC_CLOSE_BROADCAST = "__xpc_close_broadcast__";
var XPC_RESERVED_PREFIX = "__xpc_";
var XpcCenter = class {
  constructor() {
    /** handleName → RegistryEntry */
    this.registry = /* @__PURE__ */ new Map();
    /** port_id → MessagePortMain */
    this.port2Map = /* @__PURE__ */ new Map();
    /** MessagePortMain → port_id, reverse of port2Map for O(1) sender identification */
    this.portIdByPort = /* @__PURE__ */ new WeakMap();
    /** task.id → XpcTask (with semaphore block/unblock) */
    this.pendingTasks = /* @__PURE__ */ new Map();
    /** handleName → SubscriberEntry[] */
    this.subscribers = /* @__PURE__ */ new Map();
    /** main-process subscriber callbacks: handleName → callback */
    this.mainSubscriberCallbacks = /* @__PURE__ */ new Map();
    /** handleName → portId of the utility that registered it `mainOnly` (1.4.2): only main may call it. */
    this.mainOnlyNames = /* @__PURE__ */ new Map();
    /**
     * handleName → utilities whose registration was refused because another live utility owns the name (1.4.2), oldest first.
     * When the owner leaves, the newest live one takes the name: "fork the replacement, then end the old one" keeps working.
     */
    this.waitingClaims = /* @__PURE__ */ new Map();
    // ── direct ports (1.4.0). Peer keys: `r:<webContentsId>#<session>` and `u:<portId>`. ──
    this.directEnabled = true;
    this.relayed = 0;
    this.relayedBroadcasts = 0;
    /** webContentsId → peer key of its main-frame preload's current session */
    this.rendererPeers = /* @__PURE__ */ new Map();
    /** webContents ids whose destroyed / render-process-gone events are watched (once per webContents) */
    this.watchedContents = /* @__PURE__ */ new Set();
    /** portIds of utility processes that said hello */
    this.utilityPeers = /* @__PURE__ */ new Set();
    /** `a|b` (sorted peer keys) → [a, b]; one direct port per pair */
    this.pairs = /* @__PURE__ */ new Map();
    /** handleName → owner peer key, for names whose current owner registered them direct */
    this.directNames = /* @__PURE__ */ new Map();
    /** handleName → peer keys holding a route to its owner */
    this.routeHolders = /* @__PURE__ */ new Map();
    /** handleName → peer keys subscribed direct */
    this.directSubs = /* @__PURE__ */ new Map();
    /** handleName → peer keys with an open broadcast stream */
    this.streamSenders = /* @__PURE__ */ new Map();
  }
  init(options) {
    this.directEnabled = options?.direct !== false;
    this.setupListeners();
  }
  /** Counters and table sizes, for checking that direct traffic no longer passes through main. */
  getStats() {
    let routes = 0;
    for (const holders of this.routeHolders.values()) routes += holders.size;
    return {
      direct: this.directEnabled,
      relayed: this.relayed,
      relayedBroadcasts: this.relayedBroadcasts,
      ports: this.pairs.size,
      routes,
      peers: this.rendererPeers.size + this.utilityPeers.size,
      directNames: this.directNames.size
    };
  }
  /**
   * Register a main-process handleName in the registry with webContentsId = 0.
   */
  registerMainHandler(handleName) {
    this.registry.set(handleName, { type: "main", id: 0 });
    this.mainOnlyNames.delete(handleName);
    this.waitingClaims.delete(handleName);
    this.claim(handleName, null, false);
  }
  /**
   * Mint the identity of one utility process, exactly once, at fork time.
   * Must be called before the port starts delivering messages, so that every
   * subsequent register/subscribe/broadcast from that process shares one portId.
   *
   * Identity is deliberately NOT derived from handler registration: a utility
   * process that only broadcasts never registers a handler, and one that
   * registers N handlers must still be a single subscriber identity — otherwise
   * broadcast self-exclusion compares mismatched ids.
   *
   * @param port2 - The main-side MessagePort for this utility process
   * @returns The generated port_id
   */
  registerPort(port2) {
    const existing = this.portIdByPort.get(port2);
    if (existing != null) {
      return existing;
    }
    const portId = crypto.randomUUID();
    this.port2Map.set(portId, port2);
    this.portIdByPort.set(port2, portId);
    return portId;
  }
  /**
   * Point a handleName at an already-registered utility process.
   * Records ownership only — it never mints an identity.
   *
   * @param handleName - The handler name
   * @param portId - The port_id returned by registerPort()
   * @param direct - the registration asked for direct ports (1.4.0)
   */
  registerPortHandler(handleName, portId, direct = false, mainOnly = false) {
    const existing = this.registry.get(handleName);
    if (existing != null && existing.type === "main") {
      console.error(`[xpcCenter] refused: utility ${portId} tried to register "${handleName}", which main owns`);
      return false;
    }
    if (existing != null && existing.type === "port" && existing.id !== portId && this.port2Map.has(existing.id)) {
      const waiting = (this.waitingClaims.get(handleName) ?? []).filter((claim) => claim.portId !== portId);
      waiting.push({ portId, direct, mainOnly });
      this.waitingClaims.set(handleName, waiting);
      console.error(`[xpcCenter] refused for now: utility ${portId} tried to register "${handleName}", which utility ${existing.id} owns; it takes the name when that utility leaves`);
      return false;
    }
    this.registry.set(handleName, { type: "port", id: portId });
    if (mainOnly) this.mainOnlyNames.set(handleName, portId);
    else this.mainOnlyNames.delete(handleName);
    const key = this.utilityPeers.has(portId) ? utilityKey(portId) : null;
    this.claim(handleName, key, direct && !mainOnly && key !== null);
    return true;
  }
  /** A utility process said hello: it supports direct ports. Called by createUtilityProcess() only. */
  helloPort(portId) {
    if (!this.directEnabled || !this.port2Map.has(portId)) return;
    this.utilityPeers.add(portId);
  }
  /** A utility process subscribed; `direct` marks it reachable over a direct port. */
  subscribePort(handleName, portId, direct = false) {
    this.addSubscriber(handleName, { type: "port", id: portId });
    this.noteSubscriber(handleName, this.utilityPeers.has(portId) ? utilityKey(portId) : null, direct);
  }
  /**
   * Drop every record belonging to one utility process, and settle the tasks
   * that are waiting on it. Called when the child exits (crash included) or is
   * killed; without it, a send() to a dead utility process would post into a
   * closed port and park forever.
   *
   * Scoped strictly to this portId — other utility processes keep their routes.
   * Idempotent, because kill() and the subsequent 'exit' event both call it.
   */
  unregisterPort(portId) {
    const port2 = this.port2Map.get(portId);
    if (port2 != null) {
      this.portIdByPort.delete(port2);
    }
    this.port2Map.delete(portId);
    const freed = [];
    for (const [handleName, entry] of [...this.registry.entries()]) {
      if (entry.type === "port" && entry.id === portId) {
        this.registry.delete(handleName);
        freed.push(handleName);
      }
    }
    for (const [handleName, owner] of [...this.mainOnlyNames.entries()]) {
      if (owner === portId) this.mainOnlyNames.delete(handleName);
    }
    for (const [handleName, waiting] of [...this.waitingClaims.entries()]) {
      const kept = waiting.filter((claim) => claim.portId !== portId && this.port2Map.has(claim.portId));
      if (kept.length === 0) this.waitingClaims.delete(handleName);
      else this.waitingClaims.set(handleName, kept);
    }
    for (const [handleName, list] of [...this.subscribers.entries()]) {
      const kept = list.filter((sub) => !(sub.type === "port" && sub.id === portId));
      if (kept.length === 0) {
        this.subscribers.delete(handleName);
      } else if (kept.length !== list.length) {
        this.subscribers.set(handleName, kept);
      }
    }
    for (const task of [...this.pendingTasks.values()]) {
      if (task.targetPortId === portId) {
        task.ret = null;
        task.unblock();
      }
    }
    if (this.utilityPeers.delete(portId)) {
      this.peerLeft(utilityKey(portId));
    }
    for (const handleName of freed) {
      const waiting = this.waitingClaims.get(handleName);
      const next = waiting?.pop();
      if (waiting != null && waiting.length === 0) this.waitingClaims.delete(handleName);
      if (next != null && !this.registry.has(handleName)) {
        this.registerPortHandler(handleName, next.portId, next.direct, next.mainOnly);
      }
    }
  }
  /**
   * Handle finish message from utility process.
   * Called by xpcMain when utility process sends XPC_FINISH.
   */
  /**
   * Settle a task with a utility's answer. Pass the utility's `portId` (createUtilityProcess does): then only the utility the task
   * was forwarded to can settle it. Without it, any pending task is settled as in 1.4.1 — do not call it that way for messages a
   * utility sent.
   */
  handleUtilityFinish(payload, portId) {
    const task = this.pendingTasks.get(payload.id);
    if (task && (portId === void 0 || task.targetPortId === portId)) {
      task.ret = payload.ret ?? null;
      task.unblock();
    }
  }
  /**
   * Execute a handleName: if main-process handler, call directly;
   * otherwise forward to target renderer or utility process, block until __xpc_finish__.
   * Used by xpcMain.send(); a main-process handler it reaches sees the caller `main`.
   */
  async exec(handleName, params) {
    return this.execAs({ type: "main" }, handleName, params);
  }
  /**
   * exec() on behalf of `caller`, which a main-process handler sees through getXpcCaller().
   * Internal: used by ipcMain.handle(XPC_EXEC) and a utility process's send(). `caller` is required so a new
   * entry point cannot silently default to `main`.
   */
  async execAs(caller, handleName, params) {
    if (handleName === XPC_OPEN_BROADCAST || handleName === XPC_CLOSE_BROADCAST) {
      return this.directEnabled ? this.streamControl(caller, handleName, params) : null;
    }
    this.relayed++;
    const entry = this.registry.get(handleName);
    if (entry == null) {
      return null;
    }
    const payload = {
      id: generateXpcId(),
      handleName,
      params
    };
    if (entry.type === "main") {
      const handler = xpcMain.getHandler(handleName);
      if (!handler) {
        return null;
      }
      try {
        return await runWithXpcCaller(caller, () => handler(payload));
      } catch (error) {
        console.error("[xpcCenter] error in main handler", handleName, error);
        return null;
      }
    }
    if (entry.type === "port") {
      const port2 = this.port2Map.get(entry.id);
      if (!port2) {
        return null;
      }
      if (caller.type !== "main" && this.mainOnlyNames.get(handleName) === entry.id) {
        return null;
      }
      this.offerRoute(caller, handleName, entry);
      const task2 = new XpcTask(payload);
      task2.targetPortId = entry.id;
      this.pendingTasks.set(task2.id, task2);
      port2.postMessage({
        type: "exec",
        handleName,
        payload,
        caller: wireCaller(caller)
      });
      await task2.block();
      this.pendingTasks.delete(task2.id);
      return task2.toPayload().ret ?? null;
    }
    const target = electron.webContents.fromId(entry.id);
    if (!target || target.isDestroyed() || target.isCrashed()) {
      return null;
    }
    this.offerRoute(caller, handleName, entry);
    const task = new XpcTask(payload);
    task.targetWebContentsId = entry.id;
    this.pendingTasks.set(task.id, task);
    target.send(handleName, payload);
    await task.block();
    this.pendingTasks.delete(task.id);
    return task.toPayload().ret ?? null;
  }
  /**
   * Find the portId for a given MessagePortMain instance.
   * Returns undefined if the port was never registered via registerPort().
   */
  findPortId(port) {
    return this.portIdByPort.get(port);
  }
  /**
   * Add a subscriber for a handleName. Prevents duplicate entries.
   */
  addSubscriber(handleName, entry) {
    let list = this.subscribers.get(handleName);
    if (!list) {
      list = [];
      this.subscribers.set(handleName, list);
    }
    const exists = list.some((s) => s.type === entry.type && s.id === entry.id);
    if (!exists) {
      list.push(entry);
    }
  }
  /**
   * Register a main-process subscriber callback.
   */
  registerMainSubscriber(handleName, callback) {
    this.addSubscriber(handleName, { type: "main", id: 0 });
    if (this.mainSubscriberCallbacks.has(handleName)) {
      console.warn(
        `[xpcCenter] main subscriber for "${handleName}" overwritten \u2014 the previous callback will never run again. subscribe() keeps ONE callback per channel; use a relay if several consumers need this channel.`
      );
    }
    this.mainSubscriberCallbacks.set(handleName, callback);
    this.noteSubscriber(handleName, null, false);
  }
  /**
   * Broadcast to all subscribers of a handleName, excluding the sender.
   * Fire-and-forget: does not wait for subscriber responses.
   * `skip` (1.4.0): peer keys an openBroadcast stream already delivered to over direct ports.
   */
  broadcast(handleName, params, sender, skip) {
    const list = this.subscribers.get(handleName);
    if (!list || list.length === 0) return;
    this.relayedBroadcasts++;
    const skipped = Array.isArray(skip) && skip.length > 0 ? new Set(skip) : null;
    const payload = {
      id: generateXpcId(),
      handleName,
      params
    };
    for (const sub of list) {
      if (sub.type === sender.type && sub.id === sender.id) continue;
      if (skipped) {
        const key = this.subscriberKeyOf(sub);
        if (key !== void 0 && skipped.has(key)) continue;
      }
      if (sub.type === "main") {
        const callback = this.mainSubscriberCallbacks.get(handleName);
        if (callback) {
          try {
            callback(payload);
          } catch (_e) {
          }
        }
      } else if (sub.type === "renderer") {
        const target = electron.webContents.fromId(sub.id);
        if (target && !target.isDestroyed() && !target.isCrashed()) {
          target.send(XPC_BROADCAST_DISPATCH, payload);
        }
      } else if (sub.type === "port") {
        const port2 = this.port2Map.get(sub.id);
        if (port2) {
          port2.postMessage({
            type: XPC_BROADCAST_DISPATCH,
            payload
          });
        }
      }
    }
  }
  setupListeners() {
    electron.ipcMain.on(XPC_REGISTER2, (event, payload) => {
      const existing = this.registry.get(payload.handleName);
      if (existing != null && (existing.type === "main" || existing.type === "port")) {
        console.error(`[xpcCenter] refused: renderer ${event.sender.id} tried to register "${payload.handleName}", which ${existing.type === "main" ? "main" : `utility ${existing.id}`} owns`);
        return;
      }
      if (existing != null && !(existing.type === "renderer" && existing.id === event.sender.id)) {
        console.log(`[xpcCenter] handler "${payload.handleName}" overwritten: ${existing.type}:${existing.id} \u2192 renderer:${event.sender.id}`);
      }
      this.registry.set(payload.handleName, { type: "renderer", id: event.sender.id });
      const key = this.rendererKeyOfEvent(event);
      this.claim(payload.handleName, key, payload.direct === true && key !== null);
    });
    electron.ipcMain.handle(XPC_EXEC2, async (event, payload) => {
      return this.execAs(createRendererCaller(event), payload.handleName, payload.params);
    });
    electron.ipcMain.on(XPC_FINISH2, (event, payload) => {
      const task = this.pendingTasks.get(payload?.id);
      if (task && task.targetWebContentsId !== void 0 && task.targetWebContentsId === event.sender?.id) {
        task.ret = payload.ret ?? null;
        task.unblock();
      }
    });
    electron.ipcMain.on(XPC_SUBSCRIBE2, (event, payload) => {
      this.addSubscriber(payload.handleName, { type: "renderer", id: event.sender.id });
      this.noteSubscriber(payload.handleName, this.rendererKeyOfEvent(event), payload.direct === true);
    });
    electron.ipcMain.on(XPC_BROADCAST2, (event, payload) => {
      this.broadcast(payload.handleName, payload.params, { type: "renderer", id: event.sender.id }, payload.skip);
    });
    if (!this.directEnabled) return;
    electron.ipcMain.on(XPC_HELLO2, (event, payload) => {
      if (!payload || payload.direct !== 1 || typeof payload.session !== "string") return;
      if (!isMainFrameEvent(event)) return;
      const contents = event.sender;
      const key = `r:${contents.id}#${payload.session}`;
      const previous = this.rendererPeers.get(contents.id);
      if (previous === key) return;
      if (previous !== void 0) this.peerLeft(previous);
      this.rendererPeers.set(contents.id, key);
      this.watchContents(contents);
    });
  }
  // ───────────────────────────── direct ports (1.4.0) ─────────────────────────────
  /**
   * Record a registration of `handleName` by `ownerKey` (null: main, a process without hello, or a subframe).
   * Any new registration withdraws the routes to the old owner, unless the same owner re-registers direct; an old
   * direct owner that lost the name is told to stop serving it, so a direct call still on its way gets a miss.
   */
  claim(handleName, ownerKey, direct) {
    if (!this.directEnabled) return;
    if (direct && handleName.startsWith(XPC_RESERVED_PREFIX)) {
      console.error(`[xpcCenter] "${handleName}" is reserved and cannot be registered direct`);
      direct = false;
    }
    const previous = this.directNames.get(handleName);
    const keepRoutes = direct && ownerKey !== null && previous === ownerKey;
    const holders = this.routeHolders.get(handleName);
    if (holders && !keepRoutes) {
      this.routeHolders.delete(handleName);
      for (const holder of holders) {
        if (holder !== ownerKey) this.postToPeer(holder, XPC_ROUTE, { handleName, peer: null });
      }
    }
    if (previous !== void 0 && previous !== ownerKey) {
      this.postToPeer(previous, XPC_ROUTE, { handleName, peer: null });
    }
    if (direct && ownerKey !== null) {
      this.directNames.set(handleName, ownerKey);
      this.postToPeer(ownerKey, XPC_ROUTE, { handleName, peer: null, serve: true });
      if (keepRoutes && holders) {
        for (const holder of holders) this.postToPeer(holder, XPC_ROUTE, { handleName, peer: ownerKey });
      }
    } else {
      this.directNames.delete(handleName);
    }
  }
  /** While forwarding a call to a direct owner, give the caller a port to it and a route for the name. */
  offerRoute(caller, handleName, entry) {
    if (!this.directEnabled) return;
    const owner = this.directNames.get(handleName);
    if (owner === void 0 || owner !== this.ownerKeyOf(entry)) return;
    const callerKey = this.callerKeyOf(caller);
    if (callerKey === void 0 || callerKey === owner) return;
    let holders = this.routeHolders.get(handleName);
    if (holders?.has(callerKey)) return;
    if (!this.ensurePair(callerKey, owner)) return;
    if (!holders) {
      holders = /* @__PURE__ */ new Set();
      this.routeHolders.set(handleName, holders);
    }
    holders.add(callerKey);
    this.postToPeer(callerKey, XPC_ROUTE, { handleName, peer: owner });
  }
  /** One port per pair of processes. Both sides get their end before anything else is sent to them. */
  ensurePair(a, b) {
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (this.pairs.has(key)) return true;
    if (!this.isReachable(a) || !this.isReachable(b)) return false;
    const { port1, port2 } = new electron.MessageChannelMain();
    this.pairs.set(key, a < b ? [a, b] : [b, a]);
    const sentA = this.postPortTo(a, b, port1);
    const sentB = this.postPortTo(b, a, port2);
    if (sentA && sentB) return true;
    this.pairs.delete(key);
    if (sentA) this.postToPeer(a, XPC_PEER_GONE, { peer: b });
    if (sentB) this.postToPeer(b, XPC_PEER_GONE, { peer: a });
    try {
      port1.close();
    } catch (_e) {
    }
    try {
      port2.close();
    } catch (_e) {
    }
    return false;
  }
  /** A peer left: drop its pairs, routes, names, subscriptions and streams, and tell each partner. */
  peerLeft(key) {
    for (const [pairKey, [a, b]] of [...this.pairs.entries()]) {
      if (a !== key && b !== key) continue;
      this.pairs.delete(pairKey);
      this.postToPeer(a === key ? b : a, XPC_PEER_GONE, { peer: key });
    }
    for (const [handleName, owner] of [...this.directNames.entries()]) {
      if (owner !== key) continue;
      this.directNames.delete(handleName);
      this.routeHolders.delete(handleName);
    }
    for (const table of [this.routeHolders, this.directSubs, this.streamSenders]) {
      for (const [handleName, set] of [...table.entries()]) {
        if (set.delete(key) && set.size === 0) table.delete(handleName);
      }
    }
  }
  /** Record a subscription; tell open streams of this name that their audience changed. */
  noteSubscriber(handleName, key, direct) {
    if (!this.directEnabled) return;
    if (key !== null) {
      let set = this.directSubs.get(handleName);
      if (direct && !handleName.startsWith(XPC_RESERVED_PREFIX)) {
        if (!set) {
          set = /* @__PURE__ */ new Set();
          this.directSubs.set(handleName, set);
        }
        set.add(key);
      } else if (set && set.delete(key) && set.size === 0) {
        this.directSubs.delete(handleName);
      }
    }
    const senders = this.streamSenders.get(handleName);
    if (!senders) return;
    for (const sender of senders) {
      if (sender !== key) this.postToPeer(sender, XPC_ROUTE, { handleName, peer: null, broadcast: true });
    }
  }
  /** `__xpc_open_broadcast__` / `__xpc_close_broadcast__` from a stream sender. */
  streamControl(caller, handleName, params) {
    const name = params?.handleName;
    const key = this.callerKeyOf(caller);
    if (key === void 0 || typeof name !== "string") return null;
    if (handleName === XPC_CLOSE_BROADCAST) {
      const senders2 = this.streamSenders.get(name);
      if (senders2 && senders2.delete(key) && senders2.size === 0) this.streamSenders.delete(name);
      return true;
    }
    let senders = this.streamSenders.get(name);
    if (!senders) {
      senders = /* @__PURE__ */ new Set();
      this.streamSenders.set(name, senders);
    }
    senders.add(key);
    const peers = [];
    let others = false;
    const direct = this.directSubs.get(name);
    for (const sub of this.subscribers.get(name) ?? []) {
      const subKey = this.subscriberKeyOf(sub);
      if (subKey === key) continue;
      if (subKey !== void 0 && direct?.has(subKey) && this.ensurePair(key, subKey)) {
        peers.push(subKey);
      } else {
        others = true;
      }
    }
    return { peers, others };
  }
  callerKeyOf(caller) {
    if (caller.type === "utility") {
      return this.utilityPeers.has(caller.portId) ? utilityKey(caller.portId) : void 0;
    }
    if (caller.type === "renderer") {
      if (!isMainFrameCaller(caller, caller.webContents)) return void 0;
      return this.rendererPeers.get(caller.webContents.id);
    }
    return void 0;
  }
  ownerKeyOf(entry) {
    if (entry.type === "port") {
      return this.utilityPeers.has(entry.id) ? utilityKey(entry.id) : void 0;
    }
    if (entry.type === "renderer") return this.rendererPeers.get(entry.id);
    return void 0;
  }
  subscriberKeyOf(sub) {
    if (sub.type === "port") return this.utilityPeers.has(sub.id) ? utilityKey(sub.id) : void 0;
    if (sub.type === "renderer") return this.rendererPeers.get(sub.id);
    return void 0;
  }
  rendererKeyOfEvent(event) {
    if (!this.directEnabled || !isMainFrameEvent(event)) return null;
    return this.rendererPeers.get(event.sender.id) ?? null;
  }
  /** destroyed / render-process-gone end the current session. One listener each, once per webContents. */
  watchContents(contents) {
    const id = contents.id;
    if (this.watchedContents.has(id)) return;
    this.watchedContents.add(id);
    const leave = () => {
      const key = this.rendererPeers.get(id);
      if (key === void 0) return;
      this.rendererPeers.delete(id);
      this.peerLeft(key);
    };
    if (typeof contents.once === "function") {
      contents.once("destroyed", () => {
        this.watchedContents.delete(id);
        leave();
      });
    }
    if (typeof contents.on === "function") {
      contents.on("render-process-gone", leave);
    }
  }
  isReachable(key) {
    if (key.startsWith("u:")) return this.port2Map.has(key.slice(2));
    const contents = this.liveContentsOf(key);
    return contents !== void 0;
  }
  /** The webContents of a renderer key, only while that key is its current session. */
  liveContentsOf(key) {
    const id = rendererIdOf(key);
    if (id === void 0 || this.rendererPeers.get(id) !== key) return void 0;
    const contents = electron.webContents.fromId(id);
    if (!contents || contents.isDestroyed()) return void 0;
    return contents;
  }
  postPortTo(to, peer, port) {
    try {
      if (to.startsWith("u:")) {
        const port2 = this.port2Map.get(to.slice(2));
        if (!port2) return false;
        port2.postMessage({ type: XPC_PORT, peer }, [port]);
        return true;
      }
      const contents = this.liveContentsOf(to);
      if (!contents) return false;
      contents.postMessage(XPC_PORT, { peer }, [port]);
      return true;
    } catch (error) {
      console.error("[xpcCenter] could not hand a direct port to", to, error);
      return false;
    }
  }
  postToPeer(to, channel, message) {
    try {
      if (to.startsWith("u:")) {
        this.port2Map.get(to.slice(2))?.postMessage({ type: channel, ...message });
        return;
      }
      this.liveContentsOf(to)?.send(channel, message);
    } catch (_e) {
    }
  }
};
var utilityKey = (portId) => `u:${portId}`;
var wireCaller = (caller) => {
  if (caller.type === "utility") return { type: "utility", portId: caller.portId };
  if (caller.type === "renderer") {
    let webContentsId;
    try {
      webContentsId = caller.webContents.id;
    } catch {
      webContentsId = void 0;
    }
    return { type: "renderer", webContentsId, processId: caller.processId, frameId: caller.frameId };
  }
  return { type: "main" };
};
var rendererIdOf = (key) => {
  if (!key.startsWith("r:")) return void 0;
  const id = Number(key.slice(2, key.indexOf("#")));
  return Number.isInteger(id) ? id : void 0;
};
var isMainFrameEvent = (event) => {
  try {
    const mainFrame = event.sender.mainFrame;
    if (!mainFrame || !Number.isInteger(event.processId) || !Number.isInteger(event.frameId)) return false;
    return event.processId === mainFrame.processId && event.frameId === mainFrame.routingId;
  } catch {
    return false;
  }
};
var xpcCenter = new XpcCenter();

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

// src/main/xpcMain.handler.ts
var XpcMainHandler = class {
  constructor() {
    const className = this.constructor.name;
    const methodNames = getHandlerMethodNames(Object.getPrototypeOf(this));
    for (const methodName of methodNames) {
      const channel = buildXpcChannel(className, methodName);
      const method = this[methodName].bind(this);
      xpcMain.handle(channel, async (payload) => {
        try {
          return await method(payload.params);
        } catch (error) {
          console.error("[XpcMainHandler] error in", channel, error);
          return null;
        }
      });
    }
  }
};

// src/main/xpcMain.emitter.ts
var createXpcMainEmitter = (className) => {
  return new Proxy({}, {
    get(_target, prop) {
      const channel = buildXpcChannel(className, prop);
      return (params) => xpcMain.send(channel, params);
    }
  });
};

exports.XpcMainHandler = XpcMainHandler;
exports.XpcTask = XpcTask;
exports.createUtilityProcess = createUtilityProcess;
exports.createXpcMainEmitter = createXpcMainEmitter;
exports.getXpcCaller = getXpcCaller;
exports.isMainFrameCaller = isMainFrameCaller;
exports.xpcCenter = xpcCenter;
exports.xpcIgnore = xpcIgnore;
exports.xpcMain = xpcMain;
//# sourceMappingURL=index.js.map
//# sourceMappingURL=index.js.map