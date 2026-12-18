// Issue: docs/issues/renderer-isolation.md (1.4.2). #1 a page cannot take over a name main or a utility owns; #2 a utility handler
// sees its caller and can accept main only; #3 a task is settled only by the process it was forwarded to. Stubbed Electron, real
// node:worker_threads ports; no Electron app is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, settle, within } from './support/world.mjs';

console.log = () => undefined; // xpcCenter / xpcMain log registrations and overwrites
const T = 3000;

const open = (t, options) => {
  const world = createWorld(options);
  t.after(() => world.close());
  return world;
};
const captureErrors = (t) => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => {
    console.error = original;
  });
  return errors;
};
const gate = () => {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

// ── #1 owners ──

test('#1 a page cannot take over a name main owns: calls still reach main, the page handler never runs, the refusal is logged', async (t) => {
  const world = open(t);
  const errors = captureErrors(t);
  const attacker = world.createPage();
  const caller = world.createPage();
  world.main.xpcMain.handle('m/secret', async () => 'main');
  let hijacked = 0;
  attacker.xpc.handle('m/secret', async () => {
    hijacked++;
    return 'page';
  });
  await settle();
  assert.equal(await within(caller.xpc.send('m/secret'), T, 'page → name'), 'main');
  assert.equal(await within(world.main.xpcMain.send('m/secret'), T, 'main → name'), 'main');
  assert.equal(hijacked, 0);
  assert.ok(errors.some((line) => line.includes('refused') && line.includes('m/secret')), 'refusal logged');
});

test('#1 a page or another live utility cannot take over a utility\'s name; after that utility exits a new one can', async (t) => {
  const world = open(t);
  captureErrors(t);
  const owner = world.createUtility({ name: 'Owner' });
  const rival = world.createUtility({ name: 'Rival' });
  const page = world.createPage();
  owner.xpc.handle('u/x', async () => 'owner');
  await settle();
  page.xpc.handle('u/x', async () => 'page');
  rival.xpc.handle('u/x', async () => 'rival');
  await settle();
  assert.equal(await within(world.main.xpcMain.send('u/x'), T, 'main → u/x'), 'owner');
  assert.equal(await within(page.xpc.send('u/x'), T, 'page → u/x'), 'owner');
  rival.exit(); // a waiting claim leaves with its utility
  owner.exit();
  await settle();
  assert.equal(await within(world.main.xpcMain.send('u/x'), T, 'owner gone, nobody waiting'), null);
  const restarted = world.createUtility({ name: 'Restarted' });
  restarted.xpc.handle('u/x', async () => 'restarted');
  await settle();
  assert.equal(await within(world.main.xpcMain.send('u/x'), T, 'after restart'), 'restarted');
});

test('#1 fork the replacement, then end the old one: the refused utility takes the name when the owner leaves (newest live claim wins)', async (t) => {
  const world = open(t);
  const errors = captureErrors(t);
  const old = world.createUtility({ name: 'Old' });
  old.xpc.handle('u/svc', async () => 'old', { direct: true });
  await settle();
  const older = world.createUtility({ name: 'Older' });
  const newer = world.createUtility({ name: 'Newer' });
  const dead = world.createUtility({ name: 'Dead' });
  older.xpc.handle('u/svc', async () => 'older');
  newer.xpc.handle('u/svc', async () => 'newer', { direct: true });
  dead.xpc.handle('u/svc', async () => 'dead');
  await settle();
  assert.equal(await within(world.main.xpcMain.send('u/svc'), T, 'owner still answers'), 'old');
  assert.ok(errors.some((line) => line.includes('refused for now') && line.includes('u/svc')), 'the wait is logged');
  dead.exit(); // the newest claim leaves before the owner does
  await settle();
  old.exit();
  await settle();
  assert.equal(await within(world.main.xpcMain.send('u/svc'), T, 'handed over'), 'newer');
  const page = world.createPage();
  assert.equal(await within(page.xpc.send('u/svc'), T, 'page, through main'), 'newer');
  await settle();
  assert.equal(await within(page.xpc.send('u/svc'), T, 'page, direct'), 'newer');
  assert.equal(page.xpc.getStats().routes, 1, 'the handed-over claim kept its direct option');
  newer.exit();
  await settle();
  assert.equal(await within(world.main.xpcMain.send('u/svc'), T, 'next in line'), 'older');
});

test('#1 a waiting claim does not outlive main taking the name', async (t) => {
  const world = open(t);
  captureErrors(t);
  const owner = world.createUtility();
  const waiter = world.createUtility();
  owner.xpc.handle('u/m', async () => 'owner');
  await settle();
  waiter.xpc.handle('u/m', async () => 'waiter');
  await settle();
  world.main.xpcMain.handle('u/m', async () => 'main');
  owner.exit();
  await settle();
  assert.equal(await within(world.main.xpcMain.send('u/m'), T, 'main keeps it'), 'main');
});

test('#1 unchanged: the same page or utility registering again, pages overwriting pages, a utility or main taking a page\'s name', async (t) => {
  const world = open(t);
  const errors = captureErrors(t);
  const a = world.createPage();
  const b = world.createPage();
  const utility = world.createUtility();
  a.xpc.handle('p/x', async () => 'a1');
  await settle();
  a.reload();
  a.xpc.handle('p/x', async () => 'a2'); // the same webContents after a reload
  await settle();
  assert.equal(await within(world.main.xpcMain.send('p/x'), T, 'same page again'), 'a2');
  b.xpc.handle('p/x', async () => 'b'); // another page: last registration wins, as before
  await settle();
  assert.equal(await within(world.main.xpcMain.send('p/x'), T, 'page over page'), 'b');
  utility.xpc.handle('p/x', async () => 'utility'); // a utility may take a page's name
  await settle();
  assert.equal(await within(world.main.xpcMain.send('p/x'), T, 'utility over page'), 'utility');
  utility.xpc.handle('p/x', async () => 'utility2'); // the same utility again
  await settle();
  assert.equal(await within(world.main.xpcMain.send('p/x'), T, 'same utility again'), 'utility2');
  world.main.xpcMain.handle('p/x', async () => 'main'); // main may take any name
  assert.equal(await within(a.xpc.send('p/x'), T, 'main over utility'), 'main');
  assert.deepEqual(errors.filter((line) => line.includes('refused')), []);
});

test('#1 a refused registration leaves direct routes alone', async (t) => {
  const world = open(t);
  captureErrors(t);
  const owner = world.createUtility();
  const caller = world.createPage();
  const attacker = world.createPage();
  owner.xpc.handle('u/d', async () => 'owner', { direct: true });
  await settle();
  await within(caller.xpc.send('u/d'), T, 'first');
  await settle();
  attacker.xpc.handle('u/d', async () => 'attacker', { direct: true });
  await settle();
  const relayed = world.main.xpcCenter.getStats().relayed;
  assert.equal(caller.xpc.getStats().routes, 1, 'the route was not withdrawn');
  for (let i = 0; i < 3; i++) assert.equal(await within(caller.xpc.send('u/d'), T, 'direct'), 'owner');
  assert.equal(world.main.xpcCenter.getStats().relayed, relayed, 'still direct to the owner');
  assert.equal(world.main.xpcCenter.getStats().directNames, 1);
});

// ── #2 utility caller ──

test('#2 a utility handler sees who called: main, a page (through main or direct), another utility; nothing outside a call', async (t) => {
  const world = open(t);
  const utility = world.createUtility({ name: 'Host' });
  const other = world.createUtility({ name: 'Other' });
  const page = world.createPage();
  const { getXpcCaller } = utility.instance;
  const seen = [];
  utility.xpc.handle('u/who', async ({ params }) => {
    const before = getXpcCaller();
    await new Promise((resolve) => setTimeout(resolve, params?.delay ?? 0));
    seen.push({ tag: params?.tag, before, after: getXpcCaller() });
    return getXpcCaller()?.type ?? null;
  }, { direct: true });
  await settle();
  assert.equal(getXpcCaller(), undefined);
  assert.equal(await within(world.main.xpcMain.send('u/who', { tag: 'main' }), T, 'main'), 'main');
  assert.equal(await within(page.xpc.send('u/who', { tag: 'page' }), T, 'page via main'), 'renderer');
  await settle();
  assert.equal(await within(page.xpc.send('u/who', { tag: 'page-direct' }), T, 'page direct'), 'renderer');
  assert.equal(await within(other.xpc.send('u/who', { tag: 'utility' }), T, 'utility'), 'utility');
  const by = (tag) => seen.find((entry) => entry.tag === tag);
  assert.deepEqual(by('main').after, { type: 'main', via: 'main' });
  assert.equal(by('page').after.webContentsId, page.id);
  assert.equal(by('page').after.via, 'main');
  assert.equal(Number.isInteger(by('page').after.processId), true);
  assert.deepEqual(by('page-direct').after, { type: 'renderer', via: 'direct', webContentsId: page.id });
  const otherPortId = world.main.xpcCenter.findPortId(other.mainPort);
  assert.deepEqual(by('utility').after, { type: 'utility', via: 'main', portId: otherPortId });
  for (const entry of seen) assert.deepEqual(entry.before, entry.after, `${entry.tag}: same caller before and after an await`);
});

test('#2 interleaved calls from main and a page never see each other\'s caller', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  const page = world.createPage();
  const { getXpcCaller } = utility.instance;
  utility.xpc.handle('u/slowWho', async ({ params }) => {
    await new Promise((resolve) => setTimeout(resolve, params.delay));
    return getXpcCaller()?.type;
  });
  await settle();
  for (const [first, second] of [[30, 5], [5, 30]]) {
    const [fromMain, fromPage] = await within(Promise.all([world.main.xpcMain.send('u/slowWho', { delay: first }), page.xpc.send('u/slowWho', { delay: second })]), T, 'interleaved');
    assert.deepEqual([fromMain, fromPage], ['main', 'renderer']);
  }
});

