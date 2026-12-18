// Feature: docs/features/direct-port.md (design #3, #4). Direct calls between preload pages and utility processes,
// with real node:worker_threads ports and a stubbed Electron. No Electron app is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, settle, within, until } from './support/world.mjs';

console.log = () => undefined; // xpcCenter / xpcMain log every registration

const DIRECT_CHANNELS = ['__xpc_port__', '__xpc_route__', '__xpc_peer_gone__'];
const T = 3000;

const open = (t, options) => {
  const world = createWorld(options);
  t.after(() => world.close());
  return world;
};
const stats = (world) => world.main.xpcCenter.getStats();
const gate = () => {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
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
/** Ports one utility client holds (runtime access to its private table, test only). */
const utilityPorts = (utility) => [...utility.xpc.direct.ports.values()];

// ── going direct ──

const kinds = {
  'page → utility': (w) => [w.createPage(), w.createUtility()],
  'utility → utility': (w) => [w.createUtility(), w.createUtility()],
  'utility → page': (w) => [w.createUtility(), w.createPage()],
  'page → page': (w) => [w.createPage(), w.createPage()],
};
for (const [label, make] of Object.entries(kinds)) {
  test(`${label}: the first call goes through main, the next 50 go direct (relayed stays 1)`, async (t) => {
    const world = open(t);
    const [caller, owner] = make(world);
    let runs = 0;
    owner.xpc.handle('echo', async ({ params }) => {
      runs++;
      return { echoed: params };
    }, { direct: true });
    await settle();
    assert.deepEqual(await within(caller.xpc.send('echo', 0), T, 'first'), { echoed: 0 });
    await settle();
    assert.equal(stats(world).relayed, 1);
    for (let i = 1; i <= 50; i++) assert.deepEqual(await within(caller.xpc.send('echo', i), T, `call ${i}`), { echoed: i });
    assert.equal(stats(world).relayed, 1, 'no call after the first went through main');
    assert.equal(runs, 51, 'each call ran exactly once');
    assert.equal(stats(world).ports, 1);
    assert.equal(caller.xpc.getStats().pending, 0);
  });
}

test('without direct, every call goes through main and no port is made', async (t) => {
  const world = open(t);
  const page = world.createPage();
  const utility = world.createUtility();
  utility.xpc.handle('plain', async ({ params }) => params);
  await settle();
  for (let i = 0; i < 20; i++) assert.equal(await within(page.xpc.send('plain', i), T, 'plain'), i);
  await settle();
  assert.equal(stats(world).relayed, 20);
  assert.equal(stats(world).ports, 0);
  assert.deepEqual(page.xpc.getStats(), { ports: 0, routes: 0, pending: 0, viaMainPending: 0, streams: 0 });
});

test('main-process handlers never go direct, and still see their caller', async (t) => {
  const world = open(t);
  const page = world.createPage();
  const seen = [];
  world.main.xpcMain.handle('main/who', async () => {
    seen.push(world.main.getXpcCaller()?.type);
    return 'main';
  });
  await settle();
  for (let i = 0; i < 5; i++) assert.equal(await within(page.xpc.send('main/who'), T, 'main'), 'main');
  assert.deepEqual(seen, ['renderer', 'renderer', 'renderer', 'renderer', 'renderer']);
  assert.equal(stats(world).relayed, 5);
  assert.equal(stats(world).ports, 0);
});

test('init({ direct: false }): direct handlers stay on the 1.3.1 path', async (t) => {
  const world = open(t, { direct: false });
  const page = world.createPage();
  const utility = world.createUtility();
  utility.xpc.handle('u/x', async ({ params }) => params, { direct: true });
  await settle();
  for (let i = 0; i < 10; i++) assert.equal(await within(page.xpc.send('u/x', i), T, 'call'), i);
  await settle();
  const s = stats(world);
  assert.equal(s.direct, false);
  assert.equal(s.relayed, 10);
  assert.equal(s.ports, 0);
  assert.equal(s.peers, 0, 'hello is ignored');
});

test('only the main frame takes part: a subframe preload never says hello and stays on main', async (t) => {
  const world = open(t);
  const sub = world.createPage({ isMainFrame: false });
  const utility = world.createUtility();
  utility.xpc.handle('u/x', async ({ params }) => params, { direct: true });
  await settle();
  for (let i = 0; i < 5; i++) assert.equal(await within(sub.xpc.send('u/x', i), T, 'call'), i);
  assert.equal(stats(world).relayed, 5);
  assert.equal(stats(world).ports, 0);
  for (const channel of DIRECT_CHANNELS) assert.equal(sub.ipc.listenerCount(channel), 0, `${channel} not listened in a subframe`);
  // A hello forged from a subframe of a paired main-frame page is ignored: the page keeps its session and its port.
  const page = world.createPage();
  await settle();
  await within(page.xpc.send('u/x', 'a'), T, 'first');
  await settle();
  await within(page.xpc.send('u/x', 'b'), T, 'direct');
  const before = stats(world);
  page.rawSend('__xpc_hello__', { session: 'forged', direct: 1 }, 2);
  await settle();
  assert.equal(await within(page.xpc.send('u/x', 'c'), T, 'still direct'), 'c');
  await settle();
  const after = stats(world);
  assert.equal(after.relayed, before.relayed, 'the page is still direct');
  assert.equal(after.ports, before.ports);
  assert.equal(page.xpc.getStats().ports, 1);
});

// ── listeners ──

test('preload: each of the 3 direct channels has exactly 1 listener, after 1000 handle / removeHandle', async (t) => {
  const world = open(t);
  const page = world.createPage();
  const utility = world.createUtility();
  for (let i = 0; i < 1000; i++) {
    page.xpc.handle(`n/${i % 7}`, async () => i, { direct: i % 2 === 0 });
    page.xpc.removeHandle(`n/${(i + 3) % 7}`);
    for (const channel of DIRECT_CHANNELS) assert.equal(page.ipc.listenerCount(channel), 1, channel);
  }
  // Still working: a direct call into the page from a utility.
  page.xpc.handle('p/live', async () => 'live', { direct: true });
  await settle();
  assert.equal(await within(utility.xpc.send('p/live'), T, 'first'), 'live');
  await settle();
  assert.equal(await within(utility.xpc.send('p/live'), T, 'direct'), 'live');
  assert.equal(stats(world).relayed, 1);
  for (const channel of DIRECT_CHANNELS) assert.equal(page.ipc.listenerCount(channel), 1, channel);
});

test('preload: the internal channels cannot be handled or removed; __xpc_ names cannot be direct', async (t) => {
  const world = open(t);
  const errors = captureErrors(t);
  const page = world.createPage();
  const utility = world.createUtility();
  for (const channel of DIRECT_CHANNELS) {
    page.xpc.handle(channel, async () => 'hijack');
    page.xpc.removeHandle(channel);
    assert.equal(page.ipc.listenerCount(channel), 1, channel);
  }
  page.xpc.handle('__xpc_mine__', async () => 'x', { direct: true });
  utility.xpc.handle('__xpc_mine__', async () => 'x', { direct: true });
  await settle(); // the page's hello has reached main, so main itself must refuse the forged registration
  page.rawSend('__xpc_register__', { handleName: '__xpc_forged__', direct: true });
  await settle();
  assert.equal(stats(world).directNames, 0);
  assert.ok(errors.length >= DIRECT_CHANNELS.length * 2 + 3, `refusals were logged (${errors.length})`);
  // Registered without direct, in every layer: still callable through main.
  assert.equal(await within(page.xpc.send('__xpc_mine__'), T, 'reserved name, not direct'), 'x');
  // The internal channels still work: a direct call goes through.
  utility.xpc.handle('u/x', async () => 'ok', { direct: true });
  await settle();
  await within(page.xpc.send('u/x'), T, 'first');
  await settle();
  assert.equal(await within(page.xpc.send('u/x'), T, 'direct'), 'ok');
  assert.equal(stats(world).relayed, 2, 'the reserved-name call and the first call went through main');
});

test('utility: no new listener on the link to main; every direct port has exactly 1 listener', async (t) => {
  const world = open(t);
  const owner = world.createUtility();
  assert.equal(owner.linkPort.listenerCount('message'), 1);
  owner.xpc.handle('o/x', async ({ params }) => params, { direct: true });
  const callers = [world.createUtility(), world.createUtility(), world.createPage(), world.createPage()];
  await settle();
  for (let i = 0; i < 1000; i++) {
    owner.xpc.handle(`tmp/${i % 5}`, async () => i, { direct: i % 2 === 0 });
    owner.xpc.removeHandle(`tmp/${(i + 2) % 5}`);
  }
  for (const caller of callers) {
    await within(caller.xpc.send('o/x', 1), T, 'first');
    await settle();
    await within(caller.xpc.send('o/x', 2), T, 'direct');
  }
  assert.equal(owner.linkPort.listenerCount('message'), 1, 'link to main');
  for (const caller of callers.slice(0, 2)) assert.equal(caller.linkPort.listenerCount('message'), 1);
  const ports = utilityPorts(owner);
  assert.equal(ports.length, 4, 'one port per caller');
  for (const port of ports) assert.equal(port.listenerCount('message'), 1, 'one listener per direct port');
});

test('same name registered twice in one process: the second handler replaces the first', async (t) => {
  const world = open(t);
  const page = world.createPage();
  const utility = world.createUtility();
  utility.xpc.handle('twice', async () => 'first', { direct: true });
  utility.xpc.handle('twice', async () => 'second', { direct: true });
  page.xpc.handle('twice/p', async () => 'first', { direct: true });
  page.xpc.handle('twice/p', async () => 'second', { direct: true });
  await settle();
  for (let i = 0; i < 3; i++) {
    assert.equal(await within(page.xpc.send('twice'), T, 'utility'), 'second');
    assert.equal(await within(utility.xpc.send('twice/p'), T, 'page'), 'second');
    await settle();
  }
  assert.equal(stats(world).relayed, 2);
});

// ── results: null where 1.3.1 gives null ──

test('direct: a throwing handler, an undefined result and an uncloneable result all return null', async (t) => {
  const world = open(t);
  captureErrors(t);
  const page = world.createPage();
  const utility = world.createUtility();
  utility.xpc.handle('throws', async () => {
    throw new Error('boom');
  }, { direct: true });
  utility.xpc.handle('nothing', async () => undefined, { direct: true });
  // 1.3.1 cannot return an uncloneable result through main either, so only the direct call returns one.
  utility.xpc.handle('uncloneable', async ({ params }) => (params === 0 ? 0 : { fn: () => 1 }), { direct: true });
  await settle();
  for (const name of ['throws', 'nothing']) {
    assert.equal(await within(page.xpc.send(name), T, `${name} first`), null);
    await settle();
    assert.equal(await within(page.xpc.send(name), T, `${name} direct`), null);
  }
  await within(page.xpc.send('uncloneable', 0), T, 'uncloneable first');
  await settle();
  const relayed = stats(world).relayed;
  assert.equal(await within(page.xpc.send('uncloneable', 1), T, 'uncloneable direct'), null);
  assert.equal(stats(world).relayed, relayed, 'answered over the port');
  assert.equal(await within(page.xpc.send('nobody/owns/this'), T, 'unknown'), null);
});

// ── switching ──

test('no switch to direct while a call to the same name is pending through main', async (t) => {
  const world = open(t);
  const page = world.createPage();
  const utility = world.createUtility();
  const slow = gate();
  const started = [];
  utility.xpc.handle('ordered', async ({ params }) => {
    started.push(params);
    if (params === 1) await slow.promise;
    return params;
  }, { direct: true });
  await settle();
  const first = page.xpc.send('ordered', 1);
  await until(() => page.xpc.getStats().routes === 1, T, 'route arrives while call 1 is pending');
  assert.equal(page.xpc.getStats().viaMainPending, 1);
  const second = page.xpc.send('ordered', 2);
  await settle();
  assert.equal(stats(world).relayed, 2, 'call 2 went through main behind call 1');
  slow.release();
  assert.deepEqual(await within(Promise.all([first, second]), T, 'both'), [1, 2]);
  assert.deepEqual(started, [1, 2]);
  assert.equal(await within(page.xpc.send('ordered', 3), T, 'third'), 3);
  assert.equal(stats(world).relayed, 2, 'call 3 went direct');
});

test('two processes calling each other for the first time at once get one port', async (t) => {
  for (const make of [(w) => [w.createPage(), w.createUtility()], (w) => [w.createUtility(), w.createUtility()], (w) => [w.createPage(), w.createPage()]]) {
    const world = createWorld();
    try {
      const [a, b] = make(world);
      a.xpc.handle('a/x', async () => 'a', { direct: true });
      b.xpc.handle('b/x', async () => 'b', { direct: true });
      await settle();
      assert.deepEqual(await within(Promise.all([a.xpc.send('b/x'), b.xpc.send('a/x')]), T, 'cross'), ['b', 'a']);
      await settle();
      assert.equal(stats(world).ports, 1);
      assert.equal(a.xpc.getStats().ports, 1);
      assert.equal(b.xpc.getStats().ports, 1);
      assert.deepEqual(await within(Promise.all([a.xpc.send('b/x'), b.xpc.send('a/x')]), T, 'direct'), ['b', 'a']);
      assert.equal(stats(world).relayed, 2);
    } finally {
      world.close();
    }
  }
});

// ── overwrite ──

// The old owner is a page: since 1.4.2 a utility-owned name cannot be taken over by another live utility or a page
// (docs/issues/renderer-isolation.md #1), while a utility may still take a page's name (as may main and another page).
const overwriteWorld = async (t, { ownerKind = 'page' } = {}) => {
  const world = open(t);
  const caller = world.createPage();
  // A page that removes a handler keeps its registration and never answers (pre-existing, backlog B2): removeHandle tests use a utility.
  const oldOwner = ownerKind === 'utility' ? world.createUtility({ name: 'Old' }) : world.createPage();
  const newOwner = world.createUtility({ name: 'New' });
  const runs = { old: 0, new: 0 };
  oldOwner.xpc.handle('n/x', async ({ params }) => {
    runs.old++;
    return { by: 'old', params };
  }, { direct: true });
  await settle();
  await within(caller.xpc.send('n/x', 0), T, 'first');
  await settle();
  await within(caller.xpc.send('n/x', 1), T, 'direct');
  assert.equal(caller.xpc.getStats().routes, 1);
  return { world, caller, oldOwner, newOwner, runs };
};

test('overwrite: the caller\'s route is withdrawn and the next call reaches the new owner', async (t) => {
  const { world, caller, newOwner, runs } = await overwriteWorld(t);
  newOwner.xpc.handle('n/x', async ({ params }) => {
    runs.new++;
    return { by: 'new', params };
  }, { direct: true });
  await settle();
  assert.equal(caller.xpc.getStats().routes, 0, 'route withdrawn');
  assert.deepEqual(await within(caller.xpc.send('n/x', 2), T, 'to new'), { by: 'new', params: 2 });
  await settle();
  assert.deepEqual(await within(caller.xpc.send('n/x', 3), T, 'to new, direct'), { by: 'new', params: 3 });
  assert.deepEqual(runs, { old: 2, new: 2 });
  assert.equal(stats(world).relayed, 2);
});

test('overwrite racing a direct call: the old owner answers miss without running, the call runs once on the new owner', async (t) => {
  const { world, caller, oldOwner, newOwner, runs } = await overwriteWorld(t);
  caller.hold('__xpc_route__'); // the withdrawal has not reached the caller yet
  newOwner.xpc.handle('n/x', async ({ params }) => {
    runs.new++;
    return { by: 'new', params };
  }, { direct: true });
  await settle();
  assert.equal(caller.xpc.getStats().routes, 1, 'the caller still holds the stale route');
  const relayed = stats(world).relayed;
  assert.deepEqual(await within(caller.xpc.send('n/x', 2), T, 'raced call'), { by: 'new', params: 2 });
  assert.deepEqual(runs, { old: 2, new: 1 }, 'old handler did not run; the call ran once');
  assert.equal(stats(world).relayed, relayed + 1, 're-sent through main once');
  caller.release('__xpc_route__');
  await settle();
  assert.deepEqual(await within(caller.xpc.send('n/x', 3), T, 'after'), { by: 'new', params: 3 });
  assert.equal(oldOwner.xpc.getStats().routes, 0);
});

test('overwrite by xpcMain.handle: routes withdrawn, the main handler answers with its caller', async (t) => {
  const { world, caller } = await overwriteWorld(t);
  world.main.xpcMain.handle('n/x', async () => world.main.getXpcCaller()?.type);
  await settle();
  assert.equal(caller.xpc.getStats().routes, 0);
  assert.equal(await within(caller.xpc.send('n/x'), T, 'main'), 'renderer');
  assert.equal(stats(world).directNames, 0);
});

test('the same owner registering again: direct keeps the route, non-direct withdraws it', async (t) => {
  const { world, caller, oldOwner } = await overwriteWorld(t);
  oldOwner.xpc.handle('n/x', async () => 'again', { direct: true });
  await settle();
  assert.equal(caller.xpc.getStats().routes, 1);
  const relayed = stats(world).relayed;
  assert.equal(await within(caller.xpc.send('n/x'), T, 'direct'), 'again');
  assert.equal(stats(world).relayed, relayed);
  oldOwner.xpc.handle('n/x', async () => 'plain');
  await settle();
  assert.equal(caller.xpc.getStats().routes, 0);
  for (let i = 0; i < 3; i++) assert.equal(await within(caller.xpc.send('n/x'), T, 'plain'), 'plain');
  assert.equal(stats(world).relayed, relayed + 3);
});

test('removeHandle on a direct owner: a direct call misses and resolves null through main, as in 1.3.1', async (t) => {
  const { caller, oldOwner, runs } = await overwriteWorld(t, { ownerKind: 'utility' });
  oldOwner.xpc.removeHandle('n/x');
  assert.equal(await within(caller.xpc.send('n/x', 9), T, 'removed'), null);
  assert.equal(runs.old, 2);
  assert.equal(caller.xpc.getStats().routes, 0);
});

// ── a peer leaves ──

test('the owner exits mid-call: the direct call returns null, nothing is left pending', async (t) => {
  const world = open(t);
  const caller = world.createPage();
  const owner = world.createUtility();
  const never = gate();
  owner.xpc.handle('hang', async ({ params }) => (params === 0 ? 0 : never.promise), { direct: true });
  await settle();
  await within(caller.xpc.send('hang', 0), T, 'first');
  await settle();
  const calls = [caller.xpc.send('hang', 1), caller.xpc.send('hang', 2), caller.xpc.send('hang', 3)];
  await settle();
  assert.equal(caller.xpc.getStats().pending, 3);
  owner.exit();
  assert.deepEqual(await within(Promise.all(calls), T, 'settled by exit'), [null, null, null]);
  assert.deepEqual(caller.xpc.getStats(), { ports: 0, routes: 0, pending: 0, viaMainPending: 0, streams: 0 });
  const s = stats(world);
  assert.equal(s.ports, 0);
  assert.equal(s.routes, 0);
  assert.equal(s.directNames, 0);
  assert.equal(await within(caller.xpc.send('hang', 4), T, 'after exit'), null);
});

test('the owner page closes or reloads mid-call: the direct call returns null', async (t) => {
  for (const leave of ['destroy', 'reload']) {
    const world = createWorld();
    try {
      const caller = world.createUtility();
      const owner = world.createPage();
      const never = gate();
      owner.xpc.handle('hang', async ({ params }) => (params === 0 ? 0 : never.promise), { direct: true });
      await settle();
      await within(caller.xpc.send('hang', 0), T, 'first');
      await settle();
      const call = caller.xpc.send('hang', 1);
      await settle();
      owner[leave]();
      assert.equal(await within(call, T, `settled by ${leave}`), null);
      await settle();
      assert.equal(caller.xpc.getStats().pending, 0);
      assert.equal(caller.xpc.getStats().ports, 0);
      assert.equal(stats(world).ports, 0);
    } finally {
      world.close();
    }
  }
});

test('reload 100 times: the old port is closed each time, ports return to the baseline', async (t) => {
  const world = open(t);
  const owner = world.createUtility();
  owner.xpc.handle('o/x', async ({ params }) => params, { direct: true });
  const page = world.createPage();
  await settle();
  for (let i = 0; i < 100; i++) {
    if (i > 0) page.reload();
    await settle(2);
    assert.equal(await within(page.xpc.send('o/x', i), T, `reload ${i} first`), i);
    await settle(2);
    assert.equal(await within(page.xpc.send('o/x', i), T, `reload ${i} direct`), i);
    assert.equal(stats(world).ports, 1, 'only the current page is paired');
    assert.equal(owner.xpc.getStats().ports, 1, 'the owner closed the old page\'s port');
  }
  assert.equal(stats(world).relayed, 100, 'one call through main per page load');
  assert.equal(stats(world).routes, 1);
  assert.equal(page.contents.listenerCount('destroyed'), 1);
  assert.equal(page.contents.listenerCount('render-process-gone'), 1);
  for (const channel of DIRECT_CHANNELS) assert.equal(page.ipc.listenerCount(channel), 1);
  page.destroy();
  await settle();
  assert.equal(stats(world).ports, 0);
  assert.equal(stats(world).routes, 0);
  assert.equal(owner.xpc.getStats().ports, 0);
});

test('a utility process exits 100 times: ports and routes return to 0', async (t) => {
  const world = open(t);
  const owner = world.createPage();
  owner.xpc.handle('p/x', async ({ params }) => params, { direct: true });
  await settle();
  for (let i = 0; i < 100; i++) {
    const caller = world.createUtility();
    assert.equal(await within(caller.xpc.send('p/x', i), T, `utility ${i} first`), i);
    await settle(2);
    assert.equal(await within(caller.xpc.send('p/x', i), T, `utility ${i} direct`), i);
    caller.exit();
    await settle(2);
    assert.equal(owner.xpc.getStats().ports, 0);
  }
  const s = stats(world);
  assert.equal(s.ports, 0);
  assert.equal(s.routes, 0);
  assert.equal(s.peers, 1, 'only the page is left');
  assert.equal(s.relayed, 100);
});

test('a late peer_gone for a reloaded page never closes the new page\'s port', async (t) => {
  const world = open(t);
  const owner = world.createUtility();
  owner.xpc.handle('o/x', async () => 'ok', { direct: true });
  const page = world.createPage();
  await settle();
  await within(page.xpc.send('o/x'), T, 'first');
  page.reload();
  await settle();
  await within(page.xpc.send('o/x'), T, 'first after reload');
  await settle();
  // The page's key carries its session; a peer_gone for the same webContents with an older session names another peer.
  const currentKey = [...owner.xpc.direct.ports.keys()][0];
  owner.xpc.direct.onPeerGone(currentKey.replace(/#.*/, '#stale-session'));
  assert.equal(owner.xpc.getStats().ports, 1);
  assert.equal(await within(page.xpc.send('o/x'), T, 'still direct'), 'ok');
});

// ── review 1 (docs/plan/reviews/xpc-012-1.md) ──

test('a stop that races the owner registering again does not leave the name unserved', async (t) => {
  const world = open(t);
  const owner = world.createPage();
  const caller = world.createUtility();
  // Another page (1.4.2: a page cannot take a name back from a utility, but pages still overwrite each other).
  const other = world.createPage();
  owner.xpc.handle('n/x', async () => 'owner', { direct: true });
  await settle();
  await within(caller.xpc.send('n/x'), T, 'first');
  owner.hold('__xpc_route__'); // main's stop to the owner is late
  other.xpc.handle('n/x', async () => 'other', { direct: true });
  await settle();
  owner.xpc.handle('n/x', async () => 'owner', { direct: true }); // takes the name back before the stop arrives
  await settle();
  owner.release('__xpc_route__'); // stop, then main's confirm, in that order
  await settle();
  assert.equal(await within(caller.xpc.send('n/x'), T, 'through main again'), 'owner');
  await settle();
  const relayed = stats(world).relayed;
  for (let i = 0; i < 3; i++) assert.equal(await within(caller.xpc.send('n/x'), T, 'direct'), 'owner');
  assert.equal(stats(world).relayed, relayed, 'the owner serves the name directly again');
});

test('removeHandle, then handle again on the same owner: callers go direct again', async (t) => {
  const { world, caller, oldOwner } = await overwriteWorld(t, { ownerKind: 'utility' });
  oldOwner.xpc.removeHandle('n/x');
  assert.equal(await within(caller.xpc.send('n/x', 'gap'), T, 'removed'), null);
  assert.equal(caller.xpc.getStats().routes, 0, 'the miss dropped the route');
  oldOwner.xpc.handle('n/x', async ({ params }) => ({ by: 'again', params }), { direct: true });
  await settle();
  assert.equal(caller.xpc.getStats().routes, 1, 'main gave the route back');
  const relayed = stats(world).relayed;
  assert.deepEqual(await within(caller.xpc.send('n/x', 1), T, 'direct'), { by: 'again', params: 1 });
  assert.equal(stats(world).relayed, relayed);
});

test('the owner page crashes mid-call: the direct call returns null, its pair is gone', async (t) => {
  const world = open(t);
  const caller = world.createUtility();
  const owner = world.createPage();
  const never = gate();
  owner.xpc.handle('hang', async ({ params }) => (params === 0 ? 0 : never.promise), { direct: true });
  await settle();
  await within(caller.xpc.send('hang', 0), T, 'first');
  await settle();
  const call = caller.xpc.send('hang', 1);
  await settle();
  owner.crash();
  assert.equal(await within(call, T, 'settled by crash'), null);
  await settle();
  assert.equal(caller.xpc.getStats().ports, 0);
  assert.equal(stats(world).ports, 0);
  assert.equal(stats(world).peers, 1);
});

test('one side cannot take its port: no pair is kept, the other side closes its end, calls stay correct', async (t) => {
  const world = open(t);
  const caller = world.createPage();
  caller.failPorts = true;
  const owner = world.createUtility();
  owner.xpc.handle('o/x', async ({ params }) => params, { direct: true });
  await settle();
  for (let i = 0; i < 3; i++) {
    assert.equal(await within(caller.xpc.send('o/x', i), T, `call ${i}`), i);
    await settle();
  }
  assert.equal(stats(world).ports, 0);
  assert.equal(stats(world).routes, 0);
  assert.equal(owner.xpc.getStats().ports, 0, 'the side that got its end was told to close it');
  assert.equal(stats(world).relayed, 3, 'every call went through main');
});

test('sandboxed preloads: a subframe without process.isMainFrame stays out, a main frame takes part', async (t) => {
  const world = open(t);
  const sub = world.createPage({ isMainFrame: false, sandboxed: true });
  const page = world.createPage({ sandboxed: true });
  const utility = world.createUtility();
  utility.xpc.handle('u/x', async ({ params }) => params, { direct: true });
  await settle();
  for (const channel of DIRECT_CHANNELS) {
    assert.equal(sub.ipc.listenerCount(channel), 0, `${channel} in a sandboxed subframe`);
    assert.equal(page.ipc.listenerCount(channel), 1, `${channel} in a sandboxed main frame`);
  }
  await within(page.xpc.send('u/x', 1), T, 'first');
  await settle();
  const relayed = stats(world).relayed;
  assert.equal(await within(page.xpc.send('u/x', 2), T, 'direct'), 2);
  assert.equal(stats(world).relayed, relayed);
});

test('direct ports off: openBroadcast falls back without counting its control calls in relayed', async (t) => {
  const world = open(t, { direct: false });
  const sender = world.createUtility();
  const page = world.createPage();
  const got = [];
  page.xpc.subscribe('off/stream', ({ params }) => got.push(params), { direct: true });
  await settle();
  const stream = await within(sender.xpc.openBroadcast('off/stream'), T, 'open');
  for (let i = 1; i <= 5; i++) stream.send(i);
  stream.close();
  await until(() => got.length === 5, T, 'delivery');
  assert.deepEqual(got, [1, 2, 3, 4, 5]);
  assert.equal(stats(world).relayed, 0);
  assert.equal(stats(world).relayedBroadcasts, 5);
});
