import { buildXpcChannel, XpcEmitterOf } from '../shared/xpcHandler.type';
import { xpcUtilityProcess } from './xpcUtilityProcess.helper';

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
export const createXpcUtilityProcessEmitter = <T>(className: string): XpcEmitterOf<T> => {
  return new Proxy({} as XpcEmitterOf<T>, {
    get(_target, prop: string) {
      const channel = buildXpcChannel(className, prop);
      return (params?: any) => xpcUtilityProcess.send(channel, params);
    },
  }) as XpcEmitterOf<T>;
};
