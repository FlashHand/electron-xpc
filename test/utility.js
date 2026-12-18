// Utility process under test.
// A real consumer writes: require('electron-xpc/utilityProcess')
const { xpcUtilityProcess, getXpcCaller } = require('../dist/utilityProcess/index.js');

const readArg = (prefix, fallback) => {
  const hit = process.argv.find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
};

const NAME = readArg('--name=', '?');
const BROADCAST_ONLY = process.argv.includes('--broadcast-only');
const EXIT_STORM = process.argv.includes('--exit-storm');

if (EXIT_STORM) {
  // T18 (1.4.1): as soon as the port is live, post many calls to main without waiting, then die. Main must run none of
  // them after it has seen this process's 'exit' event.
  const count = Number(readArg('--count=', '100'));
  const run = Number(readArg('--run=', '0'));
  process.parentPort.on('message', event => {
    if (event.data?.type !== 'xpc:init') return;
    // The library's own init listener was added first, so the port is live here.
    for (let i = 0; i < count; i++) void xpcUtilityProcess.send('harness/stormHit', { run, i });
    process.exit(1);
  });
}

// Plain messages — main tags each line with [utility-<NAME>] when it relays
// stdout, so prefixing here would double-tag.
const log = (...parts) => console.log(parts.join(' '));

/** Broadcasts received by this process, drained by the harness per case. */
const receipts = [];

xpcUtilityProcess.subscribe('bus/ping', payload => {
  const from = payload.params?.from ?? null;
  receipts.push(from);
  log('received bus/ping from', from);
});

if (EXIT_STORM) {
  // nothing else: this process only posts and dies
} else if (BROADCAST_ONLY) {
  // T12: this process owns ZERO handlers. Its only identity in the router is
  // its fork-time portId, which is exactly what the case proves.
  //
  // broadcast() throws until the MessagePort arrives, and the API exposes no
  // readiness signal, so retry within a bounded window.
  const attempt = (n = 0) => {
    try {
      xpcUtilityProcess.broadcast('bus/ping', { from: `utility-${NAME}` });
      log('broadcast bus/ping (owns no handlers)');
    } catch (_e) {
      if (n >= 50) {
        log('ERROR: MessagePort never initialized after 50 attempts');
        return;
      }
      setTimeout(() => attempt(n + 1), 20);
    }
  };
  attempt();
  log(`ready (broadcast-only, subscribes only)`);
} else {
  // Handlers may be registered before the port arrives; they are queued.
  xpcUtilityProcess.handle(`utility/${NAME}/echo`, async payload => {
    log('echo hit', JSON.stringify(payload.params ?? null));
    return { from: NAME, echoed: payload.params ?? null };
  });

  // T1-T4 driver: make THIS process the sender, so the case exercises the
  // utility egress path rather than main's or the renderer's.
  xpcUtilityProcess.handle(`utility/${NAME}/callOut`, async payload => {
    const target = payload.params?.target;
    log('send →', target);
    const ret = await xpcUtilityProcess.send(target, { from: `utility-${NAME}` });
    log('ret =', JSON.stringify(ret));
    return { target, ret };
  });

  // T7 driver.
  xpcUtilityProcess.handle(`utility/${NAME}/doBroadcast`, async () => {
    log('broadcast bus/ping');
    xpcUtilityProcess.broadcast('bus/ping', { from: `utility-${NAME}` });
    return { ok: true };
  });

  // T14 / T15 (1.4.0): a direct handler — reached over a direct port after the first call.
  xpcUtilityProcess.handle(`utility/${NAME}/directEcho`, async payload => ({ from: NAME, echoed: payload.params ?? null }), { direct: true });

  // T16 (1.4.0): stream 1..n to every subscriber of harness/stream, then close.
  xpcUtilityProcess.handle(`utility/${NAME}/stream`, async payload => {
    const stream = await xpcUtilityProcess.openBroadcast('harness/stream');
    const n = payload.params?.n ?? 50;
    for (let i = 1; i <= n; i++) stream.send({ i });
    stream.close();
    return { sent: n };
  });

  // T20 (1.4.2): who called this handler, and a handler only main may call.
  xpcUtilityProcess.handle(`utility/${NAME}/whoCalled`, async () => getXpcCaller() ?? null);
  xpcUtilityProcess.handle(`utility/${NAME}/admin`, async () => 'admin-ok', { mainOnly: true });

  // T21 (1.4.2): tell main the id of the task main forwarded here, then answer after a while.
  xpcUtilityProcess.handle(`utility/${NAME}/slow`, async payload => {
    void xpcUtilityProcess.send('harness/reportSlowId', payload.id);
    await new Promise(resolve => setTimeout(resolve, 400));
    return 'real';
  });

  xpcUtilityProcess.handle(`utility/${NAME}/receipts`, async () => {
    const drained = receipts.slice();
    receipts.length = 0;
    return drained;
  });

  log('ready');
}
