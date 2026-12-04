// One run of every 1.3.1 path, with no handler or subscription declared direct. Returns the wire log grouped by
// link ("r1→main", "main→r2", "U1→main", "main→U1"), ids replaced by their order of first appearance per link.
// Used by test/wireCompat.test.mjs and by recordWire.mjs, which wrote test/fixtures/wire-1.3.1.json from the
// released 1.3.1 bundles.
import { createWorld, settle, within, DIST } from './world.mjs';

const ID_KEYS = new Set(['id']);

const normalise = (entries) => {
  const byLink = {};
  const idMaps = {};
  for (const entry of entries) {
    const link = entry.via;
    const ids = (idMaps[link] ??= new Map());
    const walk = (value) => {
      if (Array.isArray(value)) return value.map(walk);
      if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value)) {
          const v = value[key];
          if (ID_KEYS.has(key) && typeof v === 'string') {
            if (!ids.has(v)) ids.set(v, `#${ids.size + 1}`);
            out[key] = ids.get(v);
          } else {
            out[key] = walk(v);
          }
        }
        return out;
      }
      return value;
    };
    (byLink[link] ??= []).push({ ...(entry.channel ? { channel: entry.channel } : {}), data: walk(entry.data), ...(entry.ports ? { ports: entry.ports } : {}) });
  }
  return byLink;
};

/** The message type of a log entry: its ipc channel, or `type` on a port. */
export const kindOf = (entry) => entry.channel ?? entry.data?.type;

export const runWireScenario = async ({ mainDist = DIST, pageDist = DIST, utilityDist = DIST, direct } = {}) => {
  const log = [];
  const world = createWorld({ log, mainDist, direct });
  const quiet = console.log;
  console.log = () => undefined; // xpcCenter logs registrations and overwrites
  try {
    const p1 = world.createPage({ dist: pageDist });
    const p2 = world.createPage({ dist: pageDist });
    const u1 = world.createUtility({ name: 'U1', dist: utilityDist });
    const u2 = world.createUtility({ name: 'U2', dist: utilityDist });
    const { xpcMain } = world.main;
    const step = async (promise, label) => {
      const ret = await within(promise, 3000, label);
      await settle();
      return ret;
    };

    xpcMain.handle('m/echo', async (payload) => ({ from: 'main', got: payload.params }));
    p1.xpc.handle('p1/echo', async (payload) => ({ from: 'p1', got: payload.params }));
    u1.xpc.handle('u1/echo', async (payload) => ({ from: 'u1', got: payload.params }));
    u2.xpc.handle('u2/throw', async () => {
      throw new Error('boom');
    });
    class Notes extends p1.instance.XpcPreloadHandler {
      async add(params) {
        return { added: params.text };
      }
    }
    new Notes();
    const got = [];
    p2.xpc.subscribe('bus', (payload) => got.push(['p2', payload.params]));
    u2.xpc.subscribe('bus', (payload) => got.push(['u2', payload.params]));
    xpcMain.subscribe('bus', (payload) => got.push(['main', payload.params]));
    await settle();

    const rets = [];
    rets.push(await step(p2.xpc.send('p1/echo', { n: 1 }), 'p2→p1'));
    rets.push(await step(p2.xpc.send('p1/echo', { n: 2 }), 'p2→p1 again'));
    rets.push(await step(p2.xpc.send('u1/echo', { n: 3 }), 'p2→u1'));
    rets.push(await step(p2.xpc.send('u1/echo', { n: 4 }), 'p2→u1 again'));
    rets.push(await step(u2.xpc.send('p1/echo', { n: 5 }), 'u2→p1'));
    rets.push(await step(u2.xpc.send('u1/echo', { n: 6 }), 'u2→u1'));
    rets.push(await step(u2.xpc.send('u1/echo', { n: 7 }), 'u2→u1 again'));
    rets.push(await step(u1.xpc.send('m/echo', { n: 8 }), 'u1→main'));
    rets.push(await step(p1.xpc.send('nobody/here', { n: 9 }), 'unknown'));
    rets.push(await step(p1.xpc.send('u2/throw', { n: 10 }), 'throw'));
    rets.push(await step(xpcMain.send('u1/echo', { n: 11 }), 'main→u1'));
    rets.push(await step(xpcMain.send('p1/echo', { n: 12 }), 'main→p1'));
    rets.push(await step(p2.xpc.send('Notes/add', { text: 'hi' }), 'class handler'));
    p1.xpc.broadcast('bus', { from: 'p1' });
    await settle();
    u1.xpc.broadcast('bus', { from: 'u1' });
    await settle();
    xpcMain.broadcast('bus', { from: 'main' });
    await settle();
    u2.xpc.handle('p1/echo', async (payload) => ({ from: 'u2', got: payload.params })); // overwrite
    await settle();
    rets.push(await step(p2.xpc.send('p1/echo', { n: 13 }), 'after overwrite'));
    u1.exit();
    await settle();
    rets.push(await step(p2.xpc.send('u1/echo', { n: 14 }), 'after exit'));
    return { wire: normalise(log), rets, got, raw: log };
  } finally {
    console.log = quiet;
    world.close();
  }
};
