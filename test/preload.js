// A real consumer writes: require('electron-xpc/preload')
//
// Importing the preload entry is the whole job: it builds the xpcRenderer API
// and auto-exposes it on window via contextBridge. Renderer-side handlers and
// subscriptions are registered from renderer.js through that bridge, so the
// renderer layer itself is what the T2/T6/T9 cases exercise.
require('../dist/preload/index.js');

// T21 (1.4.2) only: a page that can reach ipc directly, the way a compromised preload could. It sends a raw
// __xpc_finish__ to try to settle a task it does not own. Never in a real app.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('harnessIpc', {
  finish: payload => ipcRenderer.send('__xpc_finish__', payload),
});