test('#2 mainOnly: main gets the answer; a page or another utility gets null and the handler does not run (also when declared direct)', async (t) => {
  const log = [];
  const world = open(t, { log });
  const utility = world.createUtility({ name: 'Admin' });
  const other = world.createUtility();
  const page = world.createPage();
  const runs = { admin: 0 };
  utility.xpc.handle('u/admin', async () => {
    runs.admin++;
    return 'done';
  }, { mainOnly: true, direct: true });
  await settle();
  assert.equal(await within(page.xpc.send('u/admin'), T, 'page'), null);
  await settle();
  assert.equal(await within(page.xpc.send('u/admin'), T, 'page again'), null);
  assert.equal(await within(other.xpc.send('u/admin'), T, 'utility'), null);
  assert.equal(runs.admin, 0);
  // Each layer on its own: main does not even forward the refused calls; the utility never asks for a direct port.
  const forwards = log.filter((entry) => entry.via === 'main→Admin' && entry.data?.type === 'exec' && entry.data.handleName === 'u/admin');
  assert.equal(forwards.length, 0, 'main forwarded a refused call');
  const register = log.find((entry) => entry.via === 'Admin→main' && entry.data?.type === '__xpc_register__' && entry.data.handleName === 'u/admin');
  assert.deepEqual(register?.data, { type: '__xpc_register__', handleName: 'u/admin', mainOnly: true });
  assert.equal(page.xpc.getStats().routes, 0, 'never offered a direct route');
  assert.equal(world.main.xpcCenter.getStats().ports, 0);
  assert.equal(await within(world.main.xpcMain.send('u/admin'), T, 'main'), 'done');
  assert.equal(runs.admin, 1);
  assert.equal(log.filter((entry) => entry.via === 'main→Admin' && entry.data?.type === 'exec' && entry.data.handleName === 'u/admin').length, 1);
});

