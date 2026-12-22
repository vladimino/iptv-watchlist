import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-793 / AIR-794 (ADR 0240 decision 8, H1): the numbered Events history import manifest (migrations/0070_event_history_import.sql, predecessor v69; the AIR-793 staged carrier moved into it verbatim). Offline scratch sqlite only: refusals, an additive and inert apply on the real v69 predecessor chain, the constraints and triggers of the four tables, and that the guards of 0059 and the authority marker of 0062 are untouched.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const NUMBERED = fs.readFileSync('migrations/0070_event_history_import.sql', 'utf8');
// Pinned bytes of the numbered file (blob b68370f0083dd19eaf559aedeb1521509fe9dcd2 at package preparation; the DDL/guard body is the reviewed AIR-793 staged blob 16b4162d verbatim).
const NUMBERED_SHA256 = 'b370b067653c1c5be15b7a5a59066850a8f6b10904e084d33ae69a405e3849fe';
assert.equal(crypto.createHash('sha256').update(NUMBERED).digest('hex'), NUMBERED_SHA256, 'numbered bytes are the pinned package bytes');
assert.equal(fs.existsSync('migrations/staged/event-history-import.sql'), false, 'the staged copy moved into the numbered migration');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const fails = (file, text, message) => { const r = run(file, text); assert.notEqual(r.status, 0, message + ' must fail'); return String(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
const count = (file, table) => Number(sql(file, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

// ---- Refusals leave the database unchanged ---------------------------------------------------------------------------------
const base = migrated(69);
const baseVersion = version(base);
assert.equal(baseVersion, 69, 'scratch chain built to the v69 predecessor explicitly');
assert.deepEqual(names(base).filter(name => name.startsWith('event_import')), [], 'the v69 predecessor has none of its objects');
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, NUMBERED).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(63)), 'an incomplete chain (63)');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing 0059 table', 'DROP TABLE event_record;'],
  ['missing 0062 marker', 'DROP TABLE event_authority_assert;'],
  ['missing 0057 table', 'DROP TABLE event_publication;'],
  ['missing 0064 table', 'DROP TABLE film_prediction_pointer;'],
  ['pass name taken', 'CREATE TABLE event_import_pass (x INTEGER);'],
  ['manifest name taken', 'CREATE TABLE event_import_manifest (x INTEGER);'],
  ['index name taken', 'CREATE INDEX event_import_manifest_open ON film (updated_at);'],
  ['trigger name taken', 'CREATE TRIGGER event_import_pass_guard BEFORE DELETE ON film BEGIN SELECT 1; END;'],
]) { const file = copyOf(base); exec(file, statement); refuse(file, label); }

// ---- Additive and inert -----------------------------------------------------------------------------------------------------
const before = names(base);
const full = copyOf(base);
const existing = sql(full, "SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND (name LIKE 'event_record%' OR name LIKE 'event_ref%' OR name LIKE 'event_source%' OR name LIKE 'event_legacy_key%' OR name LIKE 'event_assert%' OR name LIKE 'event_authority%' OR name LIKE 'event_publication%') ORDER BY name");
const authorityRow = sql(full, 'SELECT * FROM event_authority');
exec(full, NUMBERED);
assert.equal(version(full), 70, 'the numbered file bumps the version exactly once, 69 to 70');
assert.deepEqual(names(full).filter(name => !before.includes(name)), [
  'event_import_disposition', 'event_import_disposition_no_delete', 'event_import_disposition_no_update', 'event_import_exception', 'event_import_exception_guard',
  'event_import_exception_no_delete', 'event_import_exception_open', 'event_import_manifest', 'event_import_manifest_by_event', 'event_import_manifest_by_pass',
  'event_import_manifest_guard', 'event_import_manifest_no_delete', 'event_import_manifest_open', 'event_import_pass', 'event_import_pass_guard', 'event_import_pass_no_delete',
]);
assert.deepEqual(before.filter(name => !names(full).includes(name)), [], 'nothing removed');
assert.deepEqual(sql(full, "SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND (name LIKE 'event_record%' OR name LIKE 'event_ref%' OR name LIKE 'event_source%' OR name LIKE 'event_legacy_key%' OR name LIKE 'event_assert%' OR name LIKE 'event_authority%' OR name LIKE 'event_publication%') ORDER BY name"), existing, 'the Event, authority and 0057 objects are byte-identical');
assert.deepEqual(sql(full, 'SELECT * FROM event_authority'), authorityRow, 'the authority marker is untouched');
for (const table of ['event_import_pass', 'event_import_manifest', 'event_import_exception', 'event_import_disposition', 'event_record', 'event_ref', 'event_source', 'event_legacy_key']) assert.equal(count(full, table), 0, table + ' is empty');
refuse(copyOf(full), 'second apply');
refuse(copyOf(migrated()), 'full chain already at v70 (duplicate through the chain reader)');

