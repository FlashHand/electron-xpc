// Design #2 (overmind/areas/agent-runtime/xpc/direct-port.html): the three Hello World scenarios, written the way the
// design writes them — class handlers with super({ direct: true }), emitters, openBroadcast. The SQLite connection of
// scenario 1 is an in-memory table with the same synchronous read → change → write. Stubbed Electron, real
// node:worker_threads ports; no Electron app is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, settle, within, until } from './support/world.mjs';

console.log = () => undefined;
const T = 10000;

const open = (t) => {
  const world = createWorld();
  t.after(() => world.close());
  return world;
};

/** Scenario 1's Data host: one JS thread, synchronous "transactions", a change stream. */
const startDataHost = async (world) => {
  const host = world.createUtility({ name: 'DataHost' });
  const { XpcUtilityProcessHandler, xpcUtilityProcess } = host.instance;
  const db = { rev: new Map(), messages: [] };
  // read → change → write in one synchronous step, like db.transaction(): no other port's call can interleave
  const append = (sessionId, text, expectedRev) => {
    const rev = db.rev.get(sessionId) ?? 0;
    if (expectedRev !== undefined && expectedRev !== rev) return { conflict: true };
    db.rev.set(sessionId, rev + 1);
    db.messages.push({ sessionId, text });
    return { rev: rev + 1 };
  };
  const changed = await within(xpcUtilityProcess.openBroadcast('chatStore/changed'), T, 'open changed');
  class ChatStore extends XpcUtilityProcessHandler {
    constructor() {
      super({ direct: true });
    }
    async append(p) {
      const ret = append(p.sessionId, p.text, p.expectedRev);
      if (!ret.conflict) changed.send({ sessionId: p.sessionId, rev: ret.rev });
      return ret;
    }
    async list(p) {
      return db.messages.filter((m) => m.sessionId === p.sessionId).slice(0, Math.min(p.limit, 200));
    }
  }
  new ChatStore();
  await settle();
  return { host, db };
};

/** Each caller writes with its own layer's emitter, as the design does. */
const storeOf = (caller) =>
  caller.instance.createXpcUtilityProcessEmitter
    ? caller.instance.createXpcUtilityProcessEmitter('ChatStore')
    : caller.instance.createXpcPreloadEmitter('ChatStore');

test('scenario 1: 4 callers (2 pages, 2 utilities) append 1000 each to one Data host — no write lost', async (t) => {
  const world = open(t);
  const { host, db } = await startDataHost(world);
  const callers = [world.createPage(), world.createPage(), world.createUtility({ name: 'AgentA' }), world.createUtility({ name: 'AgentB' })];
  const seenRev = [0, 0];
  callers[0].xpc.subscribe('chatStore/changed', ({ params }) => (seenRev[0] = Math.max(seenRev[0], params.rev)), { direct: true });
  callers[1].xpc.subscribe('chatStore/changed', ({ params }) => (seenRev[1] = Math.max(seenRev[1], params.rev)), { direct: true });
  await settle();
  const stores = callers.map(storeOf);
  // First call of each caller: through main, which pairs it with the Data host.
  for (const [i, store] of stores.entries()) await within(store.append({ sessionId: 's1', text: `warm-${i}` }), T, 'warm up');
  await until(() => callers.every((c) => c.xpc.getStats().routes === 1), T, 'routes');
  await until(() => host.xpc.getStats().ports === 4, T, 'the Data host holds 4 ports (2 for the change stream subscribers too)');
  const relayed = world.main.xpcCenter.getStats().relayed;
  const results = await within(
    Promise.all(stores.map((store, c) => Promise.all(Array.from({ length: 1000 }, (_, n) => store.append({ sessionId: 's1', text: `c${c}-${n}` }))))),
    T,
    '4 × 1000 appends'
  );
  assert.equal(world.main.xpcCenter.getStats().relayed, relayed, 'all 4000 appends went direct');
  assert.equal(db.rev.get('s1'), 4004, 'rev grew by exactly the number of appends');
  assert.equal(db.messages.length, 4004);
  for (let c = 0; c < 4; c++) {
    const mine = db.messages.filter((m) => m.text.startsWith(`c${c}-`)).map((m) => Number(m.text.split('-')[1]));
    assert.deepEqual(mine, Array.from({ length: 1000 }, (_, n) => n), `caller ${c}: every write landed, in send order`);
    assert.ok(results[c].every((r) => typeof r.rev === 'number'));
  }
  await until(() => seenRev[0] === 4004 && seenRev[1] === 4004, T, 'change stream reached both pages');
  assert.equal(host.linkPort.listenerCount('message'), 1);
});

test('scenario 1: same expectedRev from 4 callers at once — one succeeds, 3 conflict', async (t) => {
  const world = open(t);
  const { db } = await startDataHost(world);
  const callers = [world.createPage(), world.createPage(), world.createUtility(), world.createUtility()];
  const stores = callers.map(storeOf);
  for (const store of stores) await within(store.append({ sessionId: 's2', text: 'warm' }), T, 'warm');
  await settle();
  const rev = db.rev.get('s2');
  const results = await within(Promise.all(stores.map((s, i) => s.append({ sessionId: 's2', text: `try-${i}`, expectedRev: rev }))), T, 'race');
  assert.equal(results.filter((r) => r.conflict).length, 3);
  assert.equal(results.filter((r) => r.rev === rev + 1).length, 1);
  assert.equal(db.rev.get('s2'), rev + 1);
});

