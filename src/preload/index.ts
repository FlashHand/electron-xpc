export { xpcRenderer, xpcHandlers } from './xpcPreload.helper';
export { XpcPreloadHandler } from './xpcPreload.handler';
export { createXpcPreloadEmitter } from './xpcPreload.emitter';
export { xpcIgnore } from '../shared/xpc.decorator';
export type { XpcRendererApi } from './xpcPreload.helper';
export type { XpcPayload, XpcHandleOptions, XpcBroadcastStream, XpcDirectStats } from '../shared/xpc.type';
export type { XpcEmitterOf } from '../shared/xpcHandler.type';
