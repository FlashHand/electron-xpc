import { WebContents, WebFrameMain, MessagePortMain } from 'electron';

type XpcPayload = {
    /** Unique task ID, guaranteed unique within process lifetime */
    id: string;
    /** Event handle name */
    handleName: string;
    /** Parameters, nullable */
    params?: any;
    /** Return data from target process, nullable, defaults to null */
    ret?: any;
};

/**
 * Who called the main-process handler that is running now. This is only the most recent hop: a renderer
 * that calls main handler A, which calls handler B through xpcMain.send(), makes B see `main`.
 * - `renderer`: from the invoke event. `processId`, `frameId`, `origin` and `url` are copied when the call
 *   arrives and identify the calling document. `frame` is Electron's live WebFrameMain: it follows the frame
 *   to whatever document it shows later (and is null if the frame was already gone), so use it to talk to the
 *   frame, not to identify the caller.
 * - `main`: `xpcMain.send()` from the main process
 * - `utility`: a utility process's `send()`. `portId` is an opaque id, stable for that process's lifetime
 */
type XpcCaller = {
    type: 'renderer';
    webContents: WebContents;
    frame: WebFrameMain | null;
    processId: number;
    frameId: number;
    origin: string;
    url: string;
} | {
    type: 'main';
} | {
    type: 'utility';
    portId: string;
};
/**
 * The caller of the main-process handler this code runs inside, or `undefined` outside a handler call.
 * Works synchronously and after awaits within the same call. Code the handler calls directly (a method call,
 * `xpcMain.getHandler(name)(payload)`, a main subscriber fired by `xpcMain.broadcast()`) sees the same caller,
 * and timers or loops started inside a handler keep seeing it after the handler returns — so read it at handler
 * entry and pass it on explicitly.
 */
declare const getXpcCaller: () => XpcCaller | undefined;
/**
 * True only when the call was sent by the frame that is now the main frame of `webContents`: the ids recorded
 * when the call arrived are compared with `webContents.mainFrame`, so a call from a document the frame has
 * since navigated away from (to another process) is refused. A same-site navigation can keep the frame, so it
 * does not tell those documents apart: pin `caller.url` (or `caller.origin`) when the page may navigate, and
 * note that a same-origin iframe or popup can send through the main frame's preload API. Never throws; anything
 * unreadable is `false`.
 */
declare const isMainFrameCaller: (caller: XpcCaller | undefined, webContents: WebContents | null | undefined) => boolean;

