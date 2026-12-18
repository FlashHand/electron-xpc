import { ipcMain, webContents, MessagePortMain, MessageChannelMain } from 'electron';
import { XpcPayload } from '../shared/xpc.type';
import { XpcTask } from './xpcTask.helper';
import { generateXpcId } from './xpcId.helper';
import { createRendererCaller, isMainFrameCaller, runWithXpcCaller, type XpcCaller } from './xpcCaller.helper';
import { xpcMain } from './xpcMain.helper';
import { randomUUID } from 'crypto';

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
/** Names main answers itself over the exec path, so an old main answers null and nothing on the wire changes. */
const XPC_OPEN_BROADCAST = '__xpc_open_broadcast__';
const XPC_CLOSE_BROADCAST = '__xpc_close_broadcast__';
/** Internal names start with this; none of them can be registered direct. */
const XPC_RESERVED_PREFIX = '__xpc_';

interface RegistryEntry {
  type: 'main' | 'renderer' | 'port';
  id: number | string; // 0 for main, webContentsId for renderer, port_id (uuid) for port
}

export interface SubscriberEntry {
  type: 'main' | 'renderer' | 'port';
  id: number | string; // 0 for main, webContentsId for renderer, port_id (uuid) for port
}

export interface XpcCenterOptions {
  /** Direct ports between processes (1.4.0). Default true; false keeps every call on the 1.3.1 path. */
  direct?: boolean;
}

export interface XpcCenterStats {
  /** whether direct ports are enabled */
  direct: boolean;
  /** send() calls routed through main (control calls of openBroadcast excluded) */
  relayed: number;
  /** broadcasts fanned out by main */
  relayedBroadcasts: number;
  /** direct ports created and still alive, one per process pair */
  ports: number;
  /** routes pushed to callers and not withdrawn */
  routes: number;
  /** processes that said hello and can take part */
  peers: number;
  /** names registered direct */
  directNames: number;
}

/**
 * XpcCenter: runs in the main process.
 * - Listens for __xpc_register__: renderer registers a handleName, center stores {handleName → webContentsId}
 * - Listens for __xpc_exec__ (ipcMain.handle): renderer invokes exec, center forwards to target renderer or utility process,
 *   blocks via semaphore until __xpc_finish__ is received, then returns result.
 * - Listens for __xpc_finish__: target renderer/utility finished execution, unblocks the pending task.
 * - 1.4.0: pairs processes with a direct port for names registered `direct`, pushes routes, and tells the
 *   partners of a process that leaves (docs/features/direct-port.md).
 */
class XpcCenter {
  /** handleName → RegistryEntry */
  private registry = new Map<string, RegistryEntry>();
  /** port_id → MessagePortMain */
  private port2Map = new Map<string, MessagePortMain>();
  /** MessagePortMain → port_id, reverse of port2Map for O(1) sender identification */
  private portIdByPort = new WeakMap<MessagePortMain, string>();
  /** task.id → XpcTask (with semaphore block/unblock) */
  private pendingTasks = new Map<string, XpcTask>();
  /** handleName → SubscriberEntry[] */
  private subscribers = new Map<string, SubscriberEntry[]>();
  /** main-process subscriber callbacks: handleName → callback */
  private mainSubscriberCallbacks = new Map<string, (payload: XpcPayload) => void>();
  /** handleName → portId of the utility that registered it `mainOnly` (1.4.2): only main may call it. */
  private mainOnlyNames = new Map<string, string>();
  /**
   * handleName → utilities whose registration was refused because another live utility owns the name (1.4.2), oldest first.
   * When the owner leaves, the newest live one takes the name: "fork the replacement, then end the old one" keeps working.
   */
  private waitingClaims = new Map<string, Array<{ portId: string; direct: boolean; mainOnly: boolean }>>();

