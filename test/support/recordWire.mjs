// Writes test/fixtures/wire-1.3.1.json from the released 1.3.1 bundles in test/fixtures/xpc-1.3.1.
// Run once: node test/support/recordWire.mjs
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DIST_131 } from './world.mjs';
import { runWireScenario } from './wireScenario.mjs';

const result = await runWireScenario({ mainDist: DIST_131, pageDist: DIST_131, utilityDist: DIST_131 });
const out = fileURLToPath(new URL('../fixtures/wire-1.3.1.json', import.meta.url));
writeFileSync(out, `${JSON.stringify({ wire: result.wire, rets: result.rets, got: result.got }, null, 1)}\n`);
console.log('wrote', out, Object.values(result.wire).reduce((n, list) => n + list.length, 0), 'messages');
