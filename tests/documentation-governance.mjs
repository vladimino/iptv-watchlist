import assert from 'node:assert/strict';
import { checkDocumentation } from '../scripts/check-documentation-governance.mjs';

const base = 'Documentation impact: none - isolated internal refactoring only\nArchitecture impact: none - no responsibilities or contracts changed\nResearch evidence: no';
function verify(files, patches, body=base) { return checkDocumentation({files, patches, body}); }

assert.deepEqual(verify(['src/format.js'], {'src/format.js': '+const value = 4;'}), []);
assert.match(verify([], {}, '' ).join(' '), /Documentation impact/);
assert.match(verify([], {}, 'Documentation impact: none\nArchitecture impact: none\nResearch evidence: no').join(' '), /requires a concrete reason/);
// A label left empty (as the PR template ships it) is missing, not filled with the following line.
assert.match(verify([], {}, 'Documentation impact:\nArchitecture impact: none - no contracts changed\nResearch evidence: no').join(' '), /must contain "Documentation impact/);
assert.match(verify([], {}, 'Documentation impact: docs/reference/api/mcp.md\nArchitecture impact:\nResearch evidence: no').join(' '), /must declare "Architecture impact/);
assert.match(verify([], {}, 'Documentation impact: docs/reference/api/mcp.md\nArchitecture impact: none - no contracts changed\nResearch evidence:').join(' '), /must declare "Research evidence/);
// A stale unreasoned `none` above a later well-formed declaration does not hide that declaration.
const staleNone = 'Documentation impact: docs/runbooks/diary-bridge-unified-admission.md\nArchitecture impact: none (acceptance-only disposition, no runtime or topology changes).\nArchitecture impact: none - acceptance-only disposition of an already accepted record\nResearch evidence: no';
assert.deepEqual(verify(['docs/runbooks/diary-bridge-unified-admission.md'], {}, staleNone), []);
const staleThenChanged = 'Documentation impact: docs/adr/0020.md\nArchitecture impact: none (no reason form)\nArchitecture impact: changed\nResearch evidence: no';
assert.match(verify(['src/worker.js'], {}, staleThenChanged).join(' '), /docs\/adr/);
// The template's guidance comment mentions the labels mid-line; only standalone lines count.
assert.match(verify([], {}, '<!-- fill Documentation impact: paths -->\n- Architecture impact: `changed` or `none - reason`\nResearch evidence: no').join(' '), /must contain "Documentation impact/);
assert.match(verify(['src/discovery.js'], {'src/discovery.js': '+const mode = env.LIFECYCLE_LOCALIZATION;'}).join(' '), /feature-flags/);
assert.deepEqual(verify(['src/discovery.js','docs/reference/feature-flags.md'], {'src/discovery.js': '+const mode = env.LIFECYCLE_LOCALIZATION;'}), []);
assert.deepEqual(verify(['tests/scorer.mjs'], {'tests/scorer.mjs': '+env.LIFECYCLE_LOCALIZATION = "on";'}), []);
assert.deepEqual(verify(['src/discovery.js'], {'src/discovery.js': ' const mode = env.LIFECYCLE_LOCALIZATION;'}), []);
assert.deepEqual(verify(['src/discovery.js'], {'src/discovery.js': '-function candidateDiscoveryMode(env){return env.CANDIDATE_DISCOVERY;}'}), [], 'a removed unregistered flag name does not force the flag page');
assert.match(verify(['src/discovery.js'], {'src/discovery.js': "+const on = env.CATALOG_POSTER_HYDRATION==='on';"}).join(' '), /feature-flags/, 'the poster hydration flag is registered');
assert.match(verify(['src/logic.js'], {}, base.replace('Research evidence: no','Research evidence: yes')).join(' '), /docs\/evidence/);
assert.deepEqual(verify(['docs/evidence/example.md'],{},base.replace('Research evidence: no','Research evidence: yes')),[]);
const arch = 'Documentation impact: docs/adr/0020.md and diagrams\nArchitecture impact: changed - modify source of truth\nResearch evidence: no';
assert.match(verify(['src/worker.js'], {}, arch).join(' '), /docs\/adr/);
assert.match(verify(['docs/adr/0020.md'], {}, arch).join(' '), /docs\/architecture/);
assert.match(verify(['docs/adr/0020.md','docs/architecture/runtime-topology.md'], {}, arch).join(' '), /docs\/reference/);
assert.deepEqual(verify(['docs/adr/0020.md','docs/architecture/runtime-topology.md','docs/reference/api/mcp.md'], {}, arch), []);
console.log('documentation governance: fixtures passed');
