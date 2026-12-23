// AIR-1015 (ADR 0272 node N1): the staged Monitor control-state carrier (byte source of 0094) on the REAL migration chain before 0094. Offline scratch sqlite only.
// Additive and inert apply, the one seeded control row, a second apply refused, and the constraints of both tables.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const FILE = 'migrations/staged/monitor-control-state.sql';
const STAGED = fs.readFileSync(FILE, 'utf8');
const STATEMENTS = STAGED.replace(/^\s*--.*$/gm, '');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
const definitions = file => sql(file, "SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE 'monitor_%' ORDER BY name");
const contract = file => sql(file, 'SELECT * FROM schema_contract');
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-m' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

// Staged discipline: no version, no trigger, one seed write.
assert.doesNotMatch(STATEMENTS, /schema_contract|CREATE\s+TRIGGER|ALTER\s|DROP\s|UPDATE\s|DELETE\s/i);
assert.equal(STATEMENTS.match(/INSERT\s/gi).length, 1);
assert.deepEqual(fs.readdirSync('migrations').filter(n => /monitor.control/i.test(n.replace(/_/g, '-'))), ['0094_monitor_control_state.sql'], 'numbered once');

// Additive apply on the complete chain.
const chain = migrated(93);
const full = copyOf(chain);
exec(full, STAGED);
assert.deepEqual(names(full).filter(n => !names(chain).includes(n)), ['monitor_control', 'monitor_incident']);
assert.deepEqual(definitions(full), definitions(chain), 'no existing object changes');
assert.deepEqual(contract(full), contract(chain), 'the version does not move');

// The seed row: present, not imported, everything else empty or zero.
const [seed, ...more] = sql(full, 'SELECT * FROM monitor_control');
assert.equal(more.length, 0);
assert.deepEqual(Object.fromEntries(Object.entries(seed).filter(([, v]) => v !== null)), {id: 1, contract_version: 1, ratings_superseded: 0, cancelled_undelivered: 0, queue_sequence: 0});
assert.equal(seed.imported_at, null);
assert.equal(seed.import_source, null);
assert.equal(sql(full, 'SELECT COUNT(*) AS n FROM monitor_incident')[0].n, 0);

// A second apply fails closed and leaves the state as it was.
const twice = copyOf(full);
exec(twice, 'UPDATE monitor_control SET queue_sequence=7');
assert.notEqual(run(twice, STAGED).status, 0);
assert.deepEqual(sql(twice, 'SELECT id, queue_sequence FROM monitor_control'), [{id: 1, queue_sequence: 7}]);

const quote = v => v === null ? 'NULL' : typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
const check = (statement, accepted, label) => { const r = run(copyOf(full), statement); assert.equal(r.status === 0, accepted, label + (r.stderr ? ': ' + r.stderr : '')); };
const T = '2026-12-22T10:00:00.000Z';

// Control row.
const set = (assignment, accepted) => check('UPDATE monitor_control SET ' + assignment, accepted, assignment.slice(0, 80));
check('INSERT INTO monitor_control (id, contract_version, ratings_superseded, cancelled_undelivered, queue_sequence) VALUES (2,1,0,0,0)', false, 'no second row');
check('INSERT INTO monitor_control (id, contract_version, ratings_superseded, cancelled_undelivered, queue_sequence) VALUES (1,1,0,0,0)', false, 'no duplicate row');
set(`import_source='absent'`, true);
set(`import_source='etag', imported_at='${T}'`, true);
set(`imported_at='${T}'`, false);
set(`lease_token='t', lease_expires_at='${T}'`, true);
set(`lease_token='t'`, false);
set(`status_overall='healthy', status_streams='[{"stream":"epg","state":"healthy","issues":[]}]'`, true);
set(`status_overall='healthy'`, false);
set(`status_overall='needs_owner', status_streams='[]'`, false);
set(`status_overall='healthy', status_streams='{}'`, false);
set(`status_overall='healthy', status_streams='nope'`, false);
set(`status_overall='healthy', status_streams='${JSON.stringify(Array(17).fill(0))}'`, false);
set(`status_overall='healthy', status_streams='["${'x'.repeat(16000)}"]'`, false);
set(`producer_clock='{"closed":false}'`, true);
set(`producer_clock='[]'`, false);
set(`producer_clock='{"a":"${'x'.repeat(2000)}"}'`, false);
set(`prediction_progress_at='${T}', prediction_progress_basis='evidence', prediction_unknown_since='${T}', discovery_unknown_since='${T}'`, true);
set(`prediction_progress_basis='guess'`, false);
set(`delivery_failure_at='${T}', delivery_failure_reason='timeout'`, true);
set(`delivery_failure_reason='timeout'`, false);
set(`hold_until='${T}', last_test_at='${T}', heartbeat_at='${T}'`, true);
for (const column of ['hold_until', 'last_test_at', 'heartbeat_at', 'discovery_unknown_since']) set(`${column}='2026-12-22'`, false);
for (const column of ['contract_version', 'ratings_superseded', 'cancelled_undelivered', 'queue_sequence']) set(`${column}=-1`, false);
set('ratings_superseded=2', false);
set(`queue_sequence='x'`, false);

