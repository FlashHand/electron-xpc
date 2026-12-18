export type XpcPayload = {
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
export type XpcHandleOptions = {
  direct?: boolean;
};

/**
 * Options for a utility process's handle() and XpcUtilityProcessHandler (1.4.2).
 * `mainOnly: true`: only the main process may call the handler; a call from a renderer or another utility resolves null
 * and the handler does not run. Implies no direct port. Needs main ≥ 1.4.2 to be enforced there.
 */
export type XpcUtilityHandleOptions = XpcHandleOptions & {
  mainOnly?: boolean;
};

/**
 * Who called the utility-process handler that is running now (1.4.2), from xpcUtilityProcess getXpcCaller().
 * `via`: through main (main tells the utility who asked) or over a direct port (the peer the port belongs to).
 */
export type XpcUtilityCaller =
  | { type: 'main'; via: 'main' }
  | { type: 'renderer'; via: 'main' | 'direct'; webContentsId?: number; processId?: number; frameId?: number }
  | { type: 'utility'; via: 'main' | 'direct'; portId?: string };

/** A stream opened with openBroadcast(): send() delivers to every subscriber of the name once. */
export type XpcBroadcastStream = {
  send: (params?: any) => void;
  close: () => void;
};

/** Direct-port tables of one preload or utility process. */
export type XpcDirectStats = {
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

export type XpcRendererApi = {
  handle: (handleName: string, handler: (payload: XpcPayload) => Promise<any>, options?: XpcHandleOptions) => void;
  removeHandle: (handleName: string) => void;
  send: (handleName: string, params?: any) => Promise<any>;
  subscribe: (handleName: string, callback: (payload: XpcPayload) => void, options?: XpcHandleOptions) => void;
  broadcast: (handleName: string, params?: any) => void;
  openBroadcast: (handleName: string) => Promise<XpcBroadcastStream>;
  getStats: () => XpcDirectStats;
};
