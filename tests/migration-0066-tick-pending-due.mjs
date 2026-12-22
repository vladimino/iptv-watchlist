import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-737 slice (a): migration 0066, the one partial expression index that made the owed per-tick delivery indexed. Offline scratch sqlite only: refusals and an additive, inert apply.
// AIR-927: the delivery that searched this index is retired, so the Worker query and its plan are no longer pinned here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const M66 = fs.readFileSync('migrations/0066_catalog_enrichment_tick_pending_due.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

const v65 = migrated(65);
assert.equal(version(v65), 65);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M66).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(64)), 'version 64');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing tick table', 'DROP TABLE catalog_enrichment_tick;'],
  ['index name taken', 'CREATE INDEX catalog_enrichment_tick_pending_due ON catalog_enrichment_tick (tick_id);'],
  ['version 66 already', 'UPDATE schema_contract SET version=66 WHERE id=1;'],
]) { const file = copyOf(v65); exec(file, statement); refuse(file, label); }

// An additive, inert apply: one new index, no row changes, the version moves to 66 and never goes down.
const full = copyOf(v65);
const before = names(v65);
const ticks = sql(full, 'SELECT COUNT(*) AS n FROM catalog_enrichment_tick');
exec(full, M66);
assert.equal(version(full), 66);
assert.deepEqual(names(full).filter(n => !before.includes(n)), ['catalog_enrichment_tick_pending_due']);
assert.deepEqual(before.filter(n => !names(full).includes(n)), [], 'nothing removed');
assert.deepEqual(sql(full, 'SELECT COUNT(*) AS n FROM catalog_enrichment_tick'), ticks, 'no tick row changes');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=65 WHERE id=1;').status, 0, 'no downgrade');
refuse(copyOf(full), 'second apply');

// AIR-927: the Worker no longer reads this index (the per-tick delivery that searched it is retired), so the Worker query and its plan are no longer pinned here. The migration is history that may already be applied; the
// index stays as an unused, additive object until a separate, owner-approved retirement of the schema object.
console.log('migration 0066 tick pending due: refusals and inert additive apply');
