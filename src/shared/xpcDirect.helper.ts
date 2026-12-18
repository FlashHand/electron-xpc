import type { XpcBroadcastStream, XpcDirectStats, XpcPayload } from './xpc.type';

/**
 * Direct ports (1.4.0, docs/features/direct-port.md): the half that lives in a preload or a utility process.
 * The layer supplies its transport through XpcDirectHost; everything here is transport-independent and imports
 * nothing from Electron, so it can be bundled into the preload entry.
 *
 * Messages on a direct port (told apart by which of `id` / `handleName` are present):
 *   exec       { id, handleName, params }
 *   finish     { id, ret } | { id, miss: true }
 *   broadcast  { handleName, params }
 */

/** Main answers these itself over the existing exec path. */
const XPC_OPEN_BROADCAST = '__xpc_open_broadcast__';
const XPC_CLOSE_BROADCAST = '__xpc_close_broadcast__';
/** How long openBroadcast waits for ports main has already sent. A missing port only means "through main". */
const PORT_WAIT_MS = 1000;

type XpcHandler = (payload: XpcPayload) => Promise<any>;

export interface XpcDirectHost {
  /** The 1.3.1 send path through main. */
  sendViaMain: (handleName: string, params?: any) => Promise<any>;
  /** The 1.3.1 broadcast path; `skip` only when non-empty. */
  broadcastViaMain: (handleName: string, params: any, skip?: string[]) => void;
  getHandler: (handleName: string) => XpcHandler | undefined;
  getSubscriber: (handleName: string) => ((payload: XpcPayload) => void) | undefined;
  /** Attach the port's one listener. */
  bindPort: (port: any, onData: (data: any) => void) => void;
  /** Detach it again. */
  unbindPort: (port: any) => void;
  generateId: () => string;
  /** Runs a handler for a direct call from `peer` (1.4.2: the utility sets its caller context here). Default: call it. */
  runHandler?: (handler: XpcHandler, payload: XpcPayload, peer: string) => Promise<any>;
  /** log prefix */
  tag: string;
}

type PendingCall = {
  peer: string;
  handleName: string;
  params: any;
  resolve: (value: any) => void;
};

type StreamState = {
  handleName: string;
  /** subscribers this stream posts to directly */
  peers: Set<string>;
  /** someone must still be reached through main */
  others: boolean;
  refs: number;
  refreshing: Promise<void> | null;
  dirty: boolean;
};

export class XpcDirectClient {
  /** peer key → its direct port */
  private ports = new Map<string, any>();
  /** handleName → peer key of its direct owner */
  private routes = new Map<string, string>();
  /** names this process serves over direct ports */
  private serving = new Set<string>();
  /** names whose latest local registration asked for direct; main's confirm re-enables serving only for these */
  private declared = new Set<string>();
  /** call id → direct call waiting for its result */
  private pending = new Map<string, PendingCall>();
  /** peer key → ids of the direct calls waiting on it */
  private pendingByPeer = new Map<string, Set<string>>();
  /** handleName → calls to it still waiting through main; while > 0 the name does not switch to direct */
  private viaMain = new Map<string, number>();
  private streams = new Map<string, StreamState>();
  /** openBroadcast waiting for ports; called on every port arrival and peer departure */
  private portWaiters = new Set<(gonePeer?: string) => void>();

  constructor(private readonly host: XpcDirectHost) {}

