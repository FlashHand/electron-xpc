// A fake Electron world for unit tests: one main process, any number of preload pages and utility processes,
// all inside this Node process. No Electron app is launched.
//
// - ipc (ipcRenderer ↔ ipcMain, webContents.send / postMessage) is delivered asynchronously and FIFO through
//   setImmediate, with structuredClone, like Electron's serialisation.
// - every MessagePort (main ↔ utility, and the direct ports main creates) is a real node:worker_threads
//   MessageChannel. Utility processes see Electron's MessagePortMain shape (`on('message', e => e.data)`), preloads
//   see the DOM shape (`onmessage = e => e.data`), and ports are transferred for real.
// - each preload / utility is a fresh copy of the built module, so state is per process.
//
// XPC_DIST points the world at another build (the mutant runner, or the 1.3.1 baseline).
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
export const DIST = process.env.XPC_DIST ? path.resolve(process.env.XPC_DIST) : path.resolve(here, '../../dist');
/** The released 1.3.1 bundles (built from 553cd7d), for mixed-version tests. */
export const DIST_131 = path.resolve(here, '../fixtures/xpc-1.3.1');

const ENVELOPE = '__world_envelope__';

const settleOnce = () => new Promise((resolve) => setTimeout(resolve, 1));

/** Let every queued ipc message and port message be delivered. */
export const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) await settleOnce();
};

/** Reject when a promise does not settle in time, so a broken build fails instead of hanging. */
export const within = (promise, ms, label) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${label}`)), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });

/** Poll until `check()` is true. */
export const until = async (check, ms, label) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms}ms waiting for: ${label}`);
    await settleOnce();
  }
};

const loadFresh = (file, electron, { isMainFrame, sandboxed = false } = {}) => {
  const resolved = require.resolve(file);
  delete require.cache[resolved];
  const originalLoad = Module._load;
  const hadFlag = Object.prototype.hasOwnProperty.call(process, 'isMainFrame');
  const previousFlag = process.isMainFrame;
  const hadTop = Object.prototype.hasOwnProperty.call(globalThis, 'top');
  const previousTop = globalThis.top;
  if (sandboxed) {
    // A sandboxed preload's process has no isMainFrame; only the window tells the frames apart.
    delete process.isMainFrame;
    globalThis.top = isMainFrame === false ? { another: 'window' } : globalThis;
  } else if (isMainFrame === false) {
    process.isMainFrame = false;
  }
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electron;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(resolved);
  } finally {
    Module._load = originalLoad;
    if (hadFlag) process.isMainFrame = previousFlag;
    else delete process.isMainFrame;
    if (hadTop) globalThis.top = previousTop;
    else delete globalThis.top;
    delete require.cache[resolved];
  }
};

