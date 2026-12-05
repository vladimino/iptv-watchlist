// AIR-755 (ADR 0236 card S4, ADR 0242): the identity-first shadow of the standing Person and credit writers (mutatePerson, mutateFilm, mergeFilms).
// Dormant and offline: scratch sqlite only, no Cloudflare, TMDB, model or production. Before O3 the legacy tables stay authority; the shadow is written in the SAME batch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm, mutatePerson, mergeFilms, MUTATION_STATEMENT_CAP} from '../src/canonical-mutations.js';
import {SHADOW_STATEMENT_ALLOWANCE} from '../src/canonical-person-shadow.js';

const AT = '2026-12-05T10:00:00.000Z';
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', LA = 'person:actor/clint-eastwood', LD = 'person:director/clint-eastwood';
const chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-w' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const one = (file, text) => Object.values(sql(file, text)[0] || {})[0];
const open = file => exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`);
const world = () => { const file = copyOf(chain); open(file); return file; };
// A database before migration 0058: the person schema is absent (legacy compatibility).
const legacyWorld = () => {
  const file = copyOf(chain);
  exec(file, 'PRAGMA foreign_keys=OFF;' + ['person_key_claim', 'person_redirect', 'person_merge_member', 'person_merge', 'film_person_credit_record', 'person_record_alias', 'person_record_external_id', 'person_record', 'canonical_person_cas', 'canonical_person_authority'].map(t => `DROP TABLE IF EXISTS ${t};`).join(''));
  open(file);
  return file;
};
const envOf = (file, hook) => ({DB: d1Standin(file, hook)});
const rev = (file, kind, id) => Number(one(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0)`));
const personInput = (id, extra = {}) => ({id, expectedRevision: rev(extra.file, 'person', id), at: AT, person: {contractVersion: 1, roleId: id.slice(7), externalIds: [], aliases: [], ...extra.person}});
const writePerson = (file, id, person = {}, env = envOf(file)) => mutatePerson(env, {id, expectedRevision: rev(file, 'person', id), at: AT, person: {contractVersion: 1, roleId: id.slice(7), externalIds: [], aliases: [], ...person}});
const filmWrite = (file, id, credits, env = envOf(file)) => mutateFilm(env, {id, expectedRevision: rev(file, 'film', id), at: AT, film: {contractVersion: 1, canonicalIdentity: 'tmdb:1', originalTitle: 'F', externalIds: [], aliases: []}, credits});
const code = promise => promise.then(() => null, error => error.code || error.message);
const nativeKey = id => ({scheme: id.startsWith('person:tmdb') ? 'tmdb_person' : 'letterboxd_person', value: id.split('/')[1], trusted: true});

