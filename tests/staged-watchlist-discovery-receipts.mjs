import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-743 / ADR 0232: the staged (unnumbered) Discovery receipts carrier on the actual active chain. Offline scratch sqlite only: the carrier is outside every chain reader,
// carries the held 0058/0059 bodies verbatim, applies additively and inertly on the current head (rows of watchlist_effect copied, wake `off`, no receipt, no watermark, the
// schema version unchanged), and gives the serving liveness read an addressed plan whose physical work does not grow with other films' history.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {readAckSchema} from '../src/watchlist-discovery-ack.js';
import {LIVENESS, LIVENESS_INDEXES, livenessIndexes} from '../src/watchlist-discovery-serving.js';

const FILE = 'migrations/staged/watchlist-discovery-receipts.sql';
const CARRIER = fs.readFileSync(FILE, 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-r' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const T = '2026-12-13T12:00:00.000Z';
const SHA = 'a'.repeat(64);

// Outside every chain reader: no number, no guard, no version raise.
assert.doesNotMatch(FILE.split('/').pop(), /^\d{4}_/);
const statements = CARRIER.split('\n').filter(line => !line.startsWith('--')).join('\n');
assert.doesNotMatch(statements, /schema_contract/, 'the carrier neither guards nor raises the schema version');

// The held bodies, verbatim: the wake of on-hold/0058 and the acknowledgement and watermark of on-hold/0059. Only the temporary rebuild name differs.
const held = name => fs.readFileSync('migrations/on-hold/' + fs.readdirSync('migrations/on-hold').find(file => file.startsWith(name)), 'utf8');
const block = (text, from, to) => { const i = text.indexOf(from); const j = text.indexOf(to, i); assert.ok(i >= 0 && j > i, from); return text.slice(i, j + to.length); };
for (const [text, from, to] of [
 [held('0058'), 'CREATE TRIGGER watchlist_effect_monotonic', 'END;'],
 [held('0058'), 'CREATE TABLE watchlist_discovery_wake', "RAISE(ABORT, 'watchlist_discovery_wake_delete');\nEND;"],
 [held('0059'), 'CREATE TABLE watchlist_discovery_ack', 'CREATE INDEX watchlist_discovery_ack_due ON watchlist_discovery_ack (state, due_at);'],
 [held('0059'), 'CREATE INDEX watchlist_effect_handoff', "RAISE(ABORT, 'watchlist_discovery_watermark_delete');\nEND;"],
]) assert.ok(CARRIER.includes(block(text, from, to)), 'held body carried verbatim: ' + from);
assert.ok(CARRIER.includes(block(held('0058'), 'CREATE TABLE watchlist_effect_v58', ') STRICT;').replace('watchlist_effect_v58', 'watchlist_effect_staged')), 'the rebuilt effect table is the held one');

// The current head, with Watchlist effect rows that the rebuild must carry over.
// The numbered 0076 file is the admission of this carrier. The carrier itself is still proven on the predecessor (version 75): it does not raise the version.
const head = migrated(75);
assert.equal(version(head), 75);
const snapshot = (id, v) => `INSERT INTO watchlist_staging (snapshot_id, attempt_id, expected_count, expected_sha256, started_at) VALUES ('${id}','a-${id}',0,'${SHA}','${T}');`
 + `INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version) VALUES ('${id}',${v},'scan','${T}','${T}',0,'${SHA}',${v - 1});`;
exec(head, 'PRAGMA foreign_keys=ON;' + snapshot('s1', 1) + snapshot('s2', 2)
 + `INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('s1','scan_facts','done','r1',1,'${T}'),('s1','membership','done',NULL,2,'${T}'),('s2','retention','pending',NULL,0,NULL);`);
const effects = file => JSON.stringify(sql(file, 'SELECT * FROM watchlist_effect ORDER BY snapshot_id, effect'));
const before = names(head), seen = effects(head);

const full = copyOf(head);
exec(full, 'PRAGMA foreign_keys=ON;' + CARRIER);
assert.equal(version(full), 75, 'the staged carrier does not raise the version; the numbered file does');
assert.deepEqual(names(full).filter(n => !before.includes(n)), [
 'watchlist_change_lid', 'watchlist_discovery_ack', 'watchlist_discovery_ack_due', 'watchlist_discovery_ack_forward', 'watchlist_discovery_ack_lid', 'watchlist_discovery_ack_no_delete',
 'watchlist_discovery_wake', 'watchlist_discovery_wake_forward', 'watchlist_discovery_wake_no_delete', 'watchlist_discovery_watermark', 'watchlist_discovery_watermark_forward',
 'watchlist_discovery_watermark_no_delete', 'watchlist_effect_handoff',
]);
assert.deepEqual(before.filter(n => !names(full).includes(n)), [], 'nothing removed');
assert.equal(effects(full), seen, 'every watchlist_effect row is copied unchanged');
assert.deepEqual(sql(full, 'SELECT id, mode, generation FROM watchlist_discovery_wake'), [{id: 1, mode: 'off', generation: 0}], 'capture stays off');
assert.equal(sql(full, 'SELECT COUNT(*) AS n FROM watchlist_discovery_ack')[0].n, 0);
assert.equal(sql(full, 'SELECT COUNT(*) AS n FROM watchlist_discovery_watermark')[0].n, 0);
assert.match(sql(full, "SELECT sql FROM sqlite_master WHERE name='watchlist_effect'")[0].sql, /discovery_handoff/);
assert.equal(sql(full, 'PRAGMA foreign_key_check').length, 0);
assert.notEqual(run(copyOf(full), CARRIER).status, 0, 'a second apply aborts');
assert.notEqual(run(copyOf(full), "UPDATE watchlist_effect SET status='pending', done_at=NULL WHERE snapshot_id='s1' AND effect='scan_facts';").status, 0, 'the monotonic trigger is recreated');

// The runtime probes see the installed capability; the serving readout sees both liveness indexes on their tables.
assert.deepEqual(await readAckSchema(d1Standin(full)), {ok: true, present: true});
assert.equal(livenessIndexes({results: sql(full, "SELECT name, tbl_name FROM sqlite_master WHERE type='index' AND name IN (" + Object.keys(LIVENESS_INDEXES).map(n => `'${n}'`).join(',') + ')')}), true);
assert.equal(livenessIndexes({results: [{name: 'watchlist_discovery_ack_lid', tbl_name: 'watchlist_discovery_ack'}]}), false, 'one index is not enough');
assert.equal(livenessIndexes({results: [{name: 'watchlist_discovery_ack_lid', tbl_name: 'watchlist_discovery_ack'}, {name: 'watchlist_change_lid', tbl_name: 'watchlist_member'}]}), false, 'an index on another table is not the liveness index');
assert.equal(livenessIndexes({}), null);

// Physical work of the liveness read. Candidates: w1@1 (live), new1@1 (superseded by its own v3 change and receipt), new1@3 (live). Other films' receipts and changes grow
// from none to 1,500 and then 16,500 receipts with 15,000 changes; the answer and the SQLite virtual machine steps of the statement stay the same.
const fixture = copyOf(full);
const member = (s, ord, lid) => `INSERT INTO watchlist_member (snapshot_id, ordinal, lid, title, url) VALUES ('${s}',${ord},'${lid}','t','https://letterboxd.com/film/${lid}/');`;
const change = (s, kind, lid, ord) => `INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) VALUES ('${s}','${kind}','${lid}',${kind === 'added' ? ord : 'NULL'},${kind === 'added' ? 'NULL' : ord});`;
const ack = (s, kind, lid, v, state = 'pending') => `INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, slot_key, committed_at, slot_status, programme_generation, state, due_at, reason, revision, updated_at) VALUES ('${s}','${kind}','${lid}',${v},'k','${T}','finished','g','${state}',${state === 'pending' ? `'${T}'` : 'NULL'},${state === 'pending' ? 'NULL' : "'superseded'"},1,'${T}');`;
exec(fixture, 'PRAGMA foreign_keys=ON;' + snapshot('s3', 3)
 + member('s1', 0, 'w1') + member('s1', 1, 'new1') + member('s2', 0, 'w1') + member('s3', 0, 'w1') + member('s3', 1, 'new1')
 + change('s1', 'added', 'w1', 0) + change('s1', 'added', 'new1', 1) + change('s2', 'removed', 'new1', 1) + change('s3', 'added', 'new1', 1)
 + ack('s1', 'added', 'w1', 1) + ack('s1', 'added', 'new1', 1) + ack('s3', 'added', 'new1', 3));
const candidates = JSON.stringify([{lid: 'w1', version: 1}, {lid: 'new1', version: 1}, {lid: 'new1', version: 3}]);
const bound = (() => { const values = [`'${candidates}'`, "'s3'", '3', "'s3'"]; let i = 0; return LIVENESS.replace(/\?/g, () => values[i++]); })();
const measure = file => {
 const out = exec(file, '.mode list\n.stats on\n' + bound + ';\n');
 const steps = Number(/Virtual Machine Steps:\s+(\d+)/.exec(out)?.[1]);
 const rows = out.split('\n').filter(line => /^[a-z0-9]+\|\d+\|[01]\|[01]$/.test(line)).sort();
 const fullscan = Number(/Fullscan Steps:\s+(\d+)/.exec(out)?.[1]);
 return {steps, rows, fullscan};
};
const small = measure(fixture);
assert.deepEqual(small.rows, ['new1|1|1|1', 'new1|3|0|1', 'w1|1|0|1'], 'new1@1 is superseded, w1@1 and new1@3 are live members');
const grow = (file, from, count, changes) => {
 let text = 'PRAGMA foreign_keys=ON;BEGIN;';
 text += `WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i+1 FROM n WHERE i<${from + count - 1}) INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, slot_key, committed_at, slot_status, programme_generation, state, due_at, reason, revision, updated_at) SELECT 'h'||i, 'added', 'other'||(i%500), 1+(i%3), 'k', '${T}', 'finished', 'g', 'cancelled', NULL, 'superseded', 1, '${T}' FROM n;`;
 for (let s = 0; s < changes / 75; s++) {
  const id = 'g' + from + '-' + s, v = 4 + s + Math.floor(from / 1000);
  text += snapshot(id, v);
  text += `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<74) INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) SELECT '${id}', 'added', 'other'||(${s}*75+i), i, NULL FROM n;`;
 }
 exec(file, text + 'COMMIT;');
};
const mid = copyOf(fixture);
grow(mid, 0, 1500, 0);
const midWork = measure(mid);
const large = copyOf(mid);
grow(large, 100000, 15000, 15000);
assert.equal(sql(large, 'SELECT COUNT(*) AS n FROM watchlist_discovery_ack')[0].n, 16503);
assert.equal(sql(large, "SELECT COUNT(*) AS n FROM watchlist_change WHERE lid LIKE 'other%'")[0].n, 15000);
const largeWork = measure(large);
assert.deepEqual(midWork.rows, small.rows);
assert.deepEqual(largeWork.rows, small.rows, 'the same answer on the grown history');
assert.equal(small.fullscan, 0, 'no full-scan step');
assert.equal(largeWork.fullscan, 0, 'no full-scan step on the grown history');
assert.equal(midWork.steps, small.steps, 'VM steps after 1,500 unrelated receipts: ' + small.steps + ' -> ' + midWork.steps);
assert.equal(largeWork.steps, small.steps, 'VM steps after 16,500 unrelated receipts and 15,000 unrelated changes: ' + small.steps + ' -> ' + largeWork.steps);
console.log('staged-watchlist-discovery-receipts: ok (liveness VM steps ' + small.steps + ' / ' + midWork.steps + ' / ' + largeWork.steps + ' at 3 / 1,503 / 16,503 receipts)');
