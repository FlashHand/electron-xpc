const path = require('path');
const { app, BrowserWindow } = require('electron');
// A real consumer writes: require('electron-xpc/main')
const { xpcCenter, xpcMain, createUtilityProcess, getXpcCaller, isMainFrameCaller } = require('../dist/main/index.js');

/** --auto runs the whole matrix headlessly, prints a table, and exits. */
const AUTO = process.argv.includes('--auto');

/** Wall-clock stamp, so main / renderer / utility lines are comparable. */
const stamp = () => {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};

let win = null;
let utilA = null;
let utilB = null;
let utilC = null;

/** Broadcasts received by the main process, drained by the harness per case. */
const mainReceipts = [];

/**
 * Single log path for main-process and utility-process output:
 * terminal via console.log, on-screen via broadcast to the renderer.
 * The renderer never re-broadcasts these, so there is no feedback loop.
 */
const emit = (source, message) => {
  const at = stamp();
  console.log(`${at} [${source}] ${message}`);
  xpcMain.broadcast('log/line', { source, message, at });
};

// ---------------------------------------------------------------- main handlers

xpcMain.handle('main/echo', async payload => {
  emit('main', `main/echo hit ${JSON.stringify(payload.params ?? null)}`);
  return { from: 'main', echoed: payload.params ?? null };
});

xpcMain.handle('main/receipts', async () => {
  const drained = mainReceipts.slice();
  mainReceipts.length = 0;
  return drained;
});

/** Renderer relays its own lines here so they reach the terminal too. */
xpcMain.handle('log/append', async payload => {
  const { source, message, at } = payload.params ?? {};
  console.log(`${at ?? stamp()} [${source ?? 'renderer'}] ${message}`);
  return null;
});

/** T5: the SEND must originate in main, not in the renderer. */
xpcMain.handle('harness/mainSend', async payload => {
  const target = payload.params?.target;
  const ret = await xpcMain.send(target, { from: 'main' });
  emit('main', `xpcMain.send(${target}) → ${JSON.stringify(ret)}`);
  return ret;
});

/** T8: the BROADCAST must originate in main. */
xpcMain.handle('harness/mainBroadcast', async () => {
  emit('main', 'broadcast bus/ping');
  xpcMain.broadcast('bus/ping', { from: 'main' });
  return { ok: true };
});

/** T11: kill utility B so the next send to it must resolve null, not hang. */
xpcMain.handle('harness/killB', async () => {
  if (!utilB) {
    emit('main', 'utility B already gone');
    return { killed: false };
  }
  emit('main', 'killing utility B');
  utilB.kill();
  utilB = null;
  return { killed: true };
});

/** T13: a main handler sees its caller — this window's main frame directly, main when called through xpcMain.send(). */
xpcMain.handle('harness/whoCalled', async () => {
  const caller = getXpcCaller();
  return {
    type: caller ? caller.type : null,
    mainFrame: win ? isMainFrameCaller(caller, win.webContents) : false,
    url: caller && caller.type === 'renderer' ? caller.url : null,
  };
});
xpcMain.handle('harness/whoCalledFromMain', async () => xpcMain.send('harness/whoCalled'));

/** T14–T17 (1.4.0): main's direct-port counters. This call itself is counted in relayed. */
xpcMain.handle('harness/stats', async () => xpcCenter.getStats());

/**
 * T18 (1.4.1): fork `runs` utility processes one after another; each posts `count` calls to harness/stormHit and exits.
 * A hit counts as late when it starts after this file's own 'exit' listener has run — that listener is added after
 * createUtilityProcess's, so "late" means "after the library has seen the exit".
 */
const storm = { exited: new Set(), before: 0, late: 0 };
xpcMain.handle('harness/stormHit', async payload => {
  if (storm.exited.has(payload.params?.run)) storm.late++;
  else storm.before++;
  return null;
});
xpcMain.handle('harness/exitStorm', async payload => {
  const runs = payload.params?.runs ?? 20;
  const count = payload.params?.count ?? 100;
  // Block main's event loop right after each fork, so the child's calls and its 'exit' queue up together — the
  // condition under which a 1.4.0 main ran calls after the exit (busy main process, agent-host evaluation PD14).
  const blockMs = payload.params?.blockMs ?? 0;
  storm.exited.clear();
  storm.before = 0;
  storm.late = 0;
  const perRun = [];
  for (let run = 0; run < runs; run++) {
    const startBefore = storm.before;
    const startLate = storm.late;
    const handle = createUtilityProcess({
      modulePath: path.join(__dirname, 'utility.js'),
      args: [`--name=S${run}`, '--exit-storm', `--count=${count}`, `--run=${run}`],
      serviceName: `xpc-harness-storm-${run}`,
    });
    const exited = new Promise(resolve => {
      handle.child.on('exit', exitCode => {
        storm.exited.add(run);
        resolve(exitCode);
      });
    });
    const until = Date.now() + blockMs;
    while (Date.now() < until) {
      /* busy main process */
    }
    const code = await exited;
    // Anything still queued for main from that process would be delivered in this window.
    await new Promise(resolve => setTimeout(resolve, 150));
    let killThrew = false;
    try {
      handle.kill(); // the consumer pattern: kill() after exit must be a no-op
    } catch (_e) {
      killThrew = true;
    }
    perRun.push({ code, before: storm.before - startBefore, late: storm.late - startLate, killThrew });
  }
  emit('main', `exit storm: ${runs} runs, ${storm.before} calls handled before exit, ${storm.late} after`);
  return { runs, count, before: storm.before, late: storm.late, perRun };
});