// ---- 1. the Person writer shadows identity first, in the same batch ----
{
  const file = world();
  await writePerson(file, TA, {externalIds: [nativeKey(TA), {scheme: 'imdb_nm', value: 'nm0000142', trusted: true}], aliases: [{kind: 'name', value: 'Clint Eastwood'}]});
  assert.equal(rev(file, 'person', TA), 1, 'the legacy revision moves once');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record WHERE record_id='${TA}' AND person_id='${TA}'`), 1, 'a record exists for the legacy Person');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record_external_id WHERE record_id='${TA}' AND scheme='tmdb_person' AND value='190' AND trusted=1 AND conflicting=0`), 1, 'the native key is trusted and not conflicting');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record_alias WHERE record_id='${TA}'`), 1);
  assert.equal(one(file, `SELECT COUNT(*) FROM person_key_claim WHERE scheme='tmdb_person' AND value='190'`), 1, 'the native key is claimed from the first writer batch');
  // The sibling of the same native key joins the holder: no second Person for a proven key.
  await writePerson(file, TD, {externalIds: [nativeKey(TD)]});
  assert.equal(one(file, `SELECT person_id FROM person_record WHERE record_id='${TD}'`), TA, 'the director record of one TMDB id joins the actor record holder');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_key_claim WHERE scheme='tmdb_person' AND value='190'`), 1, 'still one claim');
  // A caller flag cannot reject a native row.
  await writePerson(file, TD, {externalIds: [{...nativeKey(TD), trusted: false, conflicting: true}]});
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record_external_id WHERE record_id='${TD}' AND scheme='tmdb_person' AND (trusted=0 OR conflicting=1)`), 0, 'a native row is fixed trusted and never conflicting');
  // Replay: the same content again changes no shadow row.
  const dump = () => JSON.stringify([sql(file, 'SELECT record_id,person_id FROM person_record ORDER BY record_id'), sql(file, 'SELECT record_id,scheme,value,trusted,conflicting FROM person_record_external_id ORDER BY 1,2,3'), sql(file, 'SELECT scheme,value,person_id FROM person_key_claim ORDER BY 1,2')]);
  const before = dump();
  await writePerson(file, TA, {externalIds: [nativeKey(TA), {scheme: 'imdb_nm', value: 'nm0000142', trusted: true}], aliases: [{kind: 'name', value: 'Clint Eastwood'}]});
  assert.equal(dump(), before, 'a replay is idempotent');
  // An untyped key is never invented as shadow evidence.
  await writePerson(file, LA, {externalIds: [{scheme: 'made_up', value: 'x', trusted: true}]});
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record_external_id WHERE record_id='${LA}'`), 0, 'a non-typed scheme is skipped, not coerced');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record WHERE record_id='${LA}'`), 1, 'the record itself is still admitted');
}

// ---- 2. legacy compatibility: without the migration the writer is byte-for-byte the legacy writer ----
{
  const file = legacyWorld();
  assert.equal(one(file, "SELECT COUNT(*) FROM sqlite_master WHERE name='person_record'"), 0);
  await writePerson(file, TA, {externalIds: [nativeKey(TA)], aliases: [{kind: 'name', value: 'Clint Eastwood'}]});
  assert.equal(one(file, `SELECT COUNT(*) FROM person WHERE id='${TA}'`), 1);
  assert.equal(rev(file, 'person', TA), 1);
  // The migration arriving between the plan and the commit rolls the batch back (the absent proof is in the batch).
  const racing = {done: false};
  const env = envOf(file, {onBatch: async () => { if (!racing.done) { racing.done = true; exec(file, 'CREATE TABLE person_record (record_id TEXT PRIMARY KEY);'); } }});
  const refused = await code(writePerson(file, TD, {externalIds: [nativeKey(TD)]}, env));
  assert.ok(refused, 'an absent plan fails closed once the schema appears');
  assert.equal(one(file, `SELECT COUNT(*) FROM person WHERE id='${TD}'`), 0, 'nothing was written');
  // A partial schema fails closed with its own code.
  assert.equal(await code(writePerson(file, TD, {externalIds: [nativeKey(TD)]})), 'canonical_person_schema');
}

// ---- 3. stale generation or a mode flip fails closed ----
{
  const file = world();
  await writePerson(file, TA, {externalIds: [nativeKey(TA)]});
  const flip = {done: false};
  const env = envOf(file, {onBatch: async () => { if (!flip.done) { flip.done = true; exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=generation+1;"); } }});
  assert.ok(await code(writePerson(file, TD, {externalIds: [nativeKey(TD)]}, env)), 'a mode flip between the read and the commit rolls the batch back');
  assert.equal(one(file, `SELECT COUNT(*) FROM person WHERE id='${TD}'`), 0);
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record WHERE record_id='${TD}'`), 0);
}

