// Negative controls for the direct-port tests: copy dist/, break it one way, run the test file that must catch that
// break, and expect it to fail. A mutant that survives means the test cannot see the defect it is meant to guard.
//   node test/support/mutants.mjs            # all
//   node test/support/mutants.mjs M3 M7      # some
// Needs a fresh `yarn build`. Each run is one `node --test` process on one file, with the required flags.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLIENT = ['preload', 'utilityProcess'];

const MUTANTS = [
  { id: 'M1', what: 'switch to direct while a call is pending through main', in: CLIENT, from: '!this.viaMain.has(handleName)', to: 'true', test: 'directPort' },
  { id: 'M2', what: 'an owner that lost the name still runs the direct call (no miss)', in: CLIENT, from: 'this.serving.has(data.handleName) ?', to: 'true ?', test: 'directPort' },
  { id: 'M3', what: 'peer leaves: pending direct calls are not settled', in: CLIENT, from: 'call?.resolve(null)', to: 'void call', test: 'directPort' },
  { id: 'M4', what: 'pair key not sorted: two ports when both sides call first', in: ['main'], from: 'a < b ? `${a}|${b}` : `${b}|${a}`', to: '`${a}|${b}`', test: 'directPort' },
  { id: 'M5', what: 'preload re-registers its 3 channels on every handle()', in: ['preload'], from: 'directClient.serve(handleName, directHere);', to: 'directClient.serve(handleName, directHere); directListenersSetup = false; setupDirectPorts();', test: 'directPort' },
  { id: 'M6', what: 'overwrite does not withdraw the callers\' routes', in: ['main'], from: 'if (holder !== ownerKey) this.postToPeer(holder, XPC_ROUTE, { handleName, peer: null });', to: '', test: 'directPort' },
  { id: 'M7', what: 'a reload (new session) does not end the old page', in: ['main'], from: 'if (previous !== void 0) this.peerLeft(previous);', to: '', test: 'directPort' },
  { id: 'M8', what: 'main ignores `skip`: direct subscribers receive twice', in: ['main'], from: 'if (key !== void 0 && skipped.has(key)) continue;', to: '', test: 'directBroadcast' },
  { id: 'M9', what: 'two listeners on a direct utility port', in: ['utilityProcess'], from: 'port.on("message", (event) => onData(event?.data));', to: 'port.on("message", (event) => onData(event?.data)); port.on("message", () => undefined);', test: 'directPort' },
  { id: 'M10', what: 'a non-direct register carries a `direct` field (wire change)', in: ['preload'], from: 'directHere ? { handleName, direct: true } : { handleName }', to: '{ handleName, direct: directHere }', test: 'wireCompat' },
  { id: 'M11', what: 'main accepts a hello from a subframe', in: ['main'], from: 'if (!isMainFrameEvent(event)) return;', to: '', test: 'directPort' },
  { id: 'M12', what: 'a peer leaving drops every port, not only its own', in: CLIENT, from: 'this.ports.delete(peer);', to: 'this.ports.clear();', test: 'directScenarios' },
  { id: 'M13', what: 'a miss resolves null instead of re-sending through main', in: CLIENT, from: 'call.resolve(this.sendCounted(call.handleName, call.params));', to: 'call.resolve(null);', test: 'directPort' },
  { id: 'M14', what: 'an open stream ignores the "audience changed" hint', in: CLIENT, from: 'if (stream) void this.refresh(stream);', to: '', test: 'directBroadcast' },
  // added after review 1 (docs/plan/reviews/xpc-012-1.md)
  { id: 'M15', what: 'a utility never starts a direct port it receives', in: ['utilityProcess'], from: 'port.start?.();', to: '', test: 'directPort' },
  { id: 'M16', what: 'a renderer crash does not end its session', in: ['main'], from: 'contents.on("render-process-gone", leave);', to: '', test: 'directPort' },
  { id: 'M17', what: 'main\'s serve confirm is ignored: a late stop leaves the name unserved', in: CLIENT, from: 'if (this.declared.has(handleName)) this.serving.add(handleName);', to: '', test: 'directPort' },
  { id: 'M18', what: 'the same owner registering again does not give routes back', in: ['main'], from: 'for (const holder of holders) this.postToPeer(holder, XPC_ROUTE, { handleName, peer: ownerKey });', to: '', test: 'directPort' },
  { id: 'M19', what: 'a failed port hand-off leaves the other side holding its end', in: ['main'], from: 'if (sentB) this.postToPeer(b, XPC_PEER_GONE, { peer: a });', to: '', test: 'directPort' },
  { id: 'M20', what: 'with direct off, stream control calls are counted as relayed', in: ['main'], from: 'return this.directEnabled ? this.streamControl(caller, handleName, params) : null;', to: 'this.relayed++; return this.directEnabled ? this.streamControl(caller, handleName, params) : null;', test: 'directPort' },
  { id: 'M21', what: 'a sandboxed subframe counts as the main frame', in: ['preload'], from: 'return top === void 0 || top === null || top === globalThis;', to: 'return true;', test: 'directPort' },
  // added in 1.4.1 (docs/issues/utility-exit-leaves-port-open.md)
  { id: 'M22', what: 'exit only unregisters, as in 1.4.0 (port stays open)', in: ['main'], from: 'child.on("exit", shutdown);', to: 'child.on("exit", () => xpcCenter.unregisterPort(portId));', test: 'utilityExit' },
  { id: 'M23', what: 'exit closes the port but the listener does not drop late messages', in: ['main'], from: '  port2.on("message", async (event) => {\n    if (gone) return;', to: '  port2.on("message", async (event) => {', test: 'utilityExit' },
  { id: 'M24', what: 'a call running at exit still posts its result to the closed port', in: ['main'], from: '      if (gone) return;\n      port2.postMessage({', to: '      port2.postMessage({', test: 'utilityExit' },
  { id: 'M25', what: 'shutdown is not idempotent (second exit or kill closes again)', in: ['main'], from: '    if (gone) return;\n    gone = true;', to: '    gone = true;', test: 'utilityExit' },
  { id: 'M26', what: 'kill() lets child.kill() throw after exit', in: ['main'], from: '    try {\n      return child.kill();\n    } catch (_e) {\n      return false;\n    }', to: '    return child.kill();', test: 'utilityExit' },
  // added in 1.4.2 (docs/issues/renderer-isolation.md)
  { id: 'M27', what: '#1 a page may take over a main- or utility-owned name again', in: ['main'], from: 'if (existing != null && (existing.type === "main" || existing.type === "port")) {', to: 'if (false) {', test: 'rendererIsolation' },
  { id: 'M28', what: '#1 a live utility may take over another utility\'s name', in: ['main'], from: 'if (existing != null && existing.type === "port" && existing.id !== portId && this.port2Map.has(existing.id)) {', to: 'if (false) {', test: 'rendererIsolation' },
  { id: 'M29', what: '#2 main does not enforce mainOnly', in: ['main'], from: 'if (caller.type !== "main" && this.mainOnlyNames.get(handleName) === entry.id) {', to: 'if (false) {', test: 'rendererIsolation' },
  { id: 'M30', what: '#2 the utility does not enforce mainOnly', in: ['utilityProcess'], from: 'const refused = this.mainOnly.has(handleName) && caller !== void 0 && caller.type !== "main";', to: 'const refused = false;', test: 'rendererIsolation' },
  { id: 'M31', what: '#2 main sends no caller with a forward', in: ['main'], from: 'caller: wireCaller(caller)', to: 'caller: void 0', test: 'rendererIsolation' },
  { id: 'M32', what: '#2 a direct call runs without its caller', in: ['utilityProcess'], from: 'runHandler: (handler, payload, peer) => callerStorage.run(callerFromPeer(peer), () => handler(payload)),', to: '', test: 'rendererIsolation' },
  { id: 'M33', what: '#2 mainOnly may still be declared direct', in: ['utilityProcess'], from: 'let direct = options?.direct === true && !mainOnly;', to: 'let direct = options?.direct === true;', test: 'rendererIsolation' },
  { id: 'M34', what: '#3 any page may settle a task forwarded to a page', in: ['main'], from: 'if (task && task.targetWebContentsId !== void 0 && task.targetWebContentsId === event.sender?.id) {', to: 'if (task) {', test: 'rendererIsolation' },
  { id: 'M35', what: '#3 any utility may settle a task forwarded to a utility', in: ['main'], from: 'if (task && (portId === void 0 || task.targetPortId === portId)) {', to: 'if (task) {', test: 'rendererIsolation' },
  { id: 'M36', what: '#3 forwards to a page record no target, so no finish settles them (not even the target\'s own)', in: ['main'], from: 'task.targetWebContentsId = entry.id;', to: '', test: 'rendererIsolation' },
  { id: 'M37', what: '#2 main may give a mainOnly name a direct route', in: ['main'], from: 'this.claim(handleName, key, direct && !mainOnly && key !== null);', to: 'this.claim(handleName, key, direct && key !== null);', test: 'rendererIsolation' },
  { id: 'M38', what: '#1 a refused utility never takes the name when the owner leaves', in: ['main'], from: 'const next = waiting?.pop();', to: 'const next = void 0;', test: 'rendererIsolation' },
  { id: 'M39', what: '#1 a waiting claim outlives its utility', in: ['main'], from: 'const kept = waiting.filter((claim) => claim.portId !== portId && this.port2Map.has(claim.portId));', to: 'const kept = waiting;', test: 'rendererIsolation' },
];