/** T21 (1.4.2): main calls utility A's slow handler; the page learns the task id and tries to settle it itself. */
const slowCall = { id: null, result: null };
xpcMain.handle('harness/reportSlowId', async payload => {
  slowCall.id = payload.params ?? null;
  return null;
});
xpcMain.handle('harness/startSlow', async () => {
  slowCall.id = null;
  slowCall.result = xpcMain.send('utility/A/slow');
  return true;
});
xpcMain.handle('harness/slowId', async () => slowCall.id);
xpcMain.handle('harness/slowResult', async () => slowCall.result);

/** T12: fork a utility process that owns no handlers and only broadcasts. */
xpcMain.handle('harness/forkC', async () => {
  if (utilC) {
    emit('main', 'utility C already forked');
    return { forked: false };
  }
  utilC = forkUtility('C', ['--broadcast-only']);
  return { forked: true };
});

xpcMain.subscribe('bus/ping', payload => {
  const from = payload.params?.from ?? null;
  mainReceipts.push(from);
  emit('main', `received bus/ping from ${from}`);
});

/** The renderer reports readiness here; in --auto this kicks off the run. */
xpcMain.handle('harness/ready', async () => {
  emit('main', 'renderer ready');
  if (AUTO) {
    // Let the utility processes finish registering before the first case.
    setTimeout(runAuto, 400);
  }
  return { auto: AUTO };
});

// ---------------------------------------------------------------- process setup

const forkUtility = (name, extraArgs = []) => {
  const handle = createUtilityProcess({
    modulePath: path.join(__dirname, 'utility.js'),
    args: [`--name=${name}`, ...extraArgs],
    serviceName: `xpc-harness-${name}`,
  });

  // R6's explicit requirement: utility output is surfaced through the main
  // process via the piped child streams, not over an XPC channel.
  const pipe = (stream, suffix) => {
    stream?.on('data', chunk => {
      for (const raw of chunk.toString().split('\n')) {
        const line = raw.trimEnd();
        if (line) emit(`utility-${name}`, `${line}${suffix}`);
      }
    });
  };
  pipe(handle.child.stdout, '');
  pipe(handle.child.stderr, '  (stderr)');

  handle.child.on('exit', code => emit('main', `utility ${name} exited, code ${code}`));
  emit('main', `forked utility ${name}`);
  return handle;
};

const createWindow = () => {
  win = new BrowserWindow({
    width: 1180,
    height: 840,
    minWidth: 800,
    minHeight: 600,
    show: !AUTO,
    title: 'electron-xpc harness',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false, // preload must require() the built bundle
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
};

// -------------------------------------------------------------------- auto mode

const printTable = results => {
  console.log('\n=== electron-xpc utility XPC matrix ===');
  if (!Array.isArray(results)) {
    console.log('FAIL  the renderer returned no results');
    return false;
  }
  for (const r of results) {
    const flag = r.pass ? 'PASS' : 'FAIL';
    console.log(`${flag}  ${String(r.id).padEnd(4)}${String(r.title).padEnd(36)}${r.detail ?? ''}`);
  }
  const failed = results.filter(r => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    console.log(`failed: ${failed.map(r => r.id).join(', ')}`);
  }
  return failed.length === 0 && results.length > 0;
};

const runAuto = async () => {
  let ok = false;
  try {
    ok = printTable(await xpcMain.send('harness/runAll'));
  } catch (error) {
    console.error('auto run threw', error);
  }
  app.exit(ok ? 0 : 1);
};

// ------------------------------------------------------------------------- boot

/** --storm runs only the T18 exit storm, without a window, prints its JSON and exits (args --runs= --count= --block=). */
const STORM = process.argv.includes('--storm');
const argOf = (name, fallback) => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? Number(hit.slice(name.length + 3)) : fallback;
};

app.whenReady().then(async () => {
  if (STORM) {
    xpcCenter.init();
    const r = await xpcMain.send('harness/exitStorm', { runs: argOf('runs', 20), count: argOf('count', 100), blockMs: argOf('block', 0) });
    console.log('STORM ' + JSON.stringify({ runs: r.runs, count: r.count, before: r.before, late: r.late, lateRuns: r.perRun.filter(p => p.late > 0).length, killThrew: r.perRun.filter(p => p.killThrew).length }));
    app.exit(r.late === 0 ? 0 : 1);
    return;
  }
  xpcCenter.init();
  emit('main', `xpcCenter ready${AUTO ? ' (auto mode)' : ''}`);

  utilA = forkUtility('A');
  utilB = forkUtility('B');

  createWindow();
});

app.on('window-all-closed', () => {
  app.quit();
});
