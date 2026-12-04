// Feature: docs/features/direct-port.md R8 — openBroadcast() and subscribe(…, { direct: true }). Every subscriber
// receives every message exactly once and in order, whether it is reached directly or through main. Real
// node:worker_threads ports, stubbed Electron; no Electron app is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DIST_131, createWorld, settle, within, until } from './support/world.mjs';

console.log = () => undefined;
const T = 3000;

const open = (t, options) => {
  const world = createWorld(options);
  t.after(() => world.close());
  return world;
};
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const inbox = () => {
  const got = [];
  return { got, cb: ({ params }) => got.push(params) };
};
const dispatchesTo = (log, page) =>
  log.filter((entry) => entry.via === `main→r${page.id}` && entry.channel === '__xpc_broadcast_dispatch__').length;

test('utility stream: direct and plain subscribers each get every message once, in order; the sender gets none', async (t) => {
  const log = [];
  const world = open(t, { log });
  const sender = world.createUtility({ name: 'S' });
  const directPage = world.createPage();
  const plainPage = world.createPage();
  const directUtility = world.createUtility({ name: 'V' });
  const [d, p, v, m, self] = [inbox(), inbox(), inbox(), inbox(), inbox()];
  directPage.xpc.subscribe('s/stream', d.cb, { direct: true });
  plainPage.xpc.subscribe('s/stream', p.cb);
  directUtility.xpc.subscribe('s/stream', v.cb, { direct: true });
  world.main.xpcMain.subscribe('s/stream', m.cb);
  sender.xpc.subscribe('s/stream', self.cb, { direct: true });
  await settle();
  const stream = await within(sender.xpc.openBroadcast('s/stream'), T, 'open');
  assert.equal(sender.xpc.getStats().ports, 2, 'ports to both direct subscribers before open resolved');
  for (let i = 1; i <= 200; i++) stream.send(i);
  await until(() => p.got.length === 200 && d.got.length === 200 && v.got.length === 200 && m.got.length === 200, T, 'delivery');
  await settle();
  for (const [who, box] of Object.entries({ d, p, v, m })) assert.deepEqual(box.got, range(1, 200), who);
  assert.deepEqual(self.got, [], 'the sender never receives its own broadcast');
  assert.equal(dispatchesTo(log, directPage), 0, 'the direct page got nothing through main');
  assert.equal(dispatchesTo(log, plainPage), 200);
  stream.close();
});

test('every subscriber direct: main relays nothing', async (t) => {
  const world = open(t);
  const sender = world.createUtility();
  const a = world.createPage();
  const b = world.createUtility();
  const [ia, ib] = [inbox(), inbox()];
  a.xpc.subscribe('only/direct', ia.cb, { direct: true });
  b.xpc.subscribe('only/direct', ib.cb, { direct: true });
  await settle();
  const stream = await within(sender.xpc.openBroadcast('only/direct'), T, 'open');
  const before = world.main.xpcCenter.getStats();
  for (let i = 1; i <= 100; i++) stream.send(i);
  await until(() => ia.got.length === 100 && ib.got.length === 100, T, 'delivery');
  const after = world.main.xpcCenter.getStats();
  assert.equal(after.relayedBroadcasts, before.relayedBroadcasts, 'no broadcast passed through main');
  assert.equal(after.relayed, before.relayed);
  assert.deepEqual(ia.got, range(1, 100));
  assert.deepEqual(ib.got, range(1, 100));
});

test('a subscriber added while a stream is open gets the later messages once each (direct and plain)', async (t) => {
  const world = open(t);
  const sender = world.createUtility();
  const first = world.createPage();
  const [i1, lateDirect, latePlain] = [inbox(), inbox(), inbox()];
  first.xpc.subscribe('late', i1.cb, { direct: true });
  await settle();
  const stream = await within(sender.xpc.openBroadcast('late'), T, 'open');
  for (let i = 1; i <= 50; i++) stream.send(i);
  await until(() => i1.got.length === 50, T, 'first half');
  const second = world.createPage();
  const third = world.createUtility();
  second.xpc.subscribe('late', lateDirect.cb, { direct: true });
  third.xpc.subscribe('late', latePlain.cb);
  await until(() => sender.xpc.getStats().ports === 2, T, 'refresh after the new direct subscriber');
  await settle();
  for (let i = 51; i <= 100; i++) stream.send(i);
  await until(() => i1.got.length === 100 && lateDirect.got.length === 50 && latePlain.got.length === 50, T, 'second half');
  await settle();
  assert.deepEqual(i1.got, range(1, 100));
  assert.deepEqual(lateDirect.got, range(51, 100));
  assert.deepEqual(latePlain.got, range(51, 100), 'a plain subscriber is reached through main once the stream refreshed');
});

test('a plain subscriber switching to direct mid-stream: no message lost or doubled, order kept', async (t) => {
  const world = open(t);
  const sender = world.createUtility();
  const page = world.createPage();
  const box = inbox();
  page.xpc.subscribe('switch', box.cb);
  await settle();
  const stream = await within(sender.xpc.openBroadcast('switch'), T, 'open');
  for (let i = 1; i <= 30; i++) stream.send(i);
  page.xpc.subscribe('switch', box.cb, { direct: true });
  for (let i = 31; i <= 60; i++) stream.send(i);
  await until(() => sender.xpc.getStats().ports === 1, T, 'switched');
  for (let i = 61; i <= 90; i++) stream.send(i);
  await until(() => box.got.length >= 90, T, 'all');
  await settle();
  assert.deepEqual(box.got, range(1, 90));
});