  // ── direct ports (1.4.0). Peer keys: `r:<webContentsId>#<session>` and `u:<portId>`. ──
  private directEnabled = true;
  private relayed = 0;
  private relayedBroadcasts = 0;
  /** webContentsId → peer key of its main-frame preload's current session */
  private rendererPeers = new Map<number, string>();
  /** webContents ids whose destroyed / render-process-gone events are watched (once per webContents) */
  private watchedContents = new Set<number>();
  /** portIds of utility processes that said hello */
  private utilityPeers = new Set<string>();
  /** `a|b` (sorted peer keys) → [a, b]; one direct port per pair */
  private pairs = new Map<string, [string, string]>();
  /** handleName → owner peer key, for names whose current owner registered them direct */
  private directNames = new Map<string, string>();
  /** handleName → peer keys holding a route to its owner */
  private routeHolders = new Map<string, Set<string>>();
  /** handleName → peer keys subscribed direct */
  private directSubs = new Map<string, Set<string>>();
  /** handleName → peer keys with an open broadcast stream */
  private streamSenders = new Map<string, Set<string>>();

  init(options?: XpcCenterOptions): void {
    this.directEnabled = options?.direct !== false;
    this.setupListeners();
  }

  /** Counters and table sizes, for checking that direct traffic no longer passes through main. */
  getStats(): XpcCenterStats {
    let routes = 0;
    for (const holders of this.routeHolders.values()) routes += holders.size;
    return {
      direct: this.directEnabled,
      relayed: this.relayed,
      relayedBroadcasts: this.relayedBroadcasts,
      ports: this.pairs.size,
      routes,
      peers: this.rendererPeers.size + this.utilityPeers.size,
      directNames: this.directNames.size,
    };
  }