  /** handle() / removeHandle() of this process: whether `handleName` is served directly. */
  serve(handleName: string, direct: boolean): void {
    // This process now owns the name (or dropped it); a route it held to another owner is stale either way.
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
  send(handleName: string, params?: any): Promise<any> {
    const peer = this.routes.get(handleName);
    if (peer !== undefined && !this.viaMain.has(handleName)) {
      const port = this.ports.get(peer);
      if (port) return this.sendDirect(peer, port, handleName, params);
    }
    return this.sendCounted(handleName, params);
  }

  getStats(): XpcDirectStats {
    let viaMainPending = 0;
    for (const count of this.viaMain.values()) viaMainPending += count;
    return {
      ports: this.ports.size,
      routes: this.routes.size,
      pending: this.pending.size,
      viaMainPending,
      streams: this.streams.size,
    };
  }

  // ───────────────────────────── control messages from main ─────────────────────────────

  /** `__xpc_port__ { peer }` with one port. */
  onPort(peer: unknown, port: any): void {
    if (typeof peer !== 'string' || port == null) return;
    if (this.ports.has(peer)) {
      // Main makes one pair per pair of peer keys; a second port for the same key replaces the first.
      this.dropPeer(peer);
    }
    this.ports.set(peer, port);
    this.host.bindPort(port, (data: any) => this.onPortData(peer, port, data));
    for (const waiter of [...this.portWaiters]) waiter();
  }

  /**
   * `__xpc_route__`: a route, a withdrawal (also: stop serving), main confirming this process as the direct owner
   * (`serve: true`), or an open stream's audience changed. A confirm follows any stop main sent earlier on the same
   * FIFO link, so a stop that raced a re-registration cannot leave the name unserved.
   */
  onRoute(message: any): void {
    const handleName = message?.handleName;
    if (typeof handleName !== 'string') return;
    if (message.serve === true) {
      if (this.declared.has(handleName)) this.serving.add(handleName);
      return;
    }
    if (message.broadcast === true) {
      const stream = this.streams.get(handleName);
      if (stream) void this.refresh(stream);
      return;
    }
    if (typeof message.peer === 'string') {
      this.routes.set(handleName, message.peer);
      return;
    }
    this.routes.delete(handleName);
    this.serving.delete(handleName);
  }

  /** `__xpc_peer_gone__ { peer }`: close its port, drop routes to it, settle its calls with null. */
  onPeerGone(peer: unknown): void {
    if (typeof peer !== 'string') return;
    this.dropPeer(peer);
    for (const waiter of [...this.portWaiters]) waiter(peer);
  }

  // ───────────────────────────── broadcast streams ─────────────────────────────

  /** openBroadcast(): resolves once the ports to the current direct subscribers have arrived. */
  async openBroadcast(handleName: string): Promise<XpcBroadcastStream> {
    let stream = this.streams.get(handleName);
    if (!stream) {
      stream = { handleName, peers: new Set(), others: true, refs: 0, refreshing: null, dirty: false };
      this.streams.set(handleName, stream);
    }
    stream.refs++;
    const state = stream;
    await this.refresh(state);
    let closed = false;
    return {
      send: (params?: any): void => {
        if (closed) {
          console.warn(`[${this.host.tag}] send() on a closed broadcast stream "${handleName}" was dropped`);
          return;
        }
        this.streamSend(state, params);
      },
      close: (): void => {
        if (closed) return;
        closed = true;
        state.refs--;
        if (state.refs > 0 || this.streams.get(handleName) !== state) return;
        this.streams.delete(handleName);
        this.host.sendViaMain(XPC_CLOSE_BROADCAST, { handleName }).catch(() => undefined);
      },
    };
  }

  private streamSend(stream: StreamState, params: any): void {
    const sent: string[] = [];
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
        // Not cloneable: main's path fails the same way broadcast() always has.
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
  private refresh(stream: StreamState): Promise<void> {
    if (stream.refreshing) {
      stream.dirty = true;
      return stream.refreshing;
    }
    const run = async (): Promise<void> => {
      do {
        stream.dirty = false;
        let answer: any = null;
        try {
          answer = await this.host.sendViaMain(XPC_OPEN_BROADCAST, { handleName: stream.handleName });
        } catch (_e) {
          answer = null;
        }
        if (!answer || !Array.isArray(answer.peers)) {
          // An older main, or direct ports off: everything goes through main.
          stream.others = true;
          continue;
        }
        const peers = answer.peers.filter((peer: unknown): peer is string => typeof peer === 'string');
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

  private waitForPorts(peers: string[]): Promise<void> {
    const missing = new Set(peers.filter(peer => !this.ports.has(peer)));
    if (missing.size === 0) return Promise.resolve();
    return new Promise(resolve => {
      const finish = (): void => {
        clearTimeout(timer);
        this.portWaiters.delete(check);
        resolve();
      };
      const check = (gonePeer?: string): void => {
        if (gonePeer !== undefined) missing.delete(gonePeer);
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

  private async sendCounted(handleName: string, params?: any): Promise<any> {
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

  private sendDirect(peer: string, port: any, handleName: string, params: any): Promise<any> {
    const id = this.host.generateId();
    return new Promise(resolve => {
      this.pending.set(id, { peer, handleName, params, resolve });
      let ids = this.pendingByPeer.get(peer);
      if (!ids) {
        ids = new Set();
        this.pendingByPeer.set(peer, ids);
      }
      ids.add(id);
      try {
        port.postMessage({ id, handleName, params });
      } catch (_e) {
        // Not cloneable, or the port is unusable: the 1.3.1 path decides, exactly as it always has.
        this.forget(id);
        resolve(this.sendCounted(handleName, params));
      }
    });
  }

  private forget(id: string): PendingCall | undefined {
    const call = this.pending.get(id);
    if (!call) return undefined;
    this.pending.delete(id);
    const ids = this.pendingByPeer.get(call.peer);
    if (ids && ids.delete(id) && ids.size === 0) this.pendingByPeer.delete(call.peer);
    return call;
  }

  private onPortData(peer: string, port: any, data: any): void {
    if (this.ports.get(peer) !== port || data == null || typeof data !== 'object') return;
    const hasId = typeof data.id === 'string';
    const hasName = typeof data.handleName === 'string';
    if (hasId && hasName) {
      void this.serveCall(peer, port, data);
    } else if (hasId) {
      this.onFinish(peer, data);
    } else if (hasName) {
      this.onBroadcast(data);
    }
  }

  private async serveCall(peer: string, port: any, data: { id: string; handleName: string; params?: any }): Promise<void> {
    const handler = this.serving.has(data.handleName) ? this.host.getHandler(data.handleName) : undefined;
    if (!handler) {
      // Not ours (any more): run nothing; the caller re-sends through main.
      post(port, { id: data.id, miss: true });
      return;
    }
    let ret: any = null;
    try {
      const payload: XpcPayload = { id: data.id, handleName: data.handleName, params: data.params };
      ret = await (this.host.runHandler ? this.host.runHandler(handler, payload, peer) : handler(payload));
    } catch (error) {
      console.error(`[${this.host.tag}] error in direct handler`, data.handleName, error);
      ret = null;
    }
    if (!post(port, { id: data.id, ret: ret ?? null })) {
      // The result cannot be cloned: answer null rather than leave the caller waiting.
      post(port, { id: data.id, ret: null });
    }
  }

  private onFinish(peer: string, data: { id: string; ret?: any; miss?: boolean }): void {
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

  private onBroadcast(data: { handleName: string; params?: any }): void {
    const callback = this.host.getSubscriber(data.handleName);
    if (!callback) return;
    try {
      callback({ id: this.host.generateId(), handleName: data.handleName, params: data.params });
    } catch (_e) {
      /* ignore, as through main */
    }
  }

  private dropPeer(peer: string): void {
    const port = this.ports.get(peer);
    if (port) {
      this.ports.delete(peer);
      try {
        this.host.unbindPort(port);
      } catch (_e) {
        /* already gone */
      }
      try {
        port.close();
      } catch (_e) {
        /* already closed */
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
}

const post = (port: any, message: any): boolean => {
  try {
    port.postMessage(message);
    return true;
  } catch (_e) {
    return false;
  }
};

/** A new session id per preload load / utility start: a reload is a different peer. */
export const createXpcSession = (): string =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