// ---- Constraints and triggers -----------------------------------------------------------------------------------------------
const AT = '2026-12-06T10:00:00.000Z';
const KEY = 'events/items/8173033999999-slot-a-watchlist.json';
const D = 'a'.repeat(64);
const E = 'b'.repeat(64);
const pass = (file, kind = 'baseline', state = 'listing') => { exec(file, `INSERT INTO event_import_pass (kind,state,tool_version,started_at) VALUES ('${kind}','${state}','t/1','${AT}')`); return Number(sql(file, 'SELECT max(pass_id) AS id FROM event_import_pass')[0].id); };
const manifest = (file, over = {}) => {
  const row = {legacy_key: KEY, event_id: 'slot-a-watchlist', etag: 'e1', size: 100, first_pass: 1, last_pass: 1, state: 'listed', ...over};
  const cols = Object.keys(row), lit = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + value + "'";
  return `INSERT INTO event_import_manifest (${cols.join(',')}) VALUES (${cols.map(c => lit(row[c])).join(',')});`;
};
{
  const file = copyOf(full);
  // A pass: complete needs no cursor, a completion time and a page; abandoned has no cursor; a listing pass has no completion time.
  fails(file, `INSERT INTO event_import_pass (kind,state,tool_version,started_at) VALUES ('other','listing','t/1','${AT}')`, 'unknown pass kind');
  fails(file, `INSERT INTO event_import_pass (kind,state,tool_version,started_at,cursor,pages,completed_at) VALUES ('baseline','complete','t/1','${AT}','c',1,'${AT}')`, 'complete with a cursor');
  fails(file, `INSERT INTO event_import_pass (kind,state,tool_version,started_at) VALUES ('baseline','complete','t/1','${AT}')`, 'complete with no completion time');
  fails(file, `INSERT INTO event_import_pass (kind,state,tool_version,started_at,completed_at,pages) VALUES ('baseline','listing','t/1','${AT}','${AT}',1)`, 'listing with a completion time');
  assert.equal(pass(file), 1);
  exec(file, "UPDATE event_import_pass SET pages=1, listed=3, cursor='next' WHERE pass_id=1");
  fails(file, 'UPDATE event_import_pass SET pages=0 WHERE pass_id=1', 'pages going backward');
  fails(file, "UPDATE event_import_pass SET kind='final' WHERE pass_id=1", 'kind change');
  exec(file, `UPDATE event_import_pass SET state='complete', cursor=NULL, completed_at='${AT}', pages=2 WHERE pass_id=1`);
  assert.match(fails(file, "UPDATE event_import_pass SET listed=9 WHERE pass_id=1", 'a complete pass'), /event_import_pass_terminal/);
  assert.match(fails(file, 'DELETE FROM event_import_pass', 'delete a pass'), /event_import_pass_no_delete/);
  const second = pass(file, 'verification');
  exec(file, `UPDATE event_import_pass SET state='abandoned' WHERE pass_id=${second}`);
  assert.match(fails(file, `UPDATE event_import_pass SET state='complete', completed_at='${AT}', pages=1 WHERE pass_id=${second}`, 'an abandoned pass'), /event_import_pass_terminal/);

  // The manifest: shape of the key, the read and applied evidence travel together, a state that claims an import carries the evidence.
  fails(file, manifest(file, {legacy_key: 'events/pub/x.json'}), 'a key outside events/items');
  fails(file, manifest(file, {event_id: 'bad id'}), 'an id with a space');
  fails(file, manifest(file, {state: 'unknown'}), 'unknown state');
  fails(file, manifest(file, {read_etag: 'e1'}), 'read etag without digest and size');
  fails(file, manifest(file, {state: 'imported'}), 'imported without evidence');
  fails(file, manifest(file, {first_pass: 99}), 'unknown pass');
  fails(file, manifest(file, {last_pass: 1, first_pass: 2}), 'last before first');
  exec(file, manifest(file));
  assert.equal(count(file, 'event_import_manifest'), 1);
  exec(file, `UPDATE event_import_manifest SET state='imported', read_etag='e1', read_digest='${D}', read_size=100, applied_etag='e1', applied_digest='${D}', applied_gen='${E}', mapping_version=1 WHERE legacy_key='${KEY}'`);
  fails(file, `UPDATE event_import_manifest SET applied_gen=NULL WHERE legacy_key='${KEY}'`, 'applied evidence must travel together');
  fails(file, `UPDATE event_import_manifest SET event_id='other' WHERE legacy_key='${KEY}'`, 'event id change');
  fails(file, `UPDATE event_import_manifest SET first_pass=2 WHERE legacy_key='${KEY}'`, 'first pass change');
  fails(file, `UPDATE event_import_manifest SET last_pass=0 WHERE legacy_key='${KEY}'`, 'last pass going backward');
  assert.match(fails(file, 'DELETE FROM event_import_manifest', 'delete'), /event_import_manifest_no_delete/);
  fails(file, `UPDATE event_import_manifest SET state='absent' WHERE legacy_key='${KEY}'`, 'absence is not a state: it is a last_pass below the latest complete pass');

  // Exceptions: closed codes, evidence is a bounded JSON object, one row per (key, version, code), resolved only under a disposition for that exact version.
  const exception = (code, evidence = '{}', etag = 'e1') => `INSERT INTO event_import_exception (legacy_key,etag,code,evidence,raised_pass) VALUES ('${KEY}','${etag}','${code}','${evidence}',1)`;
  fails(file, exception('made_up'), 'unknown exception code');
  fails(file, exception('unmappable_shape', '[]'), 'evidence that is not an object');
  fails(file, exception('unmappable_shape', 'not json'), 'evidence that is not JSON');
  exec(file, exception('unmappable_shape', '{"field":"film.extra"}'));
  fails(file, exception('unmappable_shape'), 'a duplicate (key, version, code)');
  exec(file, exception('unmappable_shape', '{}', 'e2'));
  fails(file, "UPDATE event_import_exception SET state='resolved' WHERE exception_id=1", 'resolved with no resolution');
  assert.match(fails(file, "UPDATE event_import_exception SET state='resolved', resolution='disposition' WHERE exception_id=1", 'resolving with no disposition'), /event_import_exception_undisposed/);
  assert.match(fails(file, "UPDATE event_import_exception SET state='resolved', resolution='superseded' WHERE exception_id=1", 'superseded while the version is still the listed one'), /event_import_exception_undisposed/);
  assert.match(fails(file, "UPDATE event_import_exception SET evidence='{}' WHERE exception_id=1", 'evidence change'), /event_import_exception_immutable/);
  assert.match(fails(file, 'DELETE FROM event_import_exception', 'delete'), /event_import_exception_no_delete/);

  // Dispositions: scope and decision agree, a source is mandatory, a canonical key is always alias-registered, append-only, bound to one version.
  const disposition = (over = {}) => {
    const row = {scope: 'exception', legacy_key: KEY, etag: 'e1', decision: 'evidence_only', register_alias: 0, approval_source: 'https://example.test/decision/1', decided_at: AT, ...over};
    return `INSERT INTO event_import_disposition (${Object.keys(row).join(',')}) VALUES (${Object.values(row).map(v => typeof v === 'number' ? v : "'" + v + "'").join(',')})`;
  };
  fails(file, disposition({scope: 'conflict'}), 'a conflict scope with an exception decision');
  fails(file, disposition({decision: 'canonical'}), 'an exception scope with a conflict decision');
  fails(file, disposition({scope: 'conflict', decision: 'canonical', register_alias: 0}), 'a canonical key without its alias');
  fails(file, disposition({approval_source: 'trust me'}), 'a source that is not a link');
  fails(file, disposition({register_alias: 2}), 'register_alias outside 0/1');
  exec(file, disposition());
  fails(file, disposition(), 'a second decision for the same version');
  assert.match(fails(file, 'UPDATE event_import_disposition SET register_alias=1', 'update'), /event_import_disposition_immutable/);
  assert.match(fails(file, 'DELETE FROM event_import_disposition', 'delete'), /event_import_disposition_no_delete/);
  exec(file, "UPDATE event_import_exception SET state='resolved', resolution='disposition' WHERE exception_id=1");
  assert.match(fails(file, "UPDATE event_import_exception SET state='resolved', resolution='disposition' WHERE exception_id=2", 'a disposition made for another version'), /event_import_exception_undisposed/);
  assert.match(fails(file, "UPDATE event_import_exception SET state='open', resolution=NULL WHERE exception_id=1", 'reopening'), /event_import_exception_state/);
  // A version that moved on supersedes its exception without a disposition (the evidence row stays).
  exec(file, `UPDATE event_import_manifest SET etag='e3', last_pass=1 WHERE legacy_key='${KEY}'`);
  exec(file, "UPDATE event_import_exception SET state='resolved', resolution='superseded' WHERE exception_id=2");
  assert.equal(count(file, 'event_import_exception'), 2, 'the evidence of a superseded exception is kept');

  // The partial index serves the pending set without a scan.
  const plan = query => { const r = run(file, 'EXPLAIN QUERY PLAN ' + query + ';'); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout).split('\n').slice(1).join(' | '); };
  const open = plan("SELECT legacy_key FROM event_import_manifest WHERE state='listed' ORDER BY legacy_key");
  assert.doesNotMatch(open, /TEMP B-TREE/, open);
  assert.match(open, /event_import_manifest_open/, open);
  const byPass = plan('SELECT legacy_key FROM event_import_manifest WHERE last_pass < 5');
  assert.match(byPass, /event_import_manifest_by_pass/, byPass);
}
console.log('event history import schema ok');
