import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-916: the measured receipt writer suite (both measure_gate modes `off` and `require`, provenance mode and revision moves between reads and commit, exact settle, retry, lost response) re-run with the drain's operation scope (`env.gateReuse`) on every env,
// so the reused monotonic schema facts are proven against the existing provenance and measure_gate negatives.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
const r=spawnSync(process.execPath,['tests/film-enrichment-d3-measured-writer.mjs'],{env:{...process.env,GATE_REUSE:'1'},encoding:'utf8',maxBuffer:1<<26});
assert.equal(r.status,0,'film-enrichment-d3-measured-writer.mjs failed with the gate scope on:\n'+r.stdout+r.stderr);
console.log('film-enrichment D3 measured writer with gate reuse: OK');
