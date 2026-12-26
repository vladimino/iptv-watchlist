// AIR-946: numbered 0100, the partial index of the drain's occupancy stream on catalog_enrichment_state, and the plan of the pick that needs it.
// Offline scratch sqlite only. Number 0100 assigned by the Product Owner on 24 Dec 2026. Assignment is not an apply GO. Not applied.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import * as D from '../src/catalog-enrichment-drain.js';
import {OCCUPANCY_PART_WHERE, readMonitorFacts} from '../src/catalog-enrichment-store.js';

const INDEX = 'catalog_enrichment_state_occupancy';
const M100 = fs.readFileSync('migrations/0100_catalog_enrichment_state_occupancy.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> '${INDEX}' ORDER BY name`);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

assert.equal(Op.filePinned(Op.V99_MANIFEST[0], Buffer.from(M100)), true);
const statements = migrationStatements(M100);
assert.equal(statements.length, 3);
assert.match(statements[0], /^INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
assert.equal(statements[1], `CREATE INDEX ${INDEX} ON catalog_enrichment_state (cohort, COALESCE(retry_at, ''), due_since, film_id, part, source, slot) WHERE ${OCCUPANCY_PART_WHERE.replaceAll('s.', '').replaceAll('=', ' = ')}`,
  'the index predicate is the text of the runtime predicate');
assert.match(statements[2], /SET version = 100[\s\S]*WHERE id = 1 AND version = 99$/);

// The predecessor holds state rows of the occupancy stream and rows just outside it.
const NOW = '2026-12-24T12:00:00.000Z';
const populated = migrated(99);
sql(populated, 'CREATE TABLE film_removed (film_id TEXT)'); // ADR 0311: production has the view over this prefix
const row = (film, {part = 'credits', status = 'complete_with_gaps', reason = 'credits_other_namespace', held = 0, cohort = 'live', due = NOW, retry = null} = {}) =>
  `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${film}',2,NULL,'${film}','${NOW}');
INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,held,due_since,retry_at,updated_at,plan_epoch) VALUES ('${film}','${part}','tmdb',0,'${status}',${reason === null ? 'NULL' : `'${reason}'`},'${cohort}',${held},'${due}',${retry === null ? 'NULL' : `'${retry}'`},'${NOW}',0);\n`;
exec(populated, `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${NOW}','owner');
UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1;
` + row('film:a', {due: '2026-12-20T00:00:00.000Z'}) + row('film:b', {cohort: 'history', due: '2026-12-21T00:00:00.000Z'})
  + row('film:future', {retry: '2027-01-01T00:00:00.000Z'}) + row('film:held', {held: 1}) + row('film:done', {status: 'complete', reason: null})
  + row('film:other', {reason: null}) + row('film:loc', {part: 'localization'}) + row('film:due', {status: 'due', reason: null})
  + 'DELETE FROM enrichment_signal;');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M100).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(98)), 'version 98');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 100 already', 'UPDATE schema_contract SET version=100 WHERE id=1;'],
  ['index already', `CREATE INDEX ${INDEX} ON catalog_enrichment_state (cohort);`],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['incomplete 0099', 'DROP INDEX notification_feed;'],
  ['0099 table missing', 'DROP TABLE notification_pass;'],
  ['0098 index missing', 'DROP INDEX person_key_claim_by_person;'],
]) { const file = copyOf(populated); exec(file, statement); refuse(file, label); }

const full = copyOf(populated);
const before = {objects: objects(full), rows: sql(full, 'SELECT * FROM catalog_enrichment_state ORDER BY film_id')};
exec(full, M100);
assert.equal(version(full), 100);
assert.deepEqual(objects(full), before.objects, 'no other object changed');
assert.deepEqual(sql(full, 'SELECT * FROM catalog_enrichment_state ORDER BY film_id'), before.rows, 'every state row is preserved');
assert.equal(sql(full, 'PRAGMA integrity_check')[0].integrity_check, 'ok');
refuse(copyOf(full), 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=99 WHERE id=1;').status, 0, 'no downgrade');

// The statements the drain and the Monitor actually send, recorded, with their results, before and after the index.
async function observe(file) {
  const db = d1Standin(file), seen = [];
  const env = {DB: {...db, prepare: text => { seen.push(text); return db.prepare(text); }}};
  const due = await D.dueFilms(env, {now: NOW, universal: true, occurrences: {state: 'absent'}});
  const monitor = await readMonitorFacts(env, {now: Date.parse(NOW)});
  const occupancy = seen.filter(text => /ORDER BY r\.ra/.test(text) && text.includes(OCCUPANCY_PART_WHERE));
  const counts = seen.filter(text => text.startsWith('SELECT COUNT(DISTINCT film_id) AS films,MIN(due_since)') && text.includes(OCCUPANCY_PART_WHERE));
  return {due, monitor, occupancy, counts};
}
const planOf = (file, text) => { const r = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + text + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const without = await observe(copyOf(populated)), withIndex = await observe(copyOf(full));
assert.deepEqual(withIndex.due, without.due, 'the pick returns the same Films in the same order');
assert.deepEqual(withIndex.monitor, without.monitor, 'the Monitor counts are unchanged');
const picked = [...withIndex.due.live, ...withIndex.due.background].map(item => item.filmId);
assert.ok(picked.includes('film:a') && picked.includes('film:b'), 'the occupancy rows are picked');
assert.ok(!picked.includes('film:future') && !picked.includes('film:held'));
assert.equal(withIndex.occupancy.length, 2, 'one occupancy statement per cohort');
for (const text of withIndex.occupancy) {
  const plan = planOf(full, text);
  assert.match(plan, new RegExp('SEARCH s USING INDEX ' + INDEX), plan);
  assert.doesNotMatch(plan, /SCAN s\b/, plan);
  assert.doesNotMatch(planOf(populated, text), new RegExp(INDEX));
}
assert.equal(withIndex.counts.length, 1);
assert.match(planOf(full, withIndex.counts[0]), new RegExp(INDEX), 'the Monitor count reads the same partial index');

console.log('migration 0100 occupancy index: refusals, rows preserved, no downgrade, the real pick uses the index with unchanged results');
