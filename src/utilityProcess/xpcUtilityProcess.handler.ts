import { XpcPayload, XpcUtilityHandleOptions } from '../shared/xpc.type';
import { buildXpcChannel, getHandlerMethodNames } from '../shared/xpcHandler.type';
import { xpcUtilityProcess } from './xpcUtilityProcess.helper';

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
export class XpcUtilityProcessHandler {
  constructor(options?: XpcUtilityHandleOptions) {
    const className = this.constructor.name;
    const methodNames = getHandlerMethodNames(Object.getPrototypeOf(this));
    for (const methodName of methodNames) {
      const channel = buildXpcChannel(className, methodName);
      const method = (this as any)[methodName].bind(this);
      xpcUtilityProcess.handle(channel, async (payload: XpcPayload) => {
        try {
          return await method(payload.params);
        } catch (error) {
          console.error('[XpcUtilityProcessHandler] error in', channel, error);
          return null;
        }
      }, options);
    }
  }
}