// Incident rows.
const open = {issue_key: 'epg_stale', phase: 'open', stream: 'epg', severity: 'degraded', critical: 0, first_seen_at: T, seen: 1, send_count: 0, send_day: '2026-12-22', sends_today: 0};
const message = {msg_id: 'epg_stale|alert|' + T, msg_kind: 'alert', msg_queue_seq: 1, msg_queued_at: T, msg_critical: 0};
const recovering = {issue_key: 'epg_stale', phase: 'recovering', stream: 'epg', ...message, msg_id: 'epg_stale|recovery|' + T, msg_kind: 'recovery'};
const insert = row => `INSERT INTO monitor_incident (${Object.keys(row).join(',')}) VALUES (${Object.values(row).map(quote).join(',')})`;
const row = (value, accepted, label) => check(insert(value), accepted, label);

row(open, true, 'open, nothing pending');
for (const kind of ['alert', 'reminder', 'escalation']) row({...open, ...message, msg_kind: kind, msg_text: 'x', msg_first_seen_at: T, msg_observed_at: T, msg_metrics: '{"a":1}', msg_metrics_at: T}, true, kind);
row({...open, metrics: '{"lateMs":1}', metrics_at: T, last_sent_at: T, send_count: 1, sends_today: 1}, true, 'accounting with metrics');
row({...recovering, msg_critical: 1, msg_text: 'Recovered', msg_first_seen_at: T, msg_ended_at: T, msg_recovery_reason: 'progress', msg_recovery_progress_at: T, msg_metrics: '{}'}, true, 'recovering');
row({...open, phase: 'closed'}, false, 'phase enum');
row({...open, ...message, msg_kind: 'test'}, false, 'kind enum');
row({...open, ...message, msg_kind: 'recovery'}, false, 'open never holds a recovery');
row({...recovering, msg_kind: 'alert'}, false, 'recovering holds only a recovery');
row({issue_key: 'epg_stale', phase: 'recovering', stream: 'epg'}, false, 'recovering without a message');
row({...recovering, seen: 1}, false, 'recovering has no accounting');
for (const column of ['severity', 'critical', 'first_seen_at', 'seen', 'send_count', 'send_day', 'sends_today']) row({...open, [column]: null}, false, 'open needs ' + column);
for (const column of Object.keys(message)) row({...open, ...message, [column]: null}, false, 'partial message without ' + column);
row({...open, msg_text: 'x'}, false, 'message field without a message');
row({...open, ...message, msg_ended_at: T}, false, 'recovery field on an alert');
row({...recovering, msg_observed_at: T}, false, 'observedAt on a recovery');
row({...open, metrics: '{}'}, false, 'metrics without their time');
row({...open, metrics: '[1]', metrics_at: T}, false, 'metrics is an object');
row({...open, metrics: 'nope', metrics_at: T}, false, 'metrics is JSON');
row({...open, metrics: `{"a":"${'x'.repeat(2000)}"}`, metrics_at: T}, false, 'metrics bound');
row({...open, ...message, msg_metrics: '1'}, false, 'message metrics is an object');
row({...open, ...message, msg_metrics_at: T}, false, 'message metrics time without metrics');
row({...open, severity: 'needs_owner'}, false, 'legacy severity is normalized at import');
row({...open, issue_key: 'Epg Stale'}, false, 'key characters');
row({...open, issue_key: 'x'.repeat(81)}, false, 'key bound');
row({...open, issue_key: null}, false, 'key required');
row({...open, stream: ''}, false, 'stream required');
row({...open, seen: 0}, false, 'seen starts at 1');
row({...open, send_day: T}, false, 'day shape');
check(insert(open) + ';' + insert(open), false, 'one row per issue key');
const other = {...open, issue_key: 'epg_failed'};
check(insert({...open, ...message}) + ';' + insert({...other, ...message, msg_queue_seq: 2}), false, 'message id is unique');
check(insert({...open, ...message}) + ';' + insert({...other, ...message, msg_id: 'b'}), false, 'queue position is unique');
check(insert({...open, ...message}) + ';' + insert({...other, ...message, msg_id: 'b', msg_queue_seq: 2}), true, 'two pending messages of two keys');

console.log('monitor control state: staged carrier, seed, double apply and constraints OK');
