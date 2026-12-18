// Issue: docs/issues/utility-exit-leaves-port-open.md (1.4.1). A utility process that exits on its own: main closes its
// port and runs nothing it posted after the 'exit' event; kill() and exit in any order never throw; pending calls to it
// resolve null. Stubbed Electron, real node:worker_threads ports; no Electron app is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, settle, within } from './support/world.mjs';

console.log = () => undefined; // xpcMain logs every registration
const T = 3000;

const open = (t) => {
  const world = createWorld();
  t.after(() => world.close());
  return world;
};

/** A main handler that records whether each run started before or after the child's 'exit' event. */
const countingMain = (world, utility, name) => {
  const runs = { before: 0, after: 0 };
  let exited = false;
  // Registered after createUtilityProcess's own listener, so any run that sees `exited` started after the event.
  utility.child.on('exit', () => {
    exited = true;
  });
  world.main.xpcMain.handle(name, async () => {
    if (exited) runs.after++;
    else runs.before++;
    return 'ok';
  });
  return runs;
};

const N = 200;

test('crash right after posting N calls: no main handler runs after the exit event', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  const runs = countingMain(world, utility, 'm/count');
  await settle();
  for (let i = 0; i < N; i++) void utility.xpc.send('m/count', i); // the child never awaits: it is about to die
  utility.crash(1);
  await settle(12);
  assert.equal(runs.after, 0, `handler runs after exit: ${runs.after}`);
});

test('even if closing the port does not discard what is already queued, nothing runs after the exit event', async (t) => {
  // Node's ports drop queued messages on close(); whether Electron's MessagePortMain does is not documented, so the
  // listener must drop them itself.
  const world = open(t);
  const utility = world.createUtility();
  const runs = countingMain(world, utility, 'm/count3');
  utility.mainPort.close = () => undefined;
  await settle();
  for (let i = 0; i < N; i++) void utility.xpc.send('m/count3', i);
  utility.crash(1);
  await settle(12);
  assert.equal(runs.after, 0, `handler runs after exit: ${runs.after}`);
});

test('crash after some calls were handled: those count, nothing after the exit event runs', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  const runs = countingMain(world, utility, 'm/count2');
  await settle();
  const early = [];
  for (let i = 0; i < 20; i++) early.push(utility.xpc.send('m/count2', i));
  assert.deepEqual(await within(Promise.all(early), T, 'early calls'), Array(20).fill('ok'));
  for (let i = 0; i < N; i++) void utility.xpc.send('m/count2', i);
  utility.crash(1);
  await settle(12);
  assert.equal(runs.before, 20);
  assert.equal(runs.after, 0, `handler runs after exit: ${runs.after}`);
});

test('a registration or broadcast still queued at exit does not come back to life', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  const got = [];
  world.main.xpcMain.subscribe('bus/late', (payload) => got.push(payload.params));
  await settle();
  utility.xpc.handle('late/name', async () => 'from the dead');
  utility.xpc.broadcast('bus/late', 'from the dead');
  utility.crash(1);
  await settle(12);
  assert.deepEqual(got, []);
  assert.equal(await within(world.main.xpcMain.send('late/name'), T, 'send to a name registered after exit'), null);
});

test('a call that is running in main when the child exits does not post its result to the closed port', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let started = 0;
  world.main.xpcMain.handle('m/slow', async () => {
    started++;
    await gate;
    return 'late';
  });
  await settle();
  void utility.xpc.send('m/slow');
  await settle();
  assert.equal(started, 1);
  const posted = [];
  const original = utility.mainPort.postMessage.bind(utility.mainPort);
  utility.mainPort.postMessage = (message, transfer) => {
    posted.push(message?.type);
    return original(message, transfer);
  };
  const failures = [];
  const onRejection = (reason) => failures.push(reason);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  utility.crash(1);
  release();
  await settle(6);
  assert.deepEqual(posted, [], 'nothing posted to the dead child');
  assert.equal(failures.length, 0);
});

test('a pending call to the dead child resolves null, from main and from a page', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  const page = world.createPage();
  utility.xpc.handle('u/hang', () => new Promise(() => undefined));
  await settle();
  const fromMain = world.main.xpcMain.send('u/hang');
  const fromPage = page.xpc.send('u/hang');
  await settle();
  utility.crash(1);
  assert.deepEqual(await within(Promise.all([fromMain, fromPage]), T, 'settled by exit'), [null, null]);
  assert.equal(await within(world.main.xpcMain.send('u/hang'), T, 'after exit'), null);
});

/** A port whose second close() throws, the strictest a real MessagePortMain could be. */
const strictClose = (utility) => {
  let closes = 0;
  const original = utility.mainPort.close.bind(utility.mainPort);
  utility.mainPort.close = () => {
    closes++;
    if (closes > 1) throw new Error('port already closed');
    original();
  };
  return () => closes;
};

test('exit closes the port once; kill() after exit is a no-op on the port and never throws', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  const closes = strictClose(utility);
  await settle();
  utility.crash(1);
  assert.equal(closes(), 1, 'exit closes the port');
  utility.child.emit('exit', 1); // a second exit event
  let result;
  assert.doesNotThrow(() => {
    result = utility.handle.kill();
  });
  assert.equal(typeof result, 'boolean');
  assert.equal(closes(), 1, 'closed exactly once');
});

test('exit after kill(), and kill() twice: no throw, port closed once', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  const closes = strictClose(utility);
  await settle();
  assert.doesNotThrow(() => utility.handle.kill());
  assert.doesNotThrow(() => utility.handle.kill());
  assert.doesNotThrow(() => utility.child.emit('exit', 0));
  assert.equal(closes(), 1);
});

test('the pattern consumers use: kill() from their own exit listener', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  const closes = strictClose(utility);
  const errors = [];
  utility.child.on('exit', () => {
    try {
      utility.handle.kill();
    } catch (error) {
      errors.push(error);
    }
  });
  await settle();
  utility.crash(1);
  assert.deepEqual(errors, []);
  assert.equal(closes(), 1);
});

test('kill() returns false instead of throwing when the process is already gone', async (t) => {
  const world = open(t);
  const utility = world.createUtility();
  await settle();
  utility.crash(1);
  utility.child.kill = () => {
    throw new Error('process is gone');
  };
  let result;
  assert.doesNotThrow(() => {
    result = utility.handle.kill();
  });
  assert.equal(result, false);
});

test('other utility processes are not affected by one crashing', async (t) => {
  const world = open(t);
  const dying = world.createUtility({ name: 'Dying' });
  const living = world.createUtility({ name: 'Living' });
  living.xpc.handle('l/echo', async ({ params }) => params);
  world.main.xpcMain.handle('m/echo', async ({ params }) => params);
  await settle();
  dying.crash(1);
  await settle();
  assert.equal(await within(world.main.xpcMain.send('l/echo', 7), T, 'main → living'), 7);
  assert.equal(await within(living.xpc.send('m/echo', 8), T, 'living → main'), 8);
});