interface SubscriberEntry {
    type: 'main' | 'renderer' | 'port';
    id: number | string;
}
interface XpcCenterOptions {
    /** Direct ports between processes (1.4.0). Default true; false keeps every call on the 1.3.1 path. */
    direct?: boolean;
}
interface XpcCenterStats {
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
declare class XpcCenter {
    /** handleName → RegistryEntry */
    private registry;
    /** port_id → MessagePortMain */
    private port2Map;
    /** MessagePortMain → port_id, reverse of port2Map for O(1) sender identification */
    private portIdByPort;
    /** task.id → XpcTask (with semaphore block/unblock) */
    private pendingTasks;
    /** handleName → SubscriberEntry[] */
    private subscribers;
    /** main-process subscriber callbacks: handleName → callback */
    private mainSubscriberCallbacks;
    /** handleName → portId of the utility that registered it `mainOnly` (1.4.2): only main may call it. */
    private mainOnlyNames;
    /**
     * handleName → utilities whose registration was refused because another live utility owns the name (1.4.2), oldest first.
     * When the owner leaves, the newest live one takes the name: "fork the replacement, then end the old one" keeps working.
     */
    private waitingClaims;
    private directEnabled;
    private relayed;
    private relayedBroadcasts;
    /** webContentsId → peer key of its main-frame preload's current session */
    private rendererPeers;
    /** webContents ids whose destroyed / render-process-gone events are watched (once per webContents) */
    private watchedContents;
    /** portIds of utility processes that said hello */
    private utilityPeers;
    /** `a|b` (sorted peer keys) → [a, b]; one direct port per pair */
    private pairs;
    /** handleName → owner peer key, for names whose current owner registered them direct */
    private directNames;
    /** handleName → peer keys holding a route to its owner */
    private routeHolders;
    /** handleName → peer keys subscribed direct */
    private directSubs;
    /** handleName → peer keys with an open broadcast stream */
    private streamSenders;
    init(options?: XpcCenterOptions): void;
    /** Counters and table sizes, for checking that direct traffic no longer passes through main. */
    getStats(): XpcCenterStats;
    /**
     * Register a main-process handleName in the registry with webContentsId = 0.
     */
    registerMainHandler(handleName: string): void;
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
    registerPort(port2: MessagePortMain): string;
    /**
     * Point a handleName at an already-registered utility process.
     * Records ownership only — it never mints an identity.
     *
     * @param handleName - The handler name
     * @param portId - The port_id returned by registerPort()
     * @param direct - the registration asked for direct ports (1.4.0)
     */
    registerPortHandler(handleName: string, portId: string, direct?: boolean, mainOnly?: boolean): boolean;
    /** A utility process said hello: it supports direct ports. Called by createUtilityProcess() only. */
    helloPort(portId: string): void;
    /** A utility process subscribed; `direct` marks it reachable over a direct port. */
    subscribePort(handleName: string, portId: string, direct?: boolean): void;
    /**
     * Drop every record belonging to one utility process, and settle the tasks
     * that are waiting on it. Called when the child exits (crash included) or is
     * killed; without it, a send() to a dead utility process would post into a
     * closed port and park forever.
     *
     * Scoped strictly to this portId — other utility processes keep their routes.
     * Idempotent, because kill() and the subsequent 'exit' event both call it.
     */
    unregisterPort(portId: string): void;
    /**
     * Handle finish message from utility process.
     * Called by xpcMain when utility process sends XPC_FINISH.
     */
    /**
     * Settle a task with a utility's answer. Pass the utility's `portId` (createUtilityProcess does): then only the utility the task
     * was forwarded to can settle it. Without it, any pending task is settled as in 1.4.1 — do not call it that way for messages a
     * utility sent.
     */
    handleUtilityFinish(payload: XpcPayload, portId?: string): void;
    /**
     * Execute a handleName: if main-process handler, call directly;
     * otherwise forward to target renderer or utility process, block until __xpc_finish__.
     * Used by xpcMain.send(); a main-process handler it reaches sees the caller `main`.
     */
    exec(handleName: string, params?: any): Promise<any>;
    /**
     * exec() on behalf of `caller`, which a main-process handler sees through getXpcCaller().
     * Internal: used by ipcMain.handle(XPC_EXEC) and a utility process's send(). `caller` is required so a new
     * entry point cannot silently default to `main`.
     */
    execAs(caller: XpcCaller, handleName: string, params?: any): Promise<any>;
    /**
     * Find the portId for a given MessagePortMain instance.
     * Returns undefined if the port was never registered via registerPort().
     */
    findPortId(port: MessagePortMain): string | undefined;
    /**
     * Add a subscriber for a handleName. Prevents duplicate entries.
     */
    addSubscriber(handleName: string, entry: SubscriberEntry): void;
    /**
     * Register a main-process subscriber callback.
     */
    registerMainSubscriber(handleName: string, callback: (payload: XpcPayload) => void): void;
    /**
     * Broadcast to all subscribers of a handleName, excluding the sender.
     * Fire-and-forget: does not wait for subscriber responses.
     * `skip` (1.4.0): peer keys an openBroadcast stream already delivered to over direct ports.
     */
    broadcast(handleName: string, params: any, sender: SubscriberEntry, skip?: string[]): void;
    private setupListeners;
    /**
     * Record a registration of `handleName` by `ownerKey` (null: main, a process without hello, or a subframe).
     * Any new registration withdraws the routes to the old owner, unless the same owner re-registers direct; an old
     * direct owner that lost the name is told to stop serving it, so a direct call still on its way gets a miss.
     */
    private claim;
    /** While forwarding a call to a direct owner, give the caller a port to it and a route for the name. */
    private offerRoute;
    /** One port per pair of processes. Both sides get their end before anything else is sent to them. */
    private ensurePair;
    /** A peer left: drop its pairs, routes, names, subscriptions and streams, and tell each partner. */
    private peerLeft;
    /** Record a subscription; tell open streams of this name that their audience changed. */
    private noteSubscriber;
    /** `__xpc_open_broadcast__` / `__xpc_close_broadcast__` from a stream sender. */
    private streamControl;
    private callerKeyOf;
    private ownerKeyOf;
    private subscriberKeyOf;
    private rendererKeyOfEvent;
    /** destroyed / render-process-gone end the current session. One listener each, once per webContents. */
    private watchContents;
    private isReachable;
    /** The webContents of a renderer key, only while that key is its current session. */
    private liveContentsOf;
    private postPortTo;
    private postToPeer;
}
declare const xpcCenter: XpcCenter;

type XpcHandler = (payload: XpcPayload) => Promise<any>;
/**
 * XpcMain: runs in the main process.
 * - handle(): register a handler callable by renderers or other main-process code.
 * - send(): invoke a registered handleName (main-process or renderer), delegating to xpcCenter.
 */
declare class XpcMain {
    private handlers;
    /**
     * Register a handler in the main process.
     * When another renderer calls send() with this handleName, xpcCenter will
     * invoke this handler directly (webContentsId = 0) without forwarding to a renderer.
     */
    handle(handleName: string, handler: XpcHandler): void;
    /**
     * Get the registered handler for a given handleName.
     */
    getHandler(handleName: string): XpcHandler | undefined;
    /**
     * Send a message to a registered handler by handleName.
     * Delegates to xpcCenter.exec() which handles both main-process and renderer targets.
     */
    send(handleName: string, params?: any): Promise<any>;
    /**
     * Subscribe to a handleName in the main process.
     * The callback will be invoked when another process broadcasts to this handleName.
     */
    subscribe(handleName: string, callback: (payload: XpcPayload) => void): void;
    /**
     * Broadcast to all subscribers of a handleName, excluding the main process (self).
     * Fire-and-forget: does not wait for subscriber responses.
     */
    broadcast(handleName: string, params?: any): void;
}
declare const xpcMain: XpcMain;
/**
 * Everything Electron's `utilityProcess.fork()` accepts, plus the module to run.
 *
 * Extends `Electron.ForkOptions` rather than restating its fields: a hand-written
 * subset silently drops whatever it forgot, and had already lost `cwd`, `session`
 * and `partition`. Inheriting keeps this in step with Electron with no code change.
 *
 * `stdio` defaults to `'pipe'` — see createUtilityProcess() — but is overridable.
 */
interface UtilityProcessOptions extends Electron.ForkOptions {
    modulePath: string;
    args?: string[];
}
interface XpcUtilityProcess {
    child: Electron.UtilityProcess;
    kill: () => boolean;
}
/**
 * Create a utility process with XPC communication support.
 * Sets up MessagePort for bidirectional communication between main and utility process.
 * The utility process uses xpcUtilityProcess.handle() to register handlers.
 * Other processes (renderer/main) can call these handlers via xpcRenderer.send() or xpcMain.send().
 *
 * @param options - Configuration for the utility process
 * @returns XpcUtilityProcess object with child process and kill method
 *
 * @example
 * ```ts
 * // In main process
 * const worker = createUtilityProcess({
 *   modulePath: path.join(__dirname, 'worker.js')
 * });
 *
 * // Listen to stdout/stderr
 * worker.child.stdout?.on('data', (data) => console.log(data.toString()));
 *
 * // In utility process (worker.js)
 * import { xpcUtilityProcess } from 'electron-xpc/utilityProcess';
 * xpcUtilityProcess.handle('processData', async (payload) => {
 *   return { result: 'processed' };
 * });
 *
 * // In renderer process
 * const result = await xpcRenderer.send('processData', { input: 'test' });
 * ```
 */
declare function createUtilityProcess(options: UtilityProcessOptions): XpcUtilityProcess;

declare class XpcTask implements XpcPayload {
    id: string;
    handleName: string;
    params?: any;
    ret?: any;
    /**
     * portId of the utility process this task was forwarded to.
     * Undefined for main-process and renderer targets. Set so that a utility
     * process exiting can settle the tasks that will never be answered.
     */
    targetPortId?: string;
    /**
     * webContents id of the renderer this task was forwarded to (1.4.2). A finish is accepted only from that renderer, so
     * another page cannot settle the task with a forged result (docs/issues/renderer-isolation.md #3).
     */
    targetWebContentsId?: number;
    private semaphore;
    constructor(payload: XpcPayload);
    /** Block until unblock() is called */
    block(): Promise<void>;
    /** Release the semaphore, unblocking the waiting block() call */
    unblock(): void;
    /** Convert to a plain XpcPayload (serializable for IPC) */
    toPayload(): XpcPayload;
}

/**
 * Base class for main-process xpc handlers.
 * Subclass this and define async methods — they will be auto-registered
 * as xpc handlers with channel `xpc:ClassName/methodName`.
 *
 * Methods are ignored if:
 * 1. Name starts with `_` or `$` (private method convention)
 * 2. Marked with @xpcIgnore decorator
 *
 * Example:
 * ```ts
 * // In main process — register handler:
 * class UserTable extends XpcMainHandler {
 *   async getUserList(params?: any): Promise<any> { ... } // registered
 *
 *   async _helperMethod(): Promise<void> { ... } // NOT registered
 *
 *   @xpcIgnore
 *   async internalMethod(): Promise<void> { ... } // NOT registered
 * }
 * const userTable = new UserTable();
 *
 * // In renderer process — call via emitter:
 * import type { UserTable } from '@main/userTable.handler';
 * const emitter = createXpcRendererEmitter<UserTable>('UserTable');
 * const list = await emitter.getUserList({ page: 1 });
 * ```
 */
declare class XpcMainHandler {
    constructor();
}

/**
 * Helper: checks if a function type has at most 1 parameter.
 * Returns the function type itself if valid, `never` otherwise.
 * Uses Parameters<> length check to avoid contravariance issues
 * where (p: any) => any extends () => any in TypeScript.
 */
type AssertSingleParam<F> = F extends (...args: any[]) => any ? Parameters<F>['length'] extends 0 | 1 ? F : never : never;
/**
 * Filters out keys that start with `_` or `$` (private method convention).
 */
type ExcludePrivateKeys<K> = K extends `_${string}` | `$${string}` ? never : K;
/**
 * Utility type: extracts the method signatures from a handler class,
 * turning each method into an emitter-compatible signature.
 * Methods with 2+ parameters are mapped to `never`, causing a compile error on use.
 * Methods with `_` or `$` prefix are excluded from the emitter type.
 * Methods marked with @xpcIgnore are excluded at runtime; use `_`/`$` prefix
 * to also exclude them from the type-level emitter.
 */
type XpcEmitterOf<T> = {
    [K in keyof T as T[K] extends (...args: any[]) => any ? ExcludePrivateKeys<K> : never]: AssertSingleParam<T[K]> extends never ? never : T[K] extends (params: infer P) => any ? Parameters<T[K]>['length'] extends 0 ? () => Promise<any> : (params: P) => Promise<any> : () => Promise<any>;
};

/**
 * Create a type-safe emitter proxy for a main-process xpc handler.
 * The emitter mirrors the handler's method signatures, but each call
 * sends a message via xpcMain.send() to `xpc:ClassName/methodName`.
 *
 * CRITICAL: Always use `import type` to avoid importing actual handler implementation
 * and its dependencies (e.g., sqlite, node-only modules) into the main process.
 *
 * Example:
 * ```ts
 * // In preload process:
 * class MessageTable extends XpcPreloadHandler {
 *   async getMessageList(params?: any): Promise<any> { ... }
 * }
 *
 * // In main process:
 * import type { MessageTable } from '@preload/messageTable.handler'; // ← type-only import!
 * const messageEmitter = createXpcMainEmitter<MessageTable>('MessageTable');
 * const messages = await messageEmitter.getMessageList({ chatId: '123' });
 * // sends to 'xpc:MessageTable/getMessageList'
 * ```
 */
declare const createXpcMainEmitter: <T>(className: string) => XpcEmitterOf<T>;

/**
 * Decorator to mark a method as ignored for xpc handler auto-registration.
 *
 * Usage:
 * ```ts
 * class UserService extends XpcMainHandler {
 *   async getUserList(): Promise<any> { ... } // will be registered
 *
 *   @xpcIgnore
 *   async helperMethod(): Promise<void> { ... } // will NOT be registered
 * }
 * ```
 */
declare const xpcIgnore: (target: any, propertyKey: string) => void;

export { type SubscriberEntry, type UtilityProcessOptions, type XpcCaller, type XpcCenterOptions, type XpcCenterStats, type XpcEmitterOf, XpcMainHandler, type XpcPayload, XpcTask, type XpcUtilityProcess, createUtilityProcess, createXpcMainEmitter, getXpcCaller, isMainFrameCaller, xpcCenter, xpcIgnore, xpcMain };