  /**
   * Register a main-process handleName in the registry with webContentsId = 0.
   */
  registerMainHandler(handleName: string): void {
    this.registry.set(handleName, { type: 'main', id: 0 });
    this.mainOnlyNames.delete(handleName);
    this.waitingClaims.delete(handleName);
    // Main handlers never go direct; taking a name over withdraws the old owner's routes.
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
  registerPort(port2: MessagePortMain): string {
    const existing = this.portIdByPort.get(port2);
    if (existing != null) {
      return existing;
    }
    const portId = randomUUID();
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
  registerPortHandler(handleName: string, portId: string, direct = false, mainOnly = false): boolean {
    // 1.4.2: a name main owns, or a name another live utility owns, is not taken over (docs/issues/renderer-isolation.md #1).
    // The same utility registering again keeps working; a utility that exited has had its names removed already.
    const existing = this.registry.get(handleName);
    if (existing != null && existing.type === 'main') {
      console.error(`[xpcCenter] refused: utility ${portId} tried to register "${handleName}", which main owns`);
      return false;
    }
    if (existing != null && existing.type === 'port' && existing.id !== portId && this.port2Map.has(existing.id as string)) {
      const waiting = (this.waitingClaims.get(handleName) ?? []).filter(claim => claim.portId !== portId);
      waiting.push({ portId, direct, mainOnly });
      this.waitingClaims.set(handleName, waiting);
      console.error(`[xpcCenter] refused for now: utility ${portId} tried to register "${handleName}", which utility ${existing.id} owns; it takes the name when that utility leaves`);
      return false;
    }
    this.registry.set(handleName, { type: 'port', id: portId });
    if (mainOnly) this.mainOnlyNames.set(handleName, portId);
    else this.mainOnlyNames.delete(handleName);
    const key = this.utilityPeers.has(portId) ? utilityKey(portId) : null;
    // A main-only handler is never reached over a direct port: no direct call comes from main.
    this.claim(handleName, key, direct && !mainOnly && key !== null);
    return true;
  }

  /** A utility process said hello: it supports direct ports. Called by createUtilityProcess() only. */
  helloPort(portId: string): void {
    if (!this.directEnabled || !this.port2Map.has(portId)) return;
    this.utilityPeers.add(portId);
  }

  /** A utility process subscribed; `direct` marks it reachable over a direct port. */
  subscribePort(handleName: string, portId: string, direct = false): void {
    this.addSubscriber(handleName, { type: 'port', id: portId });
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
  unregisterPort(portId: string): void {
    const port2 = this.port2Map.get(portId);
    if (port2 != null) {
      this.portIdByPort.delete(port2);
    }
    this.port2Map.delete(portId);

    // Snapshot before mutating: deleting while iterating a Map is unsafe.
    const freed: string[] = [];
    for (const [handleName, entry] of [...this.registry.entries()]) {
      if (entry.type === 'port' && entry.id === portId) {
        this.registry.delete(handleName);
        freed.push(handleName);
      }
    }
    for (const [handleName, owner] of [...this.mainOnlyNames.entries()]) {
      if (owner === portId) this.mainOnlyNames.delete(handleName);
    }
    for (const [handleName, waiting] of [...this.waitingClaims.entries()]) {
      const kept = waiting.filter(claim => claim.portId !== portId && this.port2Map.has(claim.portId));
      if (kept.length === 0) this.waitingClaims.delete(handleName);
      else this.waitingClaims.set(handleName, kept);
    }

    for (const [handleName, list] of [...this.subscribers.entries()]) {
      const kept = list.filter(sub => !(sub.type === 'port' && sub.id === portId));
      if (kept.length === 0) {
        this.subscribers.delete(handleName);
      } else if (kept.length !== list.length) {
        this.subscribers.set(handleName, kept);
      }
    }

    // Settle callers that will never receive an answer.
    for (const task of [...this.pendingTasks.values()]) {
      if (task.targetPortId === portId) {
        task.ret = null;
        task.unblock();
      }
    }

    // Its direct partners close their ports and settle their direct calls with null.
    if (this.utilityPeers.delete(portId)) {
      this.peerLeft(utilityKey(portId));
    }

    // 1.4.2: a name this utility owned goes to the newest live utility that asked for it while it was owned.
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
  handleUtilityFinish(payload: XpcPayload, portId?: string): void {
    const task = this.pendingTasks.get(payload.id);
    // 1.4.2: only the utility the task was forwarded to may settle it (createUtilityProcess always passes its portId).
    if (task && (portId === undefined || task.targetPortId === portId)) {
      task.ret = payload.ret ?? null;
      task.unblock();
    }
  }

  /**
   * Execute a handleName: if main-process handler, call directly;
   * otherwise forward to target renderer or utility process, block until __xpc_finish__.
   * Used by xpcMain.send(); a main-process handler it reaches sees the caller `main`.
   */
  async exec(handleName: string, params?: any): Promise<any> {
    return this.execAs({ type: 'main' }, handleName, params);
  }

  /**
   * exec() on behalf of `caller`, which a main-process handler sees through getXpcCaller().
   * Internal: used by ipcMain.handle(XPC_EXEC) and a utility process's send(). `caller` is required so a new
   * entry point cannot silently default to `main`.
   */
  async execAs(caller: XpcCaller, handleName: string, params?: any): Promise<any> {
    if (handleName === XPC_OPEN_BROADCAST || handleName === XPC_CLOSE_BROADCAST) {
      // Not counted in relayed. With direct ports off there are no streams: answer null, the stream falls back.
      return this.directEnabled ? this.streamControl(caller, handleName, params) : null;
    }
    this.relayed++;

    const entry = this.registry.get(handleName);
    if (entry == null) {
      return null;
    }

    const payload: XpcPayload = {
      id: generateXpcId(),
      handleName,
      params,
    };

    // Main process handler
    if (entry.type === 'main') {
      const handler = xpcMain.getHandler(handleName);
      if (!handler) {
        return null;
      }
      try {
        return await runWithXpcCaller(caller, () => handler(payload));
      } catch (error) {
        console.error('[xpcCenter] error in main handler', handleName, error);
        return null;
      }
    }

    // Utility process handler (type: port)
    if (entry.type === 'port') {
      const port2 = this.port2Map.get(entry.id as string);
      if (!port2) {
        return null;
      }
      // 1.4.2: a handler its utility registered `mainOnly` answers main only; anyone else gets null and it does not run.
      if (caller.type !== 'main' && this.mainOnlyNames.get(handleName) === entry.id) {
        return null;
      }

      // Direct owner: hand the caller a port and a route before this call's result, so its next call can go direct.
      this.offerRoute(caller, handleName, entry);

      // Create semaphore-blocked task
      const task = new XpcTask(payload);
      task.targetPortId = entry.id as string;
      this.pendingTasks.set(task.id, task);

      // Forward to utility process via MessagePort
      // `caller` (1.4.2, optional): the utility's getXpcCaller() reads it; older utilities ignore the field.
      port2.postMessage({
        type: 'exec',
        handleName,
        payload,
        caller: wireCaller(caller),
      });

      // Block until __xpc_finish__ unblocks
      await task.block();
      this.pendingTasks.delete(task.id);

      return task.toPayload().ret ?? null;
    }

    // Renderer process handler
    const target = webContents.fromId(entry.id as number);
    if (!target || target.isDestroyed() || target.isCrashed()) {
      return null;
    }

    this.offerRoute(caller, handleName, entry);

    // Create semaphore-blocked task
    const task = new XpcTask(payload);
    task.targetWebContentsId = entry.id as number;

    this.pendingTasks.set(task.id, task);

    // Forward handleName event + payload to target renderer
    target.send(handleName, payload);

    // Block until __xpc_finish__ unblocks
    await task.block();
    this.pendingTasks.delete(task.id);

    return task.toPayload().ret ?? null;
  }

  /**
   * Find the portId for a given MessagePortMain instance.
   * Returns undefined if the port was never registered via registerPort().
   */
  findPortId(port: MessagePortMain): string | undefined {
    return this.portIdByPort.get(port);
  }

  /**
   * Add a subscriber for a handleName. Prevents duplicate entries.
   */
  addSubscriber(handleName: string, entry: SubscriberEntry): void {
    let list = this.subscribers.get(handleName);
    if (!list) {
      list = [];
      this.subscribers.set(handleName, list);
    }
    // Prevent duplicate
    const exists = list.some(s => s.type === entry.type && s.id === entry.id);
    if (!exists) {
      list.push(entry);
    }
  }

  /**
   * Register a main-process subscriber callback.
   */
  registerMainSubscriber(handleName: string, callback: (payload: XpcPayload) => void): void {
    this.addSubscriber(handleName, { type: 'main', id: 0 });
  // Overwrite is the intended semantics — it is what keeps a re-subscribing consumer from
  // accumulating listeners, which matters because there is deliberately no unsubscribe().
  // But it is silent, so TWO DIFFERENT consumers on one channel means the earlier one is
  // permanently dead with no error anywhere. Say so at the moment it happens.
  // See docs/issues/duplicate-subscribe-is-silent.md
    if (this.mainSubscriberCallbacks.has(handleName)) {
      console.warn(
        `[xpcCenter] main subscriber for "${handleName}" overwritten — the previous callback will never run again. subscribe() keeps ONE callback per channel; use a relay if several consumers need this channel.`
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
  broadcast(handleName: string, params: any, sender: SubscriberEntry, skip?: string[]): void {
    const list = this.subscribers.get(handleName);
    if (!list || list.length === 0) return;
    this.relayedBroadcasts++;
    const skipped = Array.isArray(skip) && skip.length > 0 ? new Set(skip) : null;

    const payload: XpcPayload = {
      id: generateXpcId(),
      handleName,
      params,
    };

    for (const sub of list) {
      // Skip the sender
      if (sub.type === sender.type && sub.id === sender.id) continue;
      if (skipped) {
        const key = this.subscriberKeyOf(sub);
        if (key !== undefined && skipped.has(key)) continue;
      }

      if (sub.type === 'main') {
        const callback = this.mainSubscriberCallbacks.get(handleName);
        if (callback) {
          try { callback(payload); } catch (_e) { /* ignore */ }
        }
      } else if (sub.type === 'renderer') {
        const target = webContents.fromId(sub.id as number);
        if (target && !target.isDestroyed() && !target.isCrashed()) {
          target.send(XPC_BROADCAST_DISPATCH, payload);
        }
      } else if (sub.type === 'port') {
        const port2 = this.port2Map.get(sub.id as string);
        if (port2) {
          port2.postMessage({
            type: XPC_BROADCAST_DISPATCH,
            payload,
          });
        }
      }
    }
  }

  private setupListeners(): void {
    // Renderer registers a handleName (overwrites previous registration for the same handleName)
    ipcMain.on(XPC_REGISTER, (event, payload: { handleName: string; direct?: boolean }) => {
      const existing = this.registry.get(payload.handleName);
      // 1.4.2: a renderer cannot take over a name main or a utility owns (docs/issues/renderer-isolation.md #1).
      // Between renderers the last registration still wins, as before: windows are recreated with new ids.
      if (existing != null && (existing.type === 'main' || existing.type === 'port')) {
        console.error(`[xpcCenter] refused: renderer ${event.sender.id} tried to register "${payload.handleName}", which ${existing.type === 'main' ? 'main' : `utility ${existing.id}`} owns`);
        return;
      }
      if (existing != null && !(existing.type === 'renderer' && existing.id === event.sender.id)) {
        console.log(`[xpcCenter] handler "${payload.handleName}" overwritten: ${existing.type}:${existing.id} → renderer:${event.sender.id}`);
      }
      this.registry.set(payload.handleName, { type: 'renderer', id: event.sender.id });
      const key = this.rendererKeyOfEvent(event);
      this.claim(payload.handleName, key, payload.direct === true && key !== null);
    });

    // Renderer invokes exec via IPC
    ipcMain.handle(XPC_EXEC, async (event, payload: XpcPayload): Promise<any> => {
      // The invoke event is the only place the calling WebContents and frame are known; record them on arrival.
      return this.execAs(createRendererCaller(event), payload.handleName, payload.params);
    });

    // Target renderer finished execution, unblock pending task
    ipcMain.on(XPC_FINISH, (event, payload: XpcPayload) => {
      const task = this.pendingTasks.get(payload?.id);
      // 1.4.2: only the renderer the task was forwarded to may settle it (docs/issues/renderer-isolation.md #3).
      if (task && task.targetWebContentsId !== undefined && task.targetWebContentsId === event.sender?.id) {
        task.ret = payload.ret ?? null;
        task.unblock();
      }
    });

    // Renderer subscribes to a handleName
    ipcMain.on(XPC_SUBSCRIBE, (event, payload: { handleName: string; direct?: boolean }) => {
      this.addSubscriber(payload.handleName, { type: 'renderer', id: event.sender.id });
      this.noteSubscriber(payload.handleName, this.rendererKeyOfEvent(event), payload.direct === true);
    });

    // Renderer requests broadcast
    ipcMain.on(XPC_BROADCAST, (event, payload: { handleName: string; params?: any; skip?: string[] }) => {
      this.broadcast(payload.handleName, payload.params, { type: 'renderer', id: event.sender.id }, payload.skip);
    });

    if (!this.directEnabled) return;

    // A main-frame preload that supports direct ports. A new session from the same webContents is a reload or
    // navigation: the previous page has left.
    ipcMain.on(XPC_HELLO, (event, payload: { session?: string; direct?: number }) => {
      if (!payload || payload.direct !== 1 || typeof payload.session !== 'string') return;
      if (!isMainFrameEvent(event)) return;
      const contents = event.sender;
      const key = `r:${contents.id}#${payload.session}`;
      const previous = this.rendererPeers.get(contents.id);
      if (previous === key) return;
      if (previous !== undefined) this.peerLeft(previous);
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
  private claim(handleName: string, ownerKey: string | null, direct: boolean): void {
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
    if (previous !== undefined && previous !== ownerKey) {
      this.postToPeer(previous, XPC_ROUTE, { handleName, peer: null });
    }
    if (direct && ownerKey !== null) {
      this.directNames.set(handleName, ownerKey);
      // After any stop sent to this owner earlier (same FIFO link): serve it again.
      this.postToPeer(ownerKey, XPC_ROUTE, { handleName, peer: null, serve: true });
      // The same owner registering again (e.g. removeHandle, then handle): a holder that dropped its route after a
      // miss gets it back. Idempotent for holders that still have it.
      if (keepRoutes && holders) {
        for (const holder of holders) this.postToPeer(holder, XPC_ROUTE, { handleName, peer: ownerKey });
      }
    } else {
      this.directNames.delete(handleName);
    }
  }

  /** While forwarding a call to a direct owner, give the caller a port to it and a route for the name. */
  private offerRoute(caller: XpcCaller, handleName: string, entry: RegistryEntry): void {
    if (!this.directEnabled) return;
    const owner = this.directNames.get(handleName);
    if (owner === undefined || owner !== this.ownerKeyOf(entry)) return;
    const callerKey = this.callerKeyOf(caller);
    if (callerKey === undefined || callerKey === owner) return;
    let holders = this.routeHolders.get(handleName);
    if (holders?.has(callerKey)) return;
    if (!this.ensurePair(callerKey, owner)) return;
    if (!holders) {
      holders = new Set();
      this.routeHolders.set(handleName, holders);
    }
    holders.add(callerKey);
    this.postToPeer(callerKey, XPC_ROUTE, { handleName, peer: owner });
  }

  /** One port per pair of processes. Both sides get their end before anything else is sent to them. */
  private ensurePair(a: string, b: string): boolean {
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (this.pairs.has(key)) return true;
    if (!this.isReachable(a) || !this.isReachable(b)) return false;
    const { port1, port2 } = new MessageChannelMain();
    this.pairs.set(key, a < b ? [a, b] : [b, a]);
    const sentA = this.postPortTo(a, b, port1);
    const sentB = this.postPortTo(b, a, port2);
    if (sentA && sentB) return true;
    // One side could not take its end: undo, and tell the side that did.
    this.pairs.delete(key);
    if (sentA) this.postToPeer(a, XPC_PEER_GONE, { peer: b });
    if (sentB) this.postToPeer(b, XPC_PEER_GONE, { peer: a });
    try { port1.close(); } catch (_e) { /* transferred */ }
    try { port2.close(); } catch (_e) { /* transferred */ }
    return false;
  }

  /** A peer left: drop its pairs, routes, names, subscriptions and streams, and tell each partner. */
  private peerLeft(key: string): void {
    for (const [pairKey, [a, b]] of [...this.pairs.entries()]) {
      if (a !== key && b !== key) continue;
      this.pairs.delete(pairKey);
      this.postToPeer(a === key ? b : a, XPC_PEER_GONE, { peer: key });
    }
    for (const [handleName, owner] of [...this.directNames.entries()]) {
      if (owner !== key) continue;
      // Every holder of these routes is paired with `key` and has just been told it left.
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
  private noteSubscriber(handleName: string, key: string | null, direct: boolean): void {
    if (!this.directEnabled) return;
    if (key !== null) {
      let set = this.directSubs.get(handleName);
      if (direct && !handleName.startsWith(XPC_RESERVED_PREFIX)) {
        if (!set) {
          set = new Set();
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
  private streamControl(caller: XpcCaller, handleName: string, params: any): any {
    const name = params?.handleName;
    const key = this.callerKeyOf(caller);
    if (key === undefined || typeof name !== 'string') return null;
    if (handleName === XPC_CLOSE_BROADCAST) {
      const senders = this.streamSenders.get(name);
      if (senders && senders.delete(key) && senders.size === 0) this.streamSenders.delete(name);
      return true;
    }
    let senders = this.streamSenders.get(name);
    if (!senders) {
      senders = new Set();
      this.streamSenders.set(name, senders);
    }
    senders.add(key);
    const peers: string[] = [];
    let others = false;
    const direct = this.directSubs.get(name);
    for (const sub of this.subscribers.get(name) ?? []) {
      const subKey = this.subscriberKeyOf(sub);
      if (subKey === key) continue; // the sender never receives its own broadcast
      if (subKey !== undefined && direct?.has(subKey) && this.ensurePair(key, subKey)) {
        peers.push(subKey);
      } else {
        others = true;
      }
    }
    return { peers, others };
  }

  private callerKeyOf(caller: XpcCaller): string | undefined {
    if (caller.type === 'utility') {
      return this.utilityPeers.has(caller.portId) ? utilityKey(caller.portId) : undefined;
    }
    if (caller.type === 'renderer') {
      // Only the main frame's preload holds ports; a subframe's call keeps going through main.
      if (!isMainFrameCaller(caller, caller.webContents)) return undefined;
      return this.rendererPeers.get(caller.webContents.id);
    }
    return undefined;
  }

  private ownerKeyOf(entry: RegistryEntry): string | undefined {
    if (entry.type === 'port') {
      return this.utilityPeers.has(entry.id as string) ? utilityKey(entry.id as string) : undefined;
    }
    if (entry.type === 'renderer') return this.rendererPeers.get(entry.id as number);
    return undefined;
  }

  private subscriberKeyOf(sub: SubscriberEntry): string | undefined {
    if (sub.type === 'port') return this.utilityPeers.has(sub.id as string) ? utilityKey(sub.id as string) : undefined;
    if (sub.type === 'renderer') return this.rendererPeers.get(sub.id as number);
    return undefined;
  }

  private rendererKeyOfEvent(event: Electron.IpcMainEvent): string | null {
    if (!this.directEnabled || !isMainFrameEvent(event)) return null;
    return this.rendererPeers.get(event.sender.id) ?? null;
  }

  /** destroyed / render-process-gone end the current session. One listener each, once per webContents. */
  private watchContents(contents: Electron.WebContents): void {
    const id = contents.id;
    if (this.watchedContents.has(id)) return;
    this.watchedContents.add(id);
    const leave = (): void => {
      const key = this.rendererPeers.get(id);
      if (key === undefined) return;
      this.rendererPeers.delete(id);
      this.peerLeft(key);
    };
    if (typeof contents.once === 'function') {
      contents.once('destroyed', () => {
        this.watchedContents.delete(id);
        leave();
      });
    }
    if (typeof contents.on === 'function') {
      contents.on('render-process-gone', leave);
    }
  }

  private isReachable(key: string): boolean {
    if (key.startsWith('u:')) return this.port2Map.has(key.slice(2));
    const contents = this.liveContentsOf(key);
    return contents !== undefined;
  }

  /** The webContents of a renderer key, only while that key is its current session. */
  private liveContentsOf(key: string): Electron.WebContents | undefined {
    const id = rendererIdOf(key);
    if (id === undefined || this.rendererPeers.get(id) !== key) return undefined;
    const contents = webContents.fromId(id);
    if (!contents || contents.isDestroyed()) return undefined;
    return contents;
  }

  private postPortTo(to: string, peer: string, port: MessagePortMain): boolean {
    try {
      if (to.startsWith('u:')) {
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
      console.error('[xpcCenter] could not hand a direct port to', to, error);
      return false;
    }
  }

  private postToPeer(to: string, channel: string, message: Record<string, any>): void {
    try {
      if (to.startsWith('u:')) {
        this.port2Map.get(to.slice(2))?.postMessage({ type: channel, ...message });
        return;
      }
      this.liveContentsOf(to)?.send(channel, message);
    } catch (_e) {
      /* a peer that is going away */
    }
  }
}

const utilityKey = (portId: string): string => `u:${portId}`;

/** The caller as a utility process receives it with a forwarded call (1.4.2): ids only, no live objects. */
const wireCaller = (caller: XpcCaller): Record<string, unknown> => {
  if (caller.type === 'utility') return { type: 'utility', portId: caller.portId };
  if (caller.type === 'renderer') {
    let webContentsId: number | undefined;
    try {
      webContentsId = caller.webContents.id;
    } catch {
      webContentsId = undefined;
    }
    return { type: 'renderer', webContentsId, processId: caller.processId, frameId: caller.frameId };
  }
  return { type: 'main' };
};

const rendererIdOf = (key: string): number | undefined => {
  if (!key.startsWith('r:')) return undefined;
  const id = Number(key.slice(2, key.indexOf('#')));
  return Number.isInteger(id) ? id : undefined;
};

/** The event was sent by the main frame of its webContents. Anything unreadable is false. */
const isMainFrameEvent = (event: Electron.IpcMainEvent): boolean => {
  try {
    const mainFrame = event.sender.mainFrame;
    if (!mainFrame || !Number.isInteger(event.processId) || !Number.isInteger(event.frameId)) return false;
    return event.processId === mainFrame.processId && event.frameId === mainFrame.routingId;
  } catch {
    return false;
  }
};

export const xpcCenter = new XpcCenter();