export const createWorld = ({ direct, dropHello = false, log = null, mainDist = DIST } = {}) => {
  const rawPorts = new Set();
  const record = (entry) => {
    if (log) log.push(entry);
  };

  /**
   * Electron's MessagePortMain over a real node port. The raw port is attached only when this side listens, and, as in
   * Electron, nothing is delivered until start() — a missing start() leaves messages queued.
   */
  class MainPort extends EventEmitter {
    constructor(raw, label) {
      super();
      this.raw = raw;
      this.label = label;
      this.attached = false;
      this.started = false;
      this.queued = [];
      rawPorts.add(raw);
    }
    on(event, listener) {
      if (event === 'message' && !this.attached) {
        this.attached = true;
        this.raw.on('message', (value) => {
          let message;
          if (value && value[ENVELOPE] === 1) {
            message = { data: value.data, ports: value.ports.map((port) => new MainPort(port, null)) };
          } else {
            message = { data: value, ports: [] };
          }
          if (this.started) this.emit('message', message);
          else this.queued.push(message);
        });
      }
      return super.on(event, listener);
    }
    postMessage(data, transfer = []) {
      const raws = transfer.map((port) => port.raw ?? port);
      if (this.label) record({ via: this.label, data: structuredClone(data), ports: raws.length });
      // Plain data unless ports are transferred, so a DOM port on the other end sees exactly `data`.
      if (raws.length === 0) this.raw.postMessage(data);
      else this.raw.postMessage({ [ENVELOPE]: 1, data, ports: raws }, raws);
    }
    start() {
      if (this.started) return;
      this.started = true;
      for (const message of this.queued.splice(0)) this.emit('message', message);
    }
    close() {
      this.raw.close();
    }
  }

  // ── main ──
  const ipcListeners = new Map();
  const ipcHandlers = new Map();
  const contentsById = new Map();
  const children = [];
  let lastChannel = null;
  const mainElectron = {
    ipcMain: {
      on: (channel, listener) => {
        if (!ipcListeners.has(channel)) ipcListeners.set(channel, []);
        ipcListeners.get(channel).push(listener);
      },
      handle: (channel, handler) => ipcHandlers.set(channel, handler),
    },
    webContents: { fromId: (id) => contentsById.get(id) },
    MessageChannelMain: class {
      constructor() {
        const { port1, port2 } = new MessageChannel();
        this.port1 = new MainPort(port1, null);
        this.port2 = new MainPort(port2, null);
        lastChannel = this;
      }
    },
    utilityProcess: {
      fork: (modulePath, args) => {
        const child = new EventEmitter();
        child.modulePath = modulePath;
        child.args = args;
        child.initPort = null;
        child.postMessage = (message, ports) => {
          if (message?.type === 'xpc:init') child.initPort = ports[0];
        };
        child.kill = () => true;
        children.push(child);
        return child;
      },
    },
  };
  const main = loadFresh(path.join(mainDist, 'main/index.js'), mainElectron);
  if (direct === undefined) main.xpcCenter.init();
  else main.xpcCenter.init({ direct });

  const listenerCountOnMain = (channel) => (ipcListeners.get(channel) ?? []).length;

  // ── preload pages ──
  let nextContentsId = 1;
  let nextProcessId = 100;
  const pages = [];

  /** One BrowserWindow: a webContents whose main-frame preload can be reloaded. */
  const createPage = ({ isMainFrame = true, hello = !dropHello, dist = DIST, sandboxed = false } = {}) => {
    const id = nextContentsId++;
    const contents = new EventEmitter();
    contents.id = id;
    contents.mainFrame = { processId: nextProcessId++, routingId: 1 };
    contents.destroyed = false;
    contents.isDestroyed = () => contents.destroyed;
    contents.isCrashed = () => false;
    contents.held = null; // channel → queued deliveries, while held
    contentsById.set(id, contents);

    const page = { id, contents, instance: null, renderer: null, ipc: null, isMainFrame, hello, reloads: 0 };

    const deliver = (channel, event, message) => {
      const run = () => page.renderer?.emit(channel, event, message);
      if (contents.held?.has(channel)) contents.held.get(channel).push(run);
      else setImmediate(run);
    };
    contents.send = (channel, message) => {
      if (contents.destroyed) return;
      record({ via: `main→r${id}`, channel, data: structuredClone(message) });
      const copy = structuredClone(message);
      deliver(channel, { ports: [] }, copy);
    };
    contents.postMessage = (channel, message, transfer = []) => {
      if (contents.destroyed) return;
      if (page.failPorts) throw new Error('postMessage failed (test)');
      record({ via: `main→r${id}`, channel, data: structuredClone(message), ports: transfer.length });
      const copy = structuredClone(message);
      // A DOM MessagePort in the page: the raw node port (supports onmessage).
      deliver(channel, { ports: transfer.map((port) => port.raw) }, copy);
    };

    const boot = () => {
      const renderer = new EventEmitter();
      renderer.setMaxListeners(0);
      page.renderer = renderer;
      const frameId = page.isMainFrame ? 1 : 2;
      const event = () => ({
        sender: contents,
        senderFrame: { processId: contents.mainFrame.processId, routingId: frameId, url: 'file:///index.html', origin: 'file://' },
        processId: contents.mainFrame.processId,
        frameId,
      });
      const ipcRenderer = {
        on: (channel, listener) => {
          renderer.on(channel, listener);
          return ipcRenderer;
        },
        removeAllListeners: (channel) => {
          renderer.removeAllListeners(channel);
          return ipcRenderer;
        },
        listenerCount: (channel) => renderer.listenerCount(channel),
        send: (channel, payload) => {
          if (channel === '__xpc_hello__' && !page.hello) return; // an older preload never says hello
          record({ via: `r${id}→main`, channel, data: structuredClone(payload) });
          const copy = structuredClone(payload);
          const ev = event();
          setImmediate(() => {
            if (page.renderer !== renderer) return; // sent by a page that has since reloaded
            for (const listener of ipcListeners.get(channel) ?? []) listener(ev, copy);
          });
        },
        invoke: (channel, payload) => {
          record({ via: `r${id}→main`, channel, data: structuredClone(payload) });
          const copy = structuredClone(payload);
          const ev = event();
          return new Promise((resolve, reject) => {
            setImmediate(async () => {
              const handler = ipcHandlers.get(channel);
              if (!handler) return reject(new Error(`No handler registered for '${channel}'`));
              try {
                const ret = await handler(ev, copy);
                setImmediate(() => resolve(structuredClone(ret)));
              } catch (error) {
                reject(error);
              }
            });
          });
        },
      };
      page.ipc = ipcRenderer;
      page.instance = loadFresh(
        path.join(dist, 'preload/index.js'),
        { ipcRenderer, contextBridge: { exposeInMainWorld: () => undefined } },
        { isMainFrame: page.isMainFrame, sandboxed }
      );
    };

    /** Reload: the old page's JS world ends (its listeners with it), the preload loads again. */
    page.reload = () => {
      page.renderer?.removeAllListeners();
      page.reloads++;
      boot();
      return page;
    };
    /** The window closes. */
    page.destroy = () => {
      page.renderer?.removeAllListeners();
      page.renderer = null;
      contents.destroyed = true;
      contents.emit('destroyed');
    };
    /** The renderer process crashes: its JS world ends, the webContents stays. */
    page.crash = () => {
      page.renderer?.removeAllListeners();
      page.renderer = null;
      contents.emit('render-process-gone', {}, { reason: 'crashed' });
    };
    /** Hold deliveries on a channel to this page until release(). */
    page.hold = (channel) => {
      if (!contents.held) contents.held = new Map();
      contents.held.set(channel, []);
    };
    page.release = (channel) => {
      const queued = contents.held?.get(channel) ?? [];
      contents.held.delete(channel);
      for (const run of queued) setImmediate(run);
    };
    /** Raw ipc from this page's main frame or a subframe, for crafted messages. */
    page.rawSend = (channel, payload, frameId = 1) => {
      const ev = {
        sender: contents,
        senderFrame: { processId: contents.mainFrame.processId, routingId: frameId },
        processId: contents.mainFrame.processId,
        frameId,
      };
      for (const listener of ipcListeners.get(channel) ?? []) listener(ev, structuredClone(payload));
    };
    Object.defineProperty(page, 'xpc', { get: () => page.instance.xpcRenderer });

    boot();
    pages.push(page);
    return page;
  };

  // ── utility processes ──
  let nextUtility = 1;
  const utilities = [];
  const createUtility = ({ name = `U${nextUtility}`, dist = DIST } = {}) => {
    nextUtility++;
    const handle = main.createUtilityProcess({ modulePath: `/fake/${name}.js` });
    const mainPort = lastChannel.port2; // main's end of the link (MessagePortMain)
    mainPort.label = `main→${name}`;
    const child = children.at(-1);
    const linkPort = child.initPort; // port1, the utility's end of its link to main
    linkPort.label = `${name}→main`;
    const instance = loadFresh(path.join(dist, 'utilityProcess/index.js'), {});
    instance.xpcUtilityProcess.init(linkPort);
    const utility = { name, handle, child, linkPort, mainPort, instance, alive: true };
    Object.defineProperty(utility, 'xpc', { get: () => instance.xpcUtilityProcess });
    /** The process exits (crash or normal exit): its link closes, main hears 'exit'. */
    utility.exit = () => {
      if (!utility.alive) return;
      utility.alive = false;
      linkPort.removeAllListeners('message');
      linkPort.close();
      child.emit('exit', 0);
    };
    /**
     * The process dies without closing anything: what it posted is still queued for main, and main hears 'exit' before
     * those messages are delivered (1.4.1, docs/issues/utility-exit-leaves-port-open.md).
     */
    utility.crash = (code = 1) => {
      if (!utility.alive) return;
      utility.alive = false;
      child.emit('exit', code);
    };
    utilities.push(utility);
    return utility;
  };

  const close = () => {
    for (const raw of rawPorts) {
      try {
        raw.close();
      } catch (_e) {
        /* closed */
      }
    }
    rawPorts.clear();
  };

  return { main, createPage, createUtility, settle, close, listenerCountOnMain, pages, utilities };
};
