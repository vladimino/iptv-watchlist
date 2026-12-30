// AIR-1132 follow-up: the one-off attach of unattached airing_history rows, on the real migration chain. Offline scratch sqlite; nothing calls Cloudflare.
import assert from 'node:assert/strict';
import path from 'node:path';
import {appendFileSync} from 'node:fs';
import {attach, plan, revert, parseArgs, rowTuple, batches, readManifest, writeManifest, ATTACH_SQL, REVERT_SQL, HELD_SQL, UNATTACHED_SQL, CONFIRMATION} from '../scripts/airing-history-attach.mjs';
import {renderSql, createD1Adapter} from '../scripts/d1-adapter.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {scratchDir} from './scratch-dir.mjs';

const file = migrated();
const db = d1Standin(file);
// The production transport (createD1Adapter) over an offline fake of the D1 HTTP API, so the resolver's statements run exactly as the operator sends them.
const run = (text, json) => {
  const result = sqliteSync([...(json ? ['-json'] : []), '-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
  if (result.status !== 0) throw new Error(result.stderr);
  return json && result.stdout.trim() ? JSON.parse(result.stdout) : [];
};
const fetchImpl = async (url, {body}) => {
  const {sql: one, batch} = JSON.parse(body);
  const result = (batch || [{sql: one}]).map(item => ({success: true, results: run(item.sql, /^\s*(select|with)\b/i.test(item.sql)), meta: {rows_written: 0}}));
  return {ok: true, status: 200, json: async () => ({success: true, result})};
};
const adapter = createD1Adapter({target: {accountId: 'x', apiToken: 'x', endpoint: 'http://offline', maxBatchStatements: 100, maxBatchBytes: 1 << 20}, databaseId: 'x', fetchImpl});
const q = v => v == null ? 'NULL' : "'" + v + "'";
sql(file, "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
for (const id of ['a', 'b', 'c', 'e', 'old', 'n']) sql(file, `INSERT INTO film (id,contract_version,updated_at) VALUES ('film:${id}',1,'2026-12-01T00:00:00.000Z'); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:${id}',1,'2026-12-01T00:00:00.000Z')`);
sql(file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:a','2026-12-01T00:00:00.000Z')");
const claim = (film, scheme, value, conflicting = 0) => sql(file, `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${film}','${scheme}','${value}',1,${conflicting})`);
claim('a', 'letterboxd', 'good'); claim('b', 'tmdb', '7'); claim('e', 'tmdb', '9'); claim('c', 'letterboxd', 'moved'); claim('n', 'letterboxd', 'conflicted', 1);
claim('c', 'letterboxd', 'refs');
let slot = 0;
const row = (name, film, canonical, {title = film, lid = null, tmdb = null} = {}) =>
  sql(file, `INSERT INTO airing_history (channel_id,start_ms,channel,epg_title,film_id,source_lid,source_tmdb,canonical_film_id) VALUES ('${name}',${++slot},'N',${q(title)},'${film}',${q(lid)},${q(tmdb)},${q(canonical)})`);

// Attachable: agreeing donors (one through a redirect) and a tmdb key; a title differing only in case and punctuation.
row('d1', 'good', 'film:a', {title: 'Good Film', lid: 'good'}); row('d2', 'good', 'film:old', {title: 'Хороший'});
row('ok1', 'good', null, {title: 'GOOD FILM!'}); row('ok2', 'good', null, {title: 'Хороший'});
row('d3', 'tmdb_7', 'film:b'); row('ok3', 'tmdb_7', null, {tmdb: '7'});
// Skipped.
row('s1', 'lonely', null);
row('d5', 'split', 'film:a'); row('d6', 'split', 'film:b'); row('s2', 'split', null);
row('d7', 'moved', 'film:a'); row('s3', 'moved', null);
row('d8', 'conflicted', 'film:n'); row('s4', 'conflicted', null);
row('s5', 'good', null, {title: 'Good Film', lid: 'other'});
row('s6', 'tmdb_7', null, {tmdb: '8'});
row('s7', 'good', null, {title: 'Something Else'});
row('d9', 'refs', 'film:c', {lid: 'different'}); row('s8', 'refs', null);
row('d4', 'noclaim', 'film:c'); row('s9', 'noclaim', null);
// The reviewed case: the donors carry no TMDB reference, the row carries the TMDB id of ANOTHER Film.
row('s10', 'good', null, {title: 'Good Film', tmdb: '9'});
assert.deepEqual(rowTuple({k: 'good', tmdb: '9'}), {lid: 'good', tmdb: '9'});
assert.deepEqual(rowTuple({k: 'tmdb_7'}), {lid: null, tmdb: '7'});

const state = () => sql(file, 'SELECT channel_id AS c, canonical_film_id AS f FROM airing_history ORDER BY c');
const attached = () => Object.fromEntries(state().filter(r => r.c.startsWith('ok') || r.c.startsWith('s')).map(r => [r.c, r.f]));
const before = JSON.stringify(state());

const dry = await attach(adapter);
assert.equal(JSON.stringify(state()), before, 'a dry run writes nothing');
assert.deepEqual([dry.unattached, dry.attachable, dry.otherTitle], [13, 3, 1]);
assert.deepEqual(dry.skipped, {noAttachedRow: 1, ambiguousKey: 1, brokenRedirect: 0, sourceRefConflict: 3, resolverUnattached: 3, resolverOtherFilm: 1, otherTitle: 1});
assert.equal(dry.resolverReasons.reference_disagreement, 1, 'the row TMDB id names another Film');
await assert.rejects(attach(adapter, {apply: true}), /manifest_required/);

const manifest = path.join(scratchDir('iptv-airing-attach-'), 'manifest.jsonl');
const record = writeManifest(manifest);
const canary = await attach(adapter, {apply: true, batch: 2, limit: 1, record});
assert.deepEqual([canary.selected, canary.verified, canary.ok, canary.after.attachable], [1, 1, true, 2]);
const done = await attach(adapter, {apply: true, batch: 2, record});
assert.deepEqual([done.selected, done.statements, done.ok, done.after.attachable], [2, 1, true, 0], 'resumes with the rest');
assert.deepEqual(attached(), {ok1: 'film:a', ok2: 'film:a', ok3: 'film:b', s1: null, s10: null, s2: null, s3: null, s4: null, s5: null, s6: null, s7: null, s8: null, s9: null});
const again = await attach(adapter, {apply: true, record});
assert.deepEqual([again.selected, again.statements], [0, 0], 'a repeat writes nothing');

// A manifest whose last line was cut: it is ignored on read and dropped before the next append.
appendFileSync(manifest, '["ok9",1,"go');
assert.equal(readManifest(manifest).length, 3);
record([['gone', 1, 'k', 'film:a']]);
assert.equal(readManifest(manifest).length, 4);

// Revert restores exactly the manifest rows, and leaves a row that has since got another value.
sql(file, "UPDATE airing_history SET canonical_film_id='film:n' WHERE channel_id='ok3'");
assert.deepEqual(await revert(adapter, readManifest(manifest), {batch: 2}), {manifestRows: 4, reverted: 2, ok: true});
assert.equal(attached().ok3, 'film:n');
sql(file, "UPDATE airing_history SET canonical_film_id=NULL WHERE channel_id='ok3'");
assert.equal(JSON.stringify(state()), before);
assert.equal((await plan(adapter, {includeOtherTitles: true})).report.attachable, 4);
// Statements seek the primary key and stay under D1's statement limit.
for (const [text, bound] of [[ATTACH_SQL, '{"c":[],"t":[]}'], [REVERT_SQL, '[["a",1,"k","film:a"]]'], [HELD_SQL, '[["a",1,"k","film:a"]]']]) {
  const detail = (await db.prepare('EXPLAIN QUERY PLAN ' + renderSql(text, [bound])).all()).results.map(r => r.detail).join('\n');
  assert.match(detail, /SEARCH airing_history USING PRIMARY KEY/, detail);
}
assert.doesNotMatch((await db.prepare('EXPLAIN QUERY PLAN ' + renderSql(UNATTACHED_SQL, ['a', 1, 10])).all()).results.map(r => r.detail).join('\n'), /TEMP B-TREE/);
const long = Array.from({length: 1000}, (_, i) => ['channel'.repeat(20), i, 'key', 'film:key']);
const parts = batches(long, 1000, REVERT_SQL);
assert.equal(parts.flat().length, 1000);
assert.ok(parts.length > 1 && parts.every(part => Buffer.byteLength(renderSql(REVERT_SQL, [JSON.stringify(part)])) <= 90000));

assert.throws(() => parseArgs(['--apply']), /confirm/);
assert.throws(() => parseArgs(['--apply', '--confirm', CONFIRMATION]), /manifest_required/);
assert.throws(() => parseArgs(['--revert', '--confirm', CONFIRMATION, '--manifest', 'x']), /confirm/);
assert.equal(parseArgs(['--apply', '--confirm', CONFIRMATION, '--manifest', 'x']).apply, true);

// A resolver that cannot read stops the run instead of counting rows as unattachable.
const broken = {...adapter, all: (text, params) => /canonical_revision|film_person_authority/.test(text) ? Promise.reject(new Error('down')) : adapter.all(text, params), readBatch: () => Promise.reject(new Error('down'))};
await assert.rejects(plan(broken), /resolver_unavailable/);

console.log('airing history attach: unambiguous only, dry run, bounded, resumable, verified, reversible');