test('a subscriber page reloads or a subscriber utility exits mid-stream: others unaffected, nothing doubled', async (t) => {
  const world = open(t);
  const sender = world.createPage();
  const steady = world.createUtility();
  const leaving = world.createUtility();
  const page = world.createPage();
  const [s, l, p1, p2] = [inbox(), inbox(), inbox(), inbox()];
  steady.xpc.subscribe('mid', s.cb, { direct: true });
  leaving.xpc.subscribe('mid', l.cb, { direct: true });
  page.xpc.subscribe('mid', p1.cb, { direct: true });
  await settle();
  const stream = await within(sender.xpc.openBroadcast('mid'), T, 'open');
  for (let i = 1; i <= 20; i++) stream.send(i);
  await until(() => s.got.length === 20 && l.got.length === 20 && p1.got.length === 20, T, 'first 20');
  leaving.exit();
  page.reload();
  page.xpc.subscribe('mid', p2.cb, { direct: true });
  // "sender holds 2 ports" alone can still be steady + the OLD page, before its leave notice arrives; wait until the
  // reloaded page holds its own port, then let the stream's refresh finish.
  await until(() => page.xpc.getStats().ports === 1 && sender.xpc.getStats().ports === 2, T, 'steady + reloaded page');
  await settle();
  for (let i = 21; i <= 40; i++) stream.send(i);
  await until(() => s.got.length === 40 && p2.got.length === 20, T, 'last 20');
  await settle();
  assert.deepEqual(s.got, range(1, 40));
  assert.deepEqual(l.got, range(1, 20));
  assert.deepEqual(p1.got, range(1, 20), 'the old page received nothing after it reloaded');
  assert.deepEqual(p2.got, range(21, 40));
});

test('close(): the stream is released, later sends are dropped, main stops sending hints', async (t) => {
  const log = [];
  const world = open(t, { log });
  const sender = world.createUtility({ name: 'S' });
  const page = world.createPage();
  const box = inbox();
  page.xpc.subscribe('c', box.cb, { direct: true });
  await settle();
  const stream = await within(sender.xpc.openBroadcast('c'), T, 'open');
  const twice = await within(sender.xpc.openBroadcast('c'), T, 'open again');
  assert.equal(sender.xpc.getStats().streams, 1, 'one stream per name');
  stream.send(1);
  stream.close();
  assert.equal(sender.xpc.getStats().streams, 1, 'still open through the second handle');
  twice.send(2);
  twice.close();
  assert.equal(sender.xpc.getStats().streams, 0);
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  twice.send(3);
  console.warn = warn;
  assert.equal(warnings.length, 1);
  await settle();
  const hintsBefore = log.filter((e) => e.via === 'main→S' && e.data?.type === '__xpc_route__' && e.data.broadcast).length;
  world.createPage().xpc.subscribe('c', () => undefined, { direct: true });
  await settle();
  const hintsAfter = log.filter((e) => e.via === 'main→S' && e.data?.type === '__xpc_route__' && e.data.broadcast).length;
  assert.equal(hintsAfter, hintsBefore, 'no hint to a closed stream');
  assert.deepEqual(box.got, [1, 2]);
});

test('preload stream to a direct utility subscriber and a plain page', async (t) => {
  const world = open(t);
  const sender = world.createPage();
  const utility = world.createUtility();
  const plain = world.createPage();
  const [u, p] = [inbox(), inbox()];
  utility.xpc.subscribe('p/stream', u.cb, { direct: true });
  plain.xpc.subscribe('p/stream', p.cb);
  await settle();
  const stream = await within(sender.xpc.openBroadcast('p/stream'), T, 'open');
  assert.equal(sender.xpc.getStats().ports, 1);
  for (let i = 1; i <= 100; i++) stream.send({ text: `t${i}` });
  await until(() => u.got.length === 100 && p.got.length === 100, T, 'delivery');
  assert.deepEqual(u.got.map((m) => m.text), range(1, 100).map((i) => `t${i}`));
  assert.deepEqual(p.got.map((m) => m.text), range(1, 100).map((i) => `t${i}`));
});

test('1.3.1 main: openBroadcast falls back to broadcast(), each subscriber once', async (t) => {
  const world = open(t, { mainDist: DIST_131 });
  const sender = world.createUtility();
  const page = world.createPage();
  const box = inbox();
  page.xpc.subscribe('old', box.cb, { direct: true });
  await settle();
  const stream = await within(sender.xpc.openBroadcast('old'), T, 'open');
  for (let i = 1; i <= 20; i++) stream.send(i);
  await until(() => box.got.length === 20, T, 'delivery');
  await settle();
  assert.deepEqual(box.got, range(1, 20));
  assert.equal(sender.xpc.getStats().ports, 0);
});

test('direct subscribe: second subscribe overwrites the first (with a warning); __xpc_ names refused', async (t) => {
  const world = open(t);
  const sender = world.createUtility();
  const page = world.createPage();
  const utility = world.createUtility();
  const [a, b] = [inbox(), inbox()];
  const warnings = [];
  const errors = [];
  const [warn, error] = [console.warn, console.error];
  console.warn = (...args) => warnings.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  try {
    page.xpc.subscribe('ow', a.cb, { direct: true });
    page.xpc.subscribe('ow', b.cb, { direct: true });
    page.xpc.subscribe('__xpc_route__', () => undefined, { direct: true });
    utility.xpc.subscribe('__xpc_port__', () => undefined, { direct: true });
  } finally {
    console.warn = warn;
    console.error = error;
  }
  assert.equal(warnings.length, 1);
  assert.equal(errors.length, 2);
  await settle();
  const stream = await within(sender.xpc.openBroadcast('ow'), T, 'open');
  stream.send('x');
  await until(() => b.got.length === 1, T, 'delivery');
  await settle();
  assert.deepEqual(a.got, []);
  assert.deepEqual(b.got, ['x']);
});
