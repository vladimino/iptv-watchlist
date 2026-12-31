// AIR-1318: numbered 0125, the press record and the airing context of ADR 0333. Offline scratch sqlite over the real chain and the local D1 engine; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M125 = fs.readFileSync('migrations/0125_airing_correction.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const fails = (file, text, label) => assert.notEqual(run(file, text).status, 0, label);
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M125).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

refuse(migrated(123), 'version 123 (0124 not applied)');
for (const [label, statement] of [
  ['version 125 already', 'UPDATE schema_contract SET version=125 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['press table name taken', 'CREATE TABLE Airing_Press (x);'],
  ['intent table name taken', 'CREATE TABLE airing_press_intent (x);'],
  ['context table name taken', 'CREATE TABLE airing_context (x);'],
]) { const file = migrated(124); exec(file, statement); refuse(file, label); }

const file = migrated(124);
const before = objects(file);
exec(file, M125);
assert.equal(version(file), 125);
assert.deepEqual(objects(file).filter(o => !/^airing_(press|context)/.test(o.tbl_name)), before, 'no existing object changed');
for (const table of ['airing_press', 'airing_press_intent', 'airing_context']) assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM ' + table)[0].n, 0, table + ' starts empty');
refuse(file, 'a second apply');

// The press record: a choice, a detach and an undo, then every way of rewriting one.
const press = (values = {}) => {
  const row = {request_id: 'r1', kind: 'choose', undoes_seq: null, pressed_at: '2026-12-31T12:00:00.000Z', channel_id: 'ch001', channel: 'Кино', start_ms: 1000, end_ms: 2000, anchor_start_ms: 1000,
    epg_title: 'Кондитер', basis: 'title_unique', match_reason: null, refused_film_key: 'film1', refused_film_id: 'film:a', chosen_film_id: 'film:b', film_added: 0, ...values};
  const literal = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + value.replace(/'/g, "''") + "'";
  return 'INSERT INTO airing_press (' + Object.keys(row).join(',') + ') VALUES (' + Object.values(row).map(literal).join(',') + ');';
};
exec(file, press({film_added: 1}));
exec(file, press({request_id: 'r2', kind: 'detach', chosen_film_id: null}));
exec(file, press({request_id: 'r3', kind: 'undo', undoes_seq: 1, chosen_film_id: null}));
const recorded = dump(file);
fails(file, "UPDATE airing_press SET epg_title='x' WHERE seq=1;", 'no update');
fails(file, 'DELETE FROM airing_press WHERE seq=1;', 'no delete');
fails(file, press({request_id: 'r1'}), 'a request id is recorded once');
for (const verb of ['INSERT OR REPLACE', 'INSERT OR IGNORE']) fails(file, press({request_id: 'r1'}).replace('INSERT', verb), verb + ' cannot rewrite a press');
fails(file, press({request_id: 'r4', kind: 'undo', undoes_seq: 1, chosen_film_id: null}), 'one undo per press');
fails(file, press({request_id: 'r4', kind: 'undo', chosen_film_id: null}), 'an undo names its press');
fails(file, press({request_id: 'r4', chosen_film_id: null}), 'a choice names a Film');
fails(file, press({request_id: 'r4', kind: 'detach'}), 'a detach names none');
fails(file, press({request_id: 'r4', kind: 'detach', chosen_film_id: null, film_added: 1}), 'only a choice adds a Film');
assert.equal(dump(file), recorded, 'refused statements leave the record unchanged');
// A writer's retry appends nothing.
exec(file, press({request_id: 'r1'}).replace(/VALUES \((.*)\);$/s, "SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM airing_press WHERE request_id='r1');"));
assert.equal(dump(file), recorded);

// The intent: recorded before a Film is added, never rewritten; an intent without a press is found by its airing and movie.
const intent = (requestId, added, anchor = 1000, tmdbId = '165') => "INSERT INTO airing_press_intent VALUES ('" + requestId + "','ch001'," + anchor + ",'" + tmdbId + "'," + added + ",'2026-12-31T12:00:00.000Z');";
exec(file, intent('r1', 1));
exec(file, intent('lost', 1));
const intents = dump(file);
fails(file, "UPDATE airing_press_intent SET film_added=0 WHERE request_id='lost';", 'no intent update');
fails(file, "DELETE FROM airing_press_intent WHERE request_id='lost';", 'no intent delete');
for (const verb of ['INSERT', 'INSERT OR REPLACE', 'INSERT OR IGNORE']) fails(file, intent('lost', 0).replace('INSERT', verb), verb + ' cannot rewrite an intent');
fails(file, intent('r5', 2), 'film_added is 0 or 1');
assert.equal(dump(file), intents);
const INHERIT = "SELECT i.request_id AS r FROM airing_press_intent i WHERE i.channel_id='ch001' AND i.tmdb_id='165' AND i.anchor_start_ms BETWEEN 900 AND 1100 AND i.film_added=1 AND NOT EXISTS (SELECT 1 FROM airing_press p WHERE p.request_id=i.request_id)";
assert.deepEqual(sql(file, INHERIT).map(row => row.r), ['lost'], 'r1 has its press, lost has none');
assert.match(String(sqliteSync([file, 'EXPLAIN QUERY PLAN ' + INHERIT], {encoding: 'utf8'}).stdout), /airing_press_intent_by_airing/, 'the lookup is indexed');

const context = (start, json) => "INSERT INTO airing_context VALUES ('ch001'," + start + ",2000,'" + json + "');";
exec(file, context(1, JSON.stringify({title: 'x'.repeat(2036)})));
fails(file, context(2, JSON.stringify({title: 'x'.repeat(2037)})), 'over 2 KiB');
fails(file, context(2, JSON.stringify({title: 'я'.repeat(1100)})), 'the bound is in bytes');
fails(file, context(2, 'not json'), 'json only');
fails(file, context(1, '{}'), 'one row per channel and start');

{
  const d1 = await workerdD1(migrated(124));
  try {
    await d1.DB.batch(migrationStatements(M125).map(text => d1.DB.prepare(text).bind()));
    assert.equal((await d1.DB.prepare('SELECT version FROM schema_contract WHERE id=1').first()).version, 125);
    await d1.DB.batch([d1.DB.prepare(press()).bind()]);
    await assert.rejects(() => d1.DB.batch([d1.DB.prepare('DELETE FROM airing_press').bind()]), /airing_press_append_only/);
  } finally { await d1.close(); }
}
console.log('migration 0125 airing correction: refusals, existing objects unchanged, append-only press record, bounded context, D1 engine');