test('#2 mainOnly on a class: super({ mainOnly: true }); plain handlers of the same process stay open to everyone', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  const page = world.createPage();
  const ran = [];
  class AdminHost extends utility.instance.XpcUtilityProcessHandler {
    constructor() {
      super({ mainOnly: true });
    }
    async flushAll() {
      ran.push('flushAll');
      return 'flushed';
    }
  }
  new AdminHost();
  utility.xpc.handle('u/open', async () => 'open');
  await settle();
  assert.equal(await within(page.xpc.send('AdminHost/flushAll'), T, 'page'), null);
  assert.equal(await within(page.xpc.send('u/open'), T, 'plain'), 'open');
  assert.equal(await within(world.main.xpcMain.send('AdminHost/flushAll'), T, 'main'), 'flushed');
  assert.deepEqual(ran, ['flushAll']);
});

test('#2 main never makes a mainOnly name direct, even when a registration asks for both', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  const page = world.createPage();
  await settle();
  // A hand-made registration (the library itself never sends both).
  utility.linkPort.postMessage({ type: '__xpc_register__', handleName: 'u/both', direct: true, mainOnly: true });
  await settle();
  assert.equal(world.main.xpcCenter.getStats().directNames, 0);
  assert.equal(await within(page.xpc.send('u/both'), T, 'page'), null);
  assert.equal(page.xpc.getStats().routes, 0);
});

