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
 * Options for handle() / subscribe() (1.4.0).
 * `direct: true` lets other processes reach this handler or subscription over a direct port after the first
 * call, instead of through the main process. Omitted or false = the 1.3.1 path.
 */
type XpcHandleOptions = {
    direct?: boolean;
};
/**
 * Options for a utility process's handle() and XpcUtilityProcessHandler (1.4.2).
 * `mainOnly: true`: only the main process may call the handler; a call from a renderer or another utility resolves null
 * and the handler does not run. Implies no direct port. Needs main ≥ 1.4.2 to be enforced there.
 */
type XpcUtilityHandleOptions = XpcHandleOptions & {
    mainOnly?: boolean;
};
/**
 * Who called the utility-process handler that is running now (1.4.2), from xpcUtilityProcess getXpcCaller().
 * `via`: through main (main tells the utility who asked) or over a direct port (the peer the port belongs to).
 */
type XpcUtilityCaller = {
    type: 'main';
    via: 'main';
} | {
    type: 'renderer';
    via: 'main' | 'direct';
    webContentsId?: number;
    processId?: number;
    frameId?: number;
} | {
    type: 'utility';
    via: 'main' | 'direct';
    portId?: string;
};
/** A stream opened with openBroadcast(): send() delivers to every subscriber of the name once. */
type XpcBroadcastStream = {
    send: (params?: any) => void;
    close: () => void;
};
/** Direct-port tables of one preload or utility process. */
type XpcDirectStats = {
    /** direct ports held, one per peer process */
    ports: number;
    /** names this process calls directly */
    routes: number;
    /** direct calls waiting for their result */
    pending: number;
    /** calls waiting for their result through main */
    viaMainPending: number;
    /** open broadcast streams */
    streams: number;
};

type XpcHandler = (payload: XpcPayload) => Promise<any>;
/**
 * Who called the utility-process handler this code runs inside (1.4.2), or `undefined` outside a handler call, or when main is
 * older than 1.4.2 (it does not say). Read it at handler entry; like main's getXpcCaller(), it is only the most recent hop.
 */
declare const getXpcCaller: () => XpcUtilityCaller | undefined;
interface XpcUtilityProcessApi {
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
declare class XpcUtilityProcess implements XpcUtilityProcessApi {
    private port;
    private handlers;
    /** names registered `mainOnly` (1.4.2) */
    private mainOnly;
    private pendingTasks;
    private pendingHandlers;
    private subscriberCallbacks;
    private pendingSubscribers;
    private resolveReady;
    /** Resolves when the port from main has arrived; openBroadcast() waits for it. */
    private ready;
    private direct;
    /**
     * Initialize with a MessagePort from the main process.
     * Must be called before using handle() or send().
     */
    init(port: any): void;
    /**
     * Register a handler for incoming messages with the given handleName.
     * When main process sends a message to this handleName, the handler executes
     * and the result is sent back via __xpc_finish__.
     * `{ direct: true }` (1.4.0): later calls from other processes arrive over a direct port.
     */
    handle(handleName: string, handler: XpcHandler, options?: XpcUtilityHandleOptions): void;
    private registerHandler;
    /**
     * Remove a registered handler.
     */
    removeHandle(handleName: string): void;
    /**
     * Subscribe to a handleName. When another process broadcasts to this handleName,
     * the callback will be invoked with the full XpcPayload.
     * `{ direct: true }` (1.4.0): an openBroadcast stream reaches this subscription over a direct port.
     */
    subscribe(handleName: string, callback: (payload: XpcPayload) => void, options?: XpcHandleOptions): void;
    private registerSubscriber;
    /**
     * Broadcast to all subscribers of a handleName, excluding this utility process (self).
     * Fire-and-forget: does not wait for subscriber responses.
     */
    broadcast(handleName: string, params?: any): void;
    private broadcastViaMain;
    /**
     * Open a broadcast stream (1.4.0). Waits for the port from main, then for the ports to the direct subscribers,
     * so the stream's messages to each subscriber keep their order. Subscribers without `direct` still receive
     * through main.
     */
    openBroadcast(handleName: string): Promise<XpcBroadcastStream>;
    /** Direct-port tables of this process. */
    getStats(): XpcDirectStats;
    /**
     * Send a message to main process (or another registered handler) via MessagePort, or over a direct port once
     * main has routed this name to a direct owner (1.4.0).
     * Returns the ret value from the target handler, or null.
     */
    send(handleName: string, params?: any): Promise<any>;
    /**
     * The 1.3.1 send path: post __xpc_exec__ to main and block on a semaphore until __xpc_finish__.
     */
    private sendViaMain;
    private setupListeners;
}
declare const xpcUtilityProcess: XpcUtilityProcess;

/**
 * Base class for utility-process xpc handlers.
 * Subclass this and define async methods — they will be auto-registered
 * as xpc handlers with channel `ClassName/methodName`.
 *
 * Methods are ignored if:
 * 1. Name starts with `_` or `$` (private method convention)
 * 2. Marked with @xpcIgnore decorator
 *
 * `super({ direct: true })` (1.4.0): other processes reach these methods over direct ports after the first call.
 * `super({ mainOnly: true })` (1.4.2): only the main process may call these methods; read the caller with getXpcCaller().
 *
 * Example:
 * ```ts
 * // In a utility process — register handler:
 * class IndexHost extends XpcUtilityProcessHandler {
 *   constructor() { super({ direct: true }); }
 *   async search(params: { query: string }): Promise<any> { ... } // registered
 * }
 * new IndexHost();
 *
 * // In another utility process — call via emitter:
 * import type { IndexHost } from './index-host';
 * const index = createXpcUtilityProcessEmitter<IndexHost>('IndexHost');
 * const hits = await index.search({ query: 'TODO' });
 * ```
 */
declare class XpcUtilityProcessHandler {
    constructor(options?: XpcUtilityHandleOptions);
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
 * Create a type-safe emitter proxy for an xpc handler, called from a utility process.
 * The emitter mirrors the handler's method signatures, but each call
 * sends a message via xpcUtilityProcess.send() to `ClassName/methodName`.
 *
 * CRITICAL: Always use `import type` to avoid importing actual handler implementation
 * and its dependencies into the utility process.
 *
 * Example:
 * ```ts
 * import type { ChatStore } from '../dataHost/chatStore.handler'; // ← type-only import!
 * const store = createXpcUtilityProcessEmitter<ChatStore>('ChatStore');
 * await store.append({ sessionId: 's1', text: 'done', expectedRev: 8 });
 * // sends to 'ChatStore/append'
 * ```
 */
declare const createXpcUtilityProcessEmitter: <T>(className: string) => XpcEmitterOf<T>;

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

export { type XpcBroadcastStream, type XpcDirectStats, type XpcEmitterOf, type XpcHandleOptions, type XpcPayload, type XpcUtilityCaller, type XpcUtilityHandleOptions, type XpcUtilityProcessApi, XpcUtilityProcessHandler, createXpcUtilityProcessEmitter, getXpcCaller, xpcIgnore, xpcUtilityProcess };
