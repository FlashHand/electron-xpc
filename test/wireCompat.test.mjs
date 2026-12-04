// Feature: docs/features/direct-port.md — "No regression". Without `direct`, 1.4.0 sends exactly the 1.3.1 messages
// (test/fixtures/wire-1.3.1.json, recorded from the released 1.3.1 bundles by test/support/recordWire.mjs), the only
// addition being __xpc_hello__. Mixed versions fall back to main. Electron is stubbed; no app is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DIST_131, createWorld, settle, within } from './support/world.mjs';
import { runWireScenario, kindOf } from './support/wireScenario.mjs';

const golden = JSON.parse(readFileSync(new URL('./fixtures/wire-1.3.1.json', import.meta.url), 'utf8'));
const DIRECT_KINDS = ['__xpc_port__', '__xpc_route__', '__xpc_peer_gone__'];

const withoutHello = (wire) => {
  const out = {};
  for (const [link, list] of Object.entries(wire)) {
    const kept = list.filter((entry) => kindOf(entry) !== '__xpc_hello__');
    if (kept.length > 0) out[link] = kept;
  }
  return out;
};

const kinds = (wire) => new Set(Object.values(wire).flatMap((list) => list.map(kindOf)));

test('1.4.0 without direct: every message, return value and receipt equals 1.3.1; hello is the only addition', async () => {
  const now = await runWireScenario();
  assert.deepEqual(withoutHello(now.wire), golden.wire);
  assert.deepEqual(now.rets, golden.rets);
  assert.deepEqual(now.got, golden.got);
  const added = [...kinds(now.wire)].filter((kind) => !kinds(golden.wire).has(kind));
  assert.deepEqual(added, ['__xpc_hello__']);
});

test('init({ direct: false }): the same wire as 1.3.1, hello ignored', async () => {
  const now = await runWireScenario({ direct: false });
  assert.deepEqual(withoutHello(now.wire), golden.wire);
  assert.deepEqual(now.rets, golden.rets);
});

for (const [label, dists] of [
  ['new main + 1.3.1 preload and utility', { pageDist: DIST_131, utilityDist: DIST_131 }],
  ['1.3.1 main + new preload and utility', { mainDist: DIST_131 }],
]) {
  test(`mixed versions (${label}): same results as 1.3.1`, async () => {
    const now = await runWireScenario(dists);
    assert.deepEqual(withoutHello(now.wire), golden.wire);
    assert.deepEqual(now.rets, golden.rets);
    assert.deepEqual(now.got, golden.got);
  });
}

// Direct declared, but one side is old: never a port, every call through main, same results.
const directAcrossVersions = async ({ mainDist, pageDist, utilityDist }) => {
  const log = [];
  const world = createWorld({ log, mainDist });
  try {
    const page = world.createPage({ dist: pageDist });
    const utility = world.createUtility({ name: 'U', dist: utilityDist });
    utility.xpc.handle('u/echo', async (payload) => payload.params, { direct: true });
    page.xpc.handle('p/echo', async (payload) => payload.params, { direct: true });
    await settle();
    const rets = [];
    for (let i = 0; i < 5; i++) {
      rets.push(await within(page.xpc.send('u/echo', i), 3000, 'page → utility'));
      rets.push(await within(utility.xpc.send('p/echo', i), 3000, 'utility → page'));
      await settle();
    }
    return { rets, log, relayed: world.main.xpcCenter.getStats?.().relayed };
  } finally {
    world.close();
  }
};

for (const [label, dists, relayed] of [
  ['new main, 1.3.1 preload and utility', { pageDist: DIST_131, utilityDist: DIST_131 }, 10],
  ['1.3.1 main, new preload and utility', { mainDist: DIST_131 }, undefined],
]) {
  test(`direct declared, ${label}: no port, no route, every call through main`, async () => {
    const run = await directAcrossVersions(dists);
    assert.deepEqual(run.rets, [0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
    for (const entry of run.log) assert.ok(!DIRECT_KINDS.includes(kindOf(entry)), `unexpected ${kindOf(entry)}`);
    if (relayed !== undefined) assert.equal(run.relayed, relayed);
  });
}