// ---- 4. concurrency: a stale revision is refused and leaves no shadow ----
{
  const file = world();
  await writePerson(file, TA, {externalIds: [nativeKey(TA)]});
  const stale = await code(mutatePerson(envOf(file), {id: TA, expectedRevision: 0, at: AT, person: {contractVersion: 1, roleId: TA.slice(7), externalIds: [{scheme: 'imdb_nm', value: 'nm1', trusted: true}]}}));
  assert.ok(stale, 'a stale expected revision is refused');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record_external_id WHERE scheme='imdb_nm'`), 0, 'the shadow never outlives a refused legacy write');
}

// ---- 5. credits: order, ordinals, removal, both roles in one write, merge ----
{
  const file = world();
  for (const id of [TA, TD, LA]) await writePerson(file, id, {externalIds: [nativeKey(id)]});
  await mutateFilm(envOf(file), {id: 'film:tmdb:1', expectedRevision: 0, at: AT, film: {contractVersion: 1, canonicalIdentity: 'tmdb:1', originalTitle: 'F', externalIds: [], aliases: []}, credits: {upsert: [{personId: TA, role: 'actor'}, {personId: LA, role: 'actor'}, {personId: TD, role: 'director'}]}});
  const legacy = sql(file, "SELECT person_id,role,ordinal FROM film_person_credit WHERE film_id='film:tmdb:1' ORDER BY role,ordinal");
  const shadow = sql(file, "SELECT record_id,role,source_ordinal FROM film_person_credit_record WHERE film_id='film:tmdb:1' ORDER BY role,source_ordinal");
  assert.equal(legacy.length, 3);
  assert.equal(shadow.length, 3, 'every legacy credit has its lossless source credit');
  assert.deepEqual(shadow.filter(row => row.role === 'actor').map(row => row.record_id), legacy.filter(row => row.role === 'actor').map(row => row.person_id), 'the shadow keeps the credit order');
  const holderRev = rev(file, 'person', TA);
  assert.ok(holderRev >= 2, 'a credit write revises the credited holder so an earlier merge or split fails closed');
  // removal
  await filmWrite(file, 'film:tmdb:1', {remove: [{personId: LA, role: 'actor'}]});
  assert.equal(one(file, `SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='film:tmdb:1' AND record_id='${LA}'`), 0, 'a removed credit leaves the shadow');
  assert.equal(one(file, "SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='film:tmdb:1'"), 2);
  // merge of two Films keeps the shadow credits in step (the FK to the retired Film row)
  exec(file, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:2',1,NULL,'${AT}');`);
  await mutateFilm(envOf(file), {id: 'film:tmdb:2', expectedRevision: 0, at: AT, film: {contractVersion: 1, canonicalIdentity: null, originalTitle: 'F2', externalIds: [], aliases: []}, credits: {upsert: [{personId: LA, role: 'actor'}]}});
  assert.equal(one(file, "SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='film:tmdb:2'"), 1);
  const merged = await mergeFilms(envOf(file), {from: 'film:tmdb:2', to: 'film:tmdb:1', expected: {from: rev(file, 'film', 'film:tmdb:2'), to: rev(file, 'film', 'film:tmdb:1')}, at: AT, evidence: {verified: true}});
  assert.ok(merged.merged !== false);
  assert.equal(one(file, "SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='film:tmdb:2'"), 0, 'no shadow credit references the retired Film');
  assert.equal(one(file, `SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='film:tmdb:1' AND record_id='${LA}'`), 1, 'the survivor adopted the retired Film credit');
}

// ---- 6. the shadow stays within its statement allowance ----
{
  const file = world();
  const seen = new Set();
  const env = envOf(file, {onBatch: async statements => { seen.add(statements.length); }});
  await writePerson(file, TA, {externalIds: [nativeKey(TA), ...Array.from({length: 10}, (_, i) => ({scheme: 'imdb_nm', value: 'nm' + i, trusted: true}))], aliases: Array.from({length: 10}, (_, i) => ({kind: 'name', value: 'N' + i}))}, env);
  assert.ok(Math.max(...seen) <= MUTATION_STATEMENT_CAP + SHADOW_STATEMENT_ALLOWANCE, 'the batch stays within the writer cap plus the shadow allowance');
}

console.log('canonical person writers shadow (AIR-755): identity first, same-batch shadow, legacy compatibility, fail-closed gates, credits and merge: ok');