test('scenario 1: one caller leaves mid-run — the other 3 finish, Data host ports 4 → 3', async (t) => {
  const world = open(t);
  const { host, db } = await startDataHost(world);
  const callers = [world.createPage(), world.createPage(), world.createUtility(), world.createUtility({ name: 'Leaving' })];
  const stores = callers.map(storeOf);
  for (const store of stores) await within(store.append({ sessionId: 's3', text: 'warm' }), T, 'warm');
  await until(() => host.xpc.getStats().ports === 4, T, '4 ports');
  const runs = stores.map((store, c) => Promise.all(Array.from({ length: 1000 }, (_, n) => store.append({ sessionId: 's3', text: `c${c}-${n}` }))));
  // Its calls are already posted on its port. A real exited process takes its own pending calls with it; the test
  // world keeps its JS alive, so they are simply never awaited here.
  callers[3].exit();
  const others = await within(Promise.all(runs.slice(0, 3)), T, 'others finish');
  await settle();
  assert.equal(host.xpc.getStats().ports, 3, 'only the leaver\'s port was dropped');
  assert.equal(host.xpc.getStats().pending, 0);
  for (let c = 0; c < 3; c++) {
    assert.ok(others[c].every((r) => typeof r.rev === 'number'));
    assert.equal(db.messages.filter((m) => m.text.startsWith(`c${c}-`)).length, 1000);
  }
  // A later call from a remaining caller still goes direct.
  const relayed = world.main.xpcCenter.getStats().relayed;
  await within(stores[0].append({ sessionId: 's3', text: 'after' }), T, 'after');
  assert.equal(world.main.xpcCenter.getStats().relayed, relayed);
});

test('scenario 2: page → Agent host hello, and the Agent host streams Hel, lo to direct and plain pages in order', async (t) => {
  const world = open(t);
  const agent = world.createUtility({ name: 'AgentHost' });
  agent.xpc.handle('agentHost/hello', async ({ params }) => ({ text: `hello ${params.name}`, pid: 41235 }), { direct: true });
  const control = world.createPage();
  const oldPage = world.createPage();
  const [direct, plain] = [[], []];
  control.xpc.subscribe('agentHost/stream', ({ params }) => direct.push(params.text), { direct: true });
  oldPage.xpc.subscribe('agentHost/stream', ({ params }) => plain.push(params.text));
  await settle();
  assert.deepEqual(await within(control.xpc.send('agentHost/hello', { name: 'Ral' }), T, 'hello'), { text: 'hello Ral', pid: 41235 });
  await settle();
  assert.deepEqual(await within(control.xpc.send('agentHost/hello', { name: 'Ral' }), T, 'hello direct'), { text: 'hello Ral', pid: 41235 });
  assert.equal(world.main.xpcCenter.getStats().relayed, 1);
  const stream = await within(agent.xpc.openBroadcast('agentHost/stream'), T, 'open');
  stream.send({ text: 'Hel' });
  stream.send({ text: 'lo' });
  stream.close();
  await until(() => direct.length === 2 && plain.length === 2, T, 'stream');
  await settle();
  assert.deepEqual(direct, ['Hel', 'lo']);
  assert.deepEqual(plain, ['Hel', 'lo'], 'an old subscriber gets the same messages once, through main');
});

test('scenario 3: Agent host → Index host through the class handler and emitter; Index host exits → null', async (t) => {
  const world = open(t);
  const indexHost = world.createUtility({ name: 'IndexHost' });
  const agent = world.createUtility({ name: 'AgentHost' });
  const stuck = { release: null };
  class IndexHost extends indexHost.instance.XpcUtilityProcessHandler {
    constructor() {
      super({ direct: true });
    }
    async search(params) {
      if (params.query === 'hang') return new Promise((resolve) => (stuck.release = resolve));
      return [`${params.query}.md`];
    }
    async _private() {
      return 'never registered';
    }
  }
  new IndexHost();
  await settle();
  const index = agent.instance.createXpcUtilityProcessEmitter('IndexHost');
  assert.deepEqual(await within(index.search({ query: 'TODO' }), T, 'first'), ['TODO.md']);
  await settle();
  assert.deepEqual(await within(index.search({ query: 'FIXME' }), T, 'direct'), ['FIXME.md']);
  assert.equal(world.main.xpcCenter.getStats().relayed, 1);
  assert.equal(await within(index._private(), T, 'private'), null, 'underscore methods are not registered');
  const pending = index.search({ query: 'hang' });
  await settle();
  indexHost.exit();
  assert.equal(await within(pending, T, 'exit'), null);
  assert.equal(agent.xpc.getStats().pending, 0);
  assert.equal(agent.xpc.getStats().ports, 0);
});