const only = new Set(process.argv.slice(2));
const run = (testName, dist) => {
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-isolation=none', '--test-timeout=20000', '--test-force-exit', `test/${testName}.test.mjs`],
    { cwd: root, env: { ...process.env, XPC_DIST: dist }, encoding: 'utf8', timeout: 120000 }
  );
  const failed = [...result.stdout.matchAll(/^✖ (.+?) \(\d/gm)].map((m) => m[1]);
  return { code: result.status, failed: [...new Set(failed)] };
};

const base = path.join(root, 'dist');
// Copies live under node_modules so the bundles still resolve @rig-lib/semaphore; removed after each run.
const scratch = path.join(root, 'node_modules', '.cache', 'xpc-mutants');
mkdirSync(scratch, { recursive: true });
const copyDist = (id) => {
  const dir = mkdtempSync(path.join(scratch, `${id}-`));
  cpSync(base, dir, { recursive: true });
  return dir;
};

// Control: an unmutated copy must pass every file, or a "killed" mutant proves nothing.
const files = [...new Set(MUTANTS.map((m) => m.test))];
const control = copyDist('control');
try {
  for (const file of files) {
    const { code, failed } = run(file, control);
    console.log(`${code === 0 ? 'CONTROL ok  ' : 'CONTROL FAIL'} ${file}.test.mjs exit ${code}${failed.length ? `; failing: ${failed.join(' | ')}` : ''}`);
    if (code !== 0) {
      process.exitCode = 1;
      throw new Error('the unmutated copy fails; fix that before reading mutant results');
    }
  }
} finally {
  rmSync(control, { recursive: true, force: true });
}

let survived = 0;
for (const mutant of MUTANTS) {
  if (only.size > 0 && !only.has(mutant.id)) continue;
  const dir = copyDist(mutant.id);
  try {
    for (const layer of mutant.in) {
      const file = path.join(dir, layer, 'index.js');
      const source = readFileSync(file, 'utf8');
      const hits = source.split(mutant.from).length - 1;
      if (hits !== 1) throw new Error(`${mutant.id}: expected 1 match in ${layer}, found ${hits}`);
      writeFileSync(file, source.replace(mutant.from, mutant.to));
    }
    const { code, failed } = run(mutant.test, dir);
    const killed = code !== 0;
    if (!killed) survived++;
    console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${mutant.id.padEnd(4)} ${mutant.what}`);
    console.log(`         ${mutant.test}.test.mjs exit ${code}; failing: ${failed.length ? failed.join(' | ') : '—'}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(survived === 0 ? '\nall mutants killed' : `\n${survived} mutant(s) survived`);
process.exitCode = survived === 0 ? 0 : 1;