test('#2 the utility enforces mainOnly too: a forwarded call whose caller is not main does not run', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  let runs = 0;
  utility.xpc.handle('u/guarded', async () => {
    runs++;
    return 'ran';
  }, { mainOnly: true });
  await settle();
  // As if main had not checked: the forward itself says a renderer asked.
  utility.mainPort.postMessage({ type: 'exec', handleName: 'u/guarded', payload: { id: 'x-1', handleName: 'u/guarded' }, caller: { type: 'renderer', webContentsId: 9 } });
  await settle();
  assert.equal(runs, 0);
  // Without a caller (a main older than 1.4.2 says nothing) the utility cannot tell, and runs it as before.
  utility.mainPort.postMessage({ type: 'exec', handleName: 'u/guarded', payload: { id: 'x-2', handleName: 'u/guarded' } });
  await settle();
  assert.equal(runs, 1);
});

// ── #3 finishes ──

test('#3 a page cannot settle a task forwarded to another page: the forged finish is ignored, the real one is returned', async (t) => {
  const log = [];
  const world = open(t, { log });
  const target = world.createPage();
  const attacker = world.createPage();
  const slow = gate();
  target.xpc.handle('r/slow', async () => {
    await slow.promise;
    return 'real';
  });
  await settle();
  const call = world.main.xpcMain.send('r/slow');
  await settle();
  const forward = log.find((entry) => entry.via === `main→r${target.id}` && entry.channel === 'r/slow');
  assert.ok(forward?.data?.id, 'the forwarded task id');
  attacker.rawSend('__xpc_finish__', { id: forward.data.id, handleName: 'r/slow', ret: 'forged' });
  await settle();
  let early = 'pending';
  void call.then((value) => {
    early = value;
  });
  await settle();
  assert.equal(early, 'pending', 'the forged finish did not settle the task');
  slow.release();
  assert.equal(await within(call, T, 'real finish'), 'real');
});

test('#3 a page or another utility cannot settle a task forwarded to a utility', async (t) => {
  const log = [];
  const world = open(t, { log });
  const target = world.createUtility({ name: 'Target' });
  const rival = world.createUtility({ name: 'Rival' });
  const attacker = world.createPage();
  const slow = gate();
  target.xpc.handle('u/slow', async () => {
    await slow.promise;
    return 'real';
  });
  await settle();
  const call = world.main.xpcMain.send('u/slow');
  await settle();
  const forward = log.find((entry) => entry.via === 'main→Target' && entry.data?.type === 'exec' && entry.data.handleName === 'u/slow');
  const id = forward?.data?.payload?.id;
  assert.ok(id, 'the forwarded task id');
  attacker.rawSend('__xpc_finish__', { id, handleName: 'u/slow', ret: 'forged by a page' });
  rival.linkPort.postMessage({ type: '__xpc_finish__', payload: { id, handleName: 'u/slow', ret: 'forged by a utility' } });
  await settle();
  let early = 'pending';
  void call.then((value) => {
    early = value;
  });
  await settle();
  assert.equal(early, 'pending', 'no forged finish settled the task');
  slow.release();
  assert.equal(await within(call, T, 'real finish'), 'real');
});

test('#3 unchanged: the target\'s own finish settles its task (page and utility), a call to a dead target still gets null', async (t) => {
  const world = open(t);
  const page = world.createPage();
  const utility = world.createUtility();
  page.xpc.handle('r/echo', async ({ params }) => params);
  utility.xpc.handle('u/hang', () => new Promise(() => undefined));
  await settle();
  assert.equal(await within(world.main.xpcMain.send('r/echo', 5), T, 'page target'), 5);
  const pending = world.main.xpcMain.send('u/hang');
  await settle();
  utility.exit();
  assert.equal(await within(pending, T, 'dead target'), null);
});
