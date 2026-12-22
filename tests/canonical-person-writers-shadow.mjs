// AIR-755 (ADR 0236 card S4, ADR 0242): the identity-first shadow of the standing Person and credit writers (mutatePerson, mutateFilm, mergeFilms).
// Dormant and offline: scratch sqlite only, no Cloudflare, TMDB, model or production. Before O3 the legacy tables stay authority; the shadow is written in the SAME batch.
import {isIndexStatement} from './support/person-search-statements.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm, mutatePerson, mergeFilms as mergeIndexedFilms} from '../src/canonical-mutations.js';
import {readPersonFilmography} from '../src/canonical-person-reader.js';
// AIR-808 S3.2b: until S3.3 a merge of an INDEXED Film fails closed on the Film foreign key; these tests are about the Person shadow, so every merge starts without index rows (as tests/film-metadata-provenance.mjs does).
const mergeFilms = async (env, input) => { for (const table of ['film_search_term', 'film_search_sort']) await env.DB.prepare('DELETE FROM ' + table).run(); return mergeIndexedFilms(env, input); };
import {recordPersonState} from '../src/canonical-person-state.js';

const AT = '2026-12-05T10:00:00.000Z';
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', LA = 'person:actor/clint-eastwood', LD = 'person:director/clint-eastwood';
const chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-w' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const one = (file, text) => Object.values(sql(file, text)[0] || {})[0];
const open = file => exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;`);
const world = () => { const file = copyOf(chain); open(file); return file; };
// A database before migration 0058: the person schema is absent (legacy compatibility).
const legacyWorld = () => {
  const file = copyOf(chain);
  exec(file, 'PRAGMA foreign_keys=OFF;' + ['person_key_claim', 'person_redirect', 'person_merge_member', 'person_merge', 'film_person_credit_record', 'person_record_alias', 'person_record_external_id', 'person_record', 'canonical_person_cas', 'canonical_person_authority', 'person_search_term', 'person_search_sort', 'person_search_state'].map(t => `DROP TABLE IF EXISTS ${t};`).join(''));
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

// ---- 1b. typed legacy schemes, retraction as evidence, credit-path admission carries the legacy name facts (review P1 #4) ----
{
  const file = world();
  // The standing producers write `tmdb` and `imdb`: they map to the typed shadow schemes, not into the void.
  await writePerson(file, LA, {externalIds: [nativeKey(LA), {scheme: 'tmdb', value: '190', trusted: true}, {scheme: 'imdb', value: 'nm0000142', trusted: true}, {scheme: 'tvdb', value: '77', trusted: true}]});
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record_external_id WHERE record_id='${LA}' AND scheme='tmdb_person' AND value='190' AND trusted=1`), 1, 'legacy tmdb maps to tmdb_person');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record_external_id WHERE record_id='${LA}' AND scheme='imdb_nm' AND value='nm0000142' AND trusted=1`), 1, 'legacy imdb maps to imdb_nm');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record_external_id WHERE record_id='${LA}'`), 3, 'an unmappable scheme (tvdb) stays in the legacy table only; nothing is invented');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_external_id WHERE person_id='${LA}' AND scheme='tvdb'`), 1, 'and it is not discarded: the legacy authority keeps it');
  const claim = () => one(file, "SELECT person_id FROM person_key_claim WHERE scheme='imdb_nm' AND value='nm0000142'");
  assert.equal(claim(), LA, 'the bridge key is claimed by its holder');
  // A committed legacy removal is a retraction event on the row: the claim no longer counts it, the raw row stays.
  await writePerson(file, LA, {removeExternalIds: [{scheme: 'imdb', value: 'nm0000142'}]});
  assert.deepEqual(sql(file, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${LA}' AND scheme='imdb_nm'`), [{trusted: 0, conflicting: 1}], 'the retracted bridge row is a rejected assertion, not a deletion');
  assert.equal(claim() ?? null, null, 'the claim of a retracted bridge key is gone');
  assert.ok(String(one(file, `SELECT provenance_json FROM person_record_external_id WHERE record_id='${LA}' AND scheme='imdb_nm'`)).includes('legacy_retraction'), 'the retraction event is kept');
  // A native key is never revoked by a removal.
  await writePerson(file, LA, {removeExternalIds: [{scheme: 'letterboxd', value: 'clint-eastwood'}]});
  assert.deepEqual(sql(file, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${LA}' AND scheme='letterboxd_person'`), [{trusted: 1, conflicting: 0}], 'a bridge removal never revokes native identity');
  // A record that first appears through the credit path carries the legacy name facts its legacy Person already holds; typed keys come from actual writes of the Person, the baseline handles history.
  const other = world();
  exec(other, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${TA}','${TA.slice(7)}',1,'${AT}');INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${TA}','tmdb','190',1,0,NULL),('${TA}','imdb','nm0000142',1,0,NULL);INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${TA}','name','Clint Eastwood',NULL);`);
  await mutateFilm(envOf(other), {id: 'film:tmdb:1', expectedRevision: 0, at: AT, film: {contractVersion: 1, canonicalIdentity: 'tmdb:1', originalTitle: 'F', externalIds: [], aliases: []}, credits: {upsert: [{personId: TA, role: 'actor'}]}});
  assert.equal(one(other, `SELECT COUNT(*) FROM person_record WHERE record_id='${TA}'`), 1, 'the credit-path record is admitted by native identity');
  assert.equal(one(other, `SELECT COUNT(*) FROM person_record_alias WHERE record_id='${TA}' AND value='Clint Eastwood'`), 1, 'and carries its legacy name');
  // review P1 #4 (1): the legacy writer deletes BEFORE it upserts, so removing and upserting the same key in one call is a replacement, not a rejection; alias schemes collapse onto the same typed key.
  const rep = world();
  await writePerson(rep, LA, {externalIds: [nativeKey(LA), {scheme: 'imdb', value: 'nm0000142', trusted: true}]});
  await writePerson(rep, LA, {externalIds: [{scheme: 'imdb', value: 'nm0000142', trusted: true}], removeExternalIds: [{scheme: 'imdb', value: 'nm0000142'}]});
  assert.deepEqual(sql(rep, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${LA}' AND scheme='imdb_nm'`), [{trusted: 1, conflicting: 0}], 'remove + upsert of one key is a replacement');
  await writePerson(rep, LA, {externalIds: [{scheme: 'imdb_nm', value: 'nm0000142', trusted: true}], removeExternalIds: [{scheme: 'imdb', value: 'nm0000142'}]});
  assert.deepEqual(sql(rep, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${LA}' AND scheme='imdb_nm'`), [{trusted: 1, conflicting: 0}], 'alias schemes that collapse to one typed key are one fact');
  assert.equal(one(rep, "SELECT person_id FROM person_key_claim WHERE scheme='imdb_nm' AND value='nm0000142'"), LA, 'its claim stays');
  // a genuine separate retraction rejects; a later observation does NOT un-reject it (no correction input, ADR 0242)
  await writePerson(rep, LA, {removeExternalIds: [{scheme: 'imdb', value: 'nm0000142'}]});
  await writePerson(rep, LA, {externalIds: [{scheme: 'imdb', value: 'nm0000142', trusted: true}]});
  assert.deepEqual(sql(rep, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${LA}' AND scheme='imdb_nm'`), [{trusted: 0, conflicting: 1}], 'a later observation never clears a rejection');
}

// ---- 1c. the legacy identity veto and bridge admission through the claims join (review P1 #1) ----
{
  const unique = (file, id, person) => writePerson(file, id, person, envOf(file)) ;
  const uniqueWrite = (file, id, externalIds) => mutatePerson(envOf(file), {id, expectedRevision: rev(file, 'person', id), at: AT, uniqueTrusted: true, person: {contractVersion: 1, roleId: id.slice(7), externalIds, aliases: []}});
  const IMDB = {scheme: 'imdb', value: 'nm0000142', trusted: true};
  const holderOf = (file, id) => one(file, `SELECT person_id FROM person_record WHERE record_id='${id}'`);
  // (a) role siblings of one native identity are ONE holder: the second record may carry the same trusted bridge key; a different human still collides.
  const file = world();
  await writePerson(file, TA, {externalIds: [nativeKey(TA), IMDB]});
  await uniqueWrite(file, TD, [nativeKey(TD), IMDB]);
  assert.equal(holderOf(file, TD), TA, 'the director record joins its native sibling');
  assert.equal(one(file, "SELECT COUNT(*) FROM person_external_id WHERE scheme='imdb' AND value='nm0000142' AND trusted=1"), 2, 'both legacy Persons carry the key (legacy stays authority)');
  assert.equal(one(file, "SELECT person_id FROM person_key_claim WHERE scheme='imdb_nm' AND value='nm0000142'"), TA, 'one holder, one claim');
  const stranger = 'person:tmdb_actor/777';
  assert.equal(await code(uniqueWrite(file, stranger, [nativeKey(stranger), IMDB])), 'film_person_precondition', 'another human holding no relation still collides');
  // (b) a compatible bridge: a record with a DIFFERENT native scheme names a key the holder's claim covers: it joins that holder; the legacy veto is relaxed under the same proof.
  await uniqueWrite(file, LA, [nativeKey(LA), IMDB]);
  assert.equal(holderOf(file, LA), TA, 'a compatible bridge admits the letterboxd record into the claim holder');
  assert.equal(one(file, "SELECT person_id FROM person_key_claim WHERE scheme='imdb_nm' AND value='nm0000142'"), TA, 'the claim stays with the holder');
  assert.equal(one(file, "SELECT person_id FROM person_key_claim WHERE scheme='letterboxd_person' AND value='clint-eastwood'"), TA, 'and the native key of the new record is the holder\'s');
  // (c) an INCOMPATIBLE bridge (the holder already holds another native identity of the same scheme) never joins; the record stays its own candidate and the legacy veto stays.
  const other = 'person:tmdb_actor/191';
  assert.equal(await code(uniqueWrite(file, other, [nativeKey(other), IMDB])), 'film_person_precondition', 'incompatible bridge: veto stays');
  await writePerson(file, other, {externalIds: [nativeKey(other), {scheme: 'imdb', value: 'nm0000142', trusted: true}]});
  assert.equal(holderOf(file, other), other, 'an incompatible bridge candidate stays its own record');
  // (d) native wins: a record whose native sibling has a holder joins THAT holder whatever its bridge key says.
  const file2 = world();
  await writePerson(file2, TA, {externalIds: [nativeKey(TA)]});
  await writePerson(file2, 'person:tmdb_actor/555', {externalIds: [nativeKey('person:tmdb_actor/555'), {scheme: 'imdb', value: 'nm0000555', trusted: true}]});
  await writePerson(file2, TD, {externalIds: [nativeKey(TD), {scheme: 'imdb', value: 'nm0000555', trusted: true}]});
  assert.equal(holderOf(file2, TD), TA, 'native sibling holder wins over a bridge claim');
  // (e) two holders claim the key (never one): nothing joins, the record is a computed candidate with its raw evidence.
  const file3 = world();
  await writePerson(file3, TA, {externalIds: [nativeKey(TA), {scheme: 'imdb', value: 'nm0000999', trusted: false}]});
  await writePerson(file3, 'person:tmdb_actor/555', {externalIds: [nativeKey('person:tmdb_actor/555'), {scheme: 'imdb', value: 'nm0000999', trusted: false}]});
  await writePerson(file3, LA, {externalIds: [nativeKey(LA), {scheme: 'imdb', value: 'nm0000999', trusted: true}]});
  assert.equal(holderOf(file3, LA), LA, 'no single holder: the record stays its own candidate');
  assert.equal(one(file3, `SELECT COUNT(*) FROM person_record_external_id WHERE record_id='${LA}' AND scheme='imdb_nm'`), 1, 'its raw evidence is kept');
  // (g) review P1.1 residual: the claims lookup is not the resolver's decision. A holds trusted Wikidata Q42 + IMDb nm0000142; L carries Q42 (claimed) and a DIFFERENT IMDb nm0000999 (unclaimed): the shared resolver calls that conflicting_keys, so L stays its own candidate and its raw evidence is kept.
  const file4 = world();
  const Q42 = {scheme: 'wikidata', value: 'Q42', trusted: true};
  await writePerson(file4, TA, {externalIds: [nativeKey(TA), Q42, {scheme: 'imdb', value: 'nm0000142', trusted: true}]});
  await writePerson(file4, LA, {externalIds: [nativeKey(LA), Q42, {scheme: 'imdb', value: 'nm0000999', trusted: true}]});
  assert.equal(holderOf(file4, LA), LA, 'a claimed key plus a conflicting unclaimed key never joins');
  assert.equal(one(file4, `SELECT COUNT(*) FROM person_record_external_id WHERE record_id='${LA}' AND ((scheme='wikidata' AND value='Q42') OR (scheme='imdb_nm' AND value='nm0000999'))`), 2, 'raw assertions are kept');
  assert.equal(await code(uniqueWrite(file4, 'person:actor/someone-else', [nativeKey('person:actor/someone-else'), Q42, {scheme: 'imdb', value: 'nm0000888', trusted: true}])), 'film_person_precondition', 'the legacy veto stays for a non-joined holder');
  // the same facts without the conflicting key DO join (a genuine compatible bridge through the same resolver)
  const file5 = world();
  await writePerson(file5, TA, {externalIds: [nativeKey(TA), Q42, {scheme: 'imdb', value: 'nm0000142', trusted: true}]});
  await writePerson(file5, LA, {externalIds: [nativeKey(LA), Q42, {scheme: 'imdb', value: 'nm0000142', trusted: true}]});
  assert.equal(holderOf(file5, LA), TA, 'consistent bridge keys admit the record');
  // a key nobody claims yet, shared with an existing holder, still joins when nothing contradicts it (the lookup is evidence, not claims)
  const file6 = world();
  await writePerson(file6, TA, {externalIds: [nativeKey(TA), {scheme: 'imdb', value: 'nm0000142', trusted: false}]});
  await writePerson(file6, LA, {externalIds: [nativeKey(LA), {scheme: 'imdb', value: 'nm0000142', trusted: true}]});
  assert.equal(holderOf(file6, LA), LA, 'a bridge asserted by only one side (the other untrusted) proposes nothing');
  // a competing fact written between the read and the commit fails the whole batch (the fence on the facts the decision stood on); the replan then sees both holders of the key and leaves the record its own
  const file10 = world();
  await writePerson(file10, TA, {externalIds: [nativeKey(TA), Q42]});
  await writePerson(file10, 'person:tmdb_actor/555', {externalIds: [nativeKey('person:tmdb_actor/555')]});
  const late = {done: false};
  const racing = envOf(file10, {onBatch: async () => { if (!late.done) { late.done = true; exec(file10, `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES ('person:tmdb_actor/555','person:tmdb_actor/555','wikidata','Q42',1,0,'tmdb','bridge','${AT}','{}');`); } }});
  assert.equal(await code(writePerson(file10, LA, {externalIds: [nativeKey(LA), Q42]}, racing)), 'film_person_precondition', 'a competing key row written after the read fails the batch');
  assert.equal(holderOf(file10, LA) ?? null, null, 'nothing of the failed write is stored');
  await writePerson(file10, LA, {externalIds: [nativeKey(LA), Q42]});
  assert.equal(holderOf(file10, LA), LA, 'the replan sees two holders of the key: the record stays its own');
  // (i) review round 2, closure: A holds Q42 + IMDb nm0000142, a SEPARATE holder B also holds that IMDb key; the incoming L carries only Q42. The IMDb key reached through A competes with B, so the shared resolver over the whole closure keeps L its own record.
  const seedKey = (f, record, scheme, value) => exec(f, `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES ('${record}','${record}','${scheme}','${value}',1,0,'tmdb','bridge','${AT}','{}');`);
  const B = 'person:actor/someone-else';
  const file11 = world();
  await writePerson(file11, TA, {externalIds: [nativeKey(TA), Q42]});
  await writePerson(file11, B, {externalIds: [nativeKey(B)]});
  seedKey(file11, TA, 'imdb_nm', 'nm0000142'); seedKey(file11, B, 'imdb_nm', 'nm0000142');
  await writePerson(file11, LA, {externalIds: [nativeKey(LA), Q42]});
  assert.equal(holderOf(file11, LA), LA, 'transitive competing evidence (A/B share an IMDb key) is part of the neighborhood: no union');
  // a competing key written outside the read holders while planning fails the batch (the fence covers every lookup of the closure)
  const file12 = world();
  await writePerson(file12, TA, {externalIds: [nativeKey(TA), Q42]});
  seedKey(file12, TA, 'imdb_nm', 'nm0000142');
  await writePerson(file12, B, {externalIds: [nativeKey(B)]});
  const late2 = {done: false};
  const racing2 = envOf(file12, {onBatch: async () => { if (!late2.done) { late2.done = true; seedKey(file12, B, 'imdb_nm', 'nm0000142'); } }});
  assert.equal(await code(writePerson(file12, LA, {externalIds: [nativeKey(LA), Q42]}, racing2)), 'film_person_precondition', 'a key discovered through the closure is fenced');
  // (f) before migration 0058 the veto is exactly the legacy one: the sibling collides.
  const legacy = legacyWorld();
  await writePerson(legacy, TA, {externalIds: [IMDB]});
  assert.equal(await code(uniqueWrite(legacy, TD, [IMDB])), 'film_person_precondition', 'legacy world keeps the unconditional veto');
}

// ---- 1d. the causal delta of the S3 contract over the REAL writers (review P1 #4) ----
// The S3 manifest compares live Person revisions with the baseline plan's, so every shadow write that changes evidence or credits of a record must revise its CURRENT holder, and a record that joins another Person must revise the FORMER holder (the
// legacy Person it was) too. No explicit `changedRecordIds` is passed: the seeds come from the manifest alone, and the closure reaches the other side of a key.
{
  const R = await import('../src/domain/canonical-person-reconciliation.js');
  const readInput = file => {
    const persons = sql(file, 'SELECT record_id FROM person_record ORDER BY record_id').map(row => ({id: row.record_id, original: null, aliases: [], localization: null}));
    return {
      persons,
      externalIds: sql(file, 'SELECT record_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id ORDER BY record_id,scheme,value').map(row => ({recordId: row.record_id, scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1, obtained: row.obtained})),
      credits: sql(file, 'SELECT DISTINCT film_id,record_id,role FROM film_person_credit_record ORDER BY film_id,record_id,role').map(row => ({filmId: row.film_id, personId: row.record_id, role: row.role})),
      films: sql(file, 'SELECT id,canonical_identity FROM film ORDER BY id').map(row => ({id: row.id, verified: /^tmdb(_tv)?:[0-9]+$/.test(row.canonical_identity ?? '')})),
      decisions: []
    };
  };
  const membershipOf = file => Object.fromEntries(sql(file, 'SELECT record_id,person_id FROM person_record ORDER BY record_id').map(row => [row.record_id, row.person_id]));
  const revisionsOf = file => Object.fromEntries([...new Set(Object.values(membershipOf(file)))].map(id => [id, rev(file, 'person', id)]));
  const baselineOf = file => R.planReconciliation(readInput(file), {membership: membershipOf(file), revisions: revisionsOf(file)});
  const deltaOf = (baseline, file) => R.planDelta(baseline, readInput(file), {membership: membershipOf(file), revisions: revisionsOf(file)});
  const Q42 = {scheme: 'wikidata', value: 'Q42', trusted: true};
  const P555 = 'person:tmdb_actor/555';
  const file = world();
  await writePerson(file, TA, {externalIds: [nativeKey(TA), Q42]});
  await writePerson(file, P555, {externalIds: [nativeKey(P555)]});
  await writePerson(file, LA, {externalIds: [nativeKey(LA)]});
  // (1) evidence added to a record: its holder is revised, so the record is a seed and the closure reaches the other holder of the key
  let baseline = await baselineOf(file);
  await writePerson(file, P555, {externalIds: [nativeKey(P555), Q42]});
  let delta = await deltaOf(baseline, file);
  assert.ok(delta.seeds.includes(P555), 'a key added to a record makes it a seed through the manifest alone');
  assert.ok(delta.closure.recordIds.includes(TA), 'the closure reaches the other holder of the key');
  assert.ok(!delta.closure.recordIds.includes(LA), 'a record that shares nothing stays outside the closure');
  // (2) a genuine retraction: the record is a seed and the OLD side of the retracted key is still in the closure
  baseline = await baselineOf(file);
  await writePerson(file, P555, {externalIds: [], removeExternalIds: [Q42]});
  delta = await deltaOf(baseline, file);
  assert.ok(delta.seeds.includes(P555), 'a retraction is visible as a changed holder revision');
  assert.ok(delta.closure.recordIds.includes(TA), 'the old side of the retracted key is in the closure');
  // (3) a credit write revises the credited holder: the credited record is a seed
  baseline = await baselineOf(file);
  await filmWrite(file, 'film:tmdb:41', {upsert: [{personId: LA, role: 'actor'}]});
  delta = await deltaOf(baseline, file);
  assert.ok(delta.seeds.includes(LA), 'a credit change makes the credited record a seed');
  // (4) a record joins another holder (native sibling): the CURRENT holder and the FORMER holder (the legacy Person it was) are both revised, and the joined record is a seed
  baseline = await baselineOf(file);
  const before = {holder: rev(file, 'person', TA), former: rev(file, 'person', TD)};
  await writePerson(file, TD, {externalIds: [nativeKey(TD)]});
  assert.equal(one(file, `SELECT person_id FROM person_record WHERE record_id='${TD}'`), TA, 'the director record joins its native sibling');
  assert.ok(rev(file, 'person', TA) > before.holder, 'the current holder is revised');
  assert.ok(rev(file, 'person', TD) > before.former, 'the former holder (the legacy Person) is revised');
  delta = await deltaOf(baseline, file);
  assert.ok(delta.seeds.includes(TD) && delta.seeds.includes(TA), 'the new record and every record of the revised holder are seeds');
  // (5) a write that changes nothing is not a change: seeds stay empty
  baseline = await baselineOf(file);
  delta = await deltaOf(baseline, file);
  assert.deepEqual(delta.seeds, [], 'no write, no seed');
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

// ---- 5b. credit lifecycle: origin-aware retraction, same-batch remove + upsert, lossless Film merge (AIR-755 review P1 #2) ----
{
  const file = world();
  await writePerson(file, TA, {externalIds: [nativeKey(TA)]});
  const F1 = 'film:tmdb:1', F2 = 'film:tmdb:2';
  exec(file, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('${F2}',1,NULL,'${AT}');`);
  const credit = (film, extra = {}) => mutateFilm(envOf(file), {id: film, expectedRevision: rev(file, 'film', film), at: AT, film: {contractVersion: 1, canonicalIdentity: film === F1 ? 'tmdb:1' : null, originalTitle: 'F', externalIds: [], aliases: []}, ...extra});
  await credit(F1, {credits: {upsert: [{personId: TA, role: 'actor', ordinal: 7}]}});
  assert.deepEqual(sql(file, `SELECT source,source_ordinal,character FROM film_person_credit_record WHERE film_id='${F1}'`), [{source: 'legacy', source_ordinal: 7, character: null}], 'the legacy origin and its display ordinal are recorded as such, with the character unknown');
  // Remove and upsert of the same pair in ONE call: the legacy credit and its mirror both survive.
  await credit(F1, {credits: {remove: [{personId: TA, role: 'actor'}], upsert: [{personId: TA, role: 'actor', ordinal: 3}]}});
  assert.equal(one(file, `SELECT ordinal FROM film_person_credit WHERE film_id='${F1}'`), 3);
  assert.deepEqual(sql(file, `SELECT source,source_ordinal FROM film_person_credit_record WHERE film_id='${F1}'`), [{source: 'legacy', source_ordinal: 3}], 'remove + upsert in one call leaves the credit mirrored');
  // Two characters of one record and role from a named source are two contributions, and a legacy removal retracts only the legacy origin.
  exec(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${F1}','${TA}','${TA}','actor','tmdb',0,'Alpha','a','${AT}'),('${F1}','${TA}','${TA}','actor','tmdb',4,'Beta','b','${AT}');`);
  await credit(F1, {credits: {remove: [{personId: TA, role: 'actor'}]}});
  assert.deepEqual(sql(file, `SELECT source,source_ordinal,character FROM film_person_credit_record WHERE film_id='${F1}' ORDER BY source_ordinal`), [{source: 'tmdb', source_ordinal: 0, character: 'Alpha'}, {source: 'tmdb', source_ordinal: 4, character: 'Beta'}], 'a legacy removal never deletes another source contribution');
  // Merge: the retired Film holds Beta at ordinal 4 and a legacy row; the survivor holds Alpha at 0. Nothing is lost, no source ordinal is rewritten.
  await credit(F2, {credits: {upsert: [{personId: TA, role: 'actor'}]}});
  exec(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${F2}','${TA}','${TA}','actor','tmdb',9,'Gamma','g','${AT}'),('${F2}','${TA}','${TA}','actor','tmdb',0,'Alpha','a','${AT}');`);
  await mergeFilms(envOf(file), {from: F2, to: F1, expected: {from: rev(file, 'film', F2), to: rev(file, 'film', F1)}, at: AT, evidence: {verified: true}});
  assert.deepEqual(sql(file, `SELECT source,source_ordinal,character FROM film_person_credit_record WHERE film_id='${F1}' AND source='tmdb' ORDER BY source_ordinal`), [{source: 'tmdb', source_ordinal: 0, character: 'Alpha'}, {source: 'tmdb', source_ordinal: 4, character: 'Beta'}, {source: 'tmdb', source_ordinal: 9, character: 'Gamma'}], 'every named-source contribution survives with its original ordinal; the identical one is not duplicated');
  assert.equal(one(file, `SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='${F2}'`), 0);
  assert.equal(one(file, `SELECT COUNT(*) FROM film_person_credit WHERE film_id='${F1}' AND person_id='${TA}'`), 1, 'the legacy credit of the retired Film was adopted');
  assert.equal(one(file, `SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='${F1}' AND source='legacy'`), 0, 'the legacy origin is not mirrored over a named-source contribution of the same record and role');
}

// ---- 5b2. equal stored identity with a different payload is a conflict, never a silent loss (review follow-up) ----
{
  const file = world();
  await writePerson(file, TA, {externalIds: [nativeKey(TA)]});
  const F1 = 'film:tmdb:1', F2 = 'film:tmdb:2';
  exec(file, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('${F2}',1,NULL,'${AT}');`);
  const credit = (film, extra = {}) => mutateFilm(envOf(file), {id: film, expectedRevision: rev(file, 'film', film), at: AT, film: {contractVersion: 1, canonicalIdentity: film === F1 ? 'tmdb:1' : null, originalTitle: 'F', externalIds: [], aliases: []}, ...extra});
  await credit(F1, {credits: {upsert: [{personId: TA, role: 'actor'}]}});
  await credit(F2, {credits: {upsert: [{personId: TA, role: 'actor'}]}});
  const row = (film, character) => `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${film}','${TA}','${TA}','actor','tmdb',2,'${character}','v','${AT}');`;
  exec(file, row(F1, 'Alpha') + row(F2, 'Different'));
  const before = JSON.stringify(sql(file, 'SELECT film_id,record_id,role,source,source_ordinal,character FROM film_person_credit_record ORDER BY 1,2,3,4,5'));
  const refused = await code(mergeFilms(envOf(file), {from: F2, to: F1, expected: {from: rev(file, 'film', F2), to: rev(file, 'film', F1)}, at: AT, evidence: {verified: true}}));
  assert.equal(refused, 'person_credit_conflict', 'the same identity with another character is a conflict');
  assert.equal(JSON.stringify(sql(file, 'SELECT film_id,record_id,role,source,source_ordinal,character FROM film_person_credit_record ORDER BY 1,2,3,4,5')), before, 'nothing was dropped or rewritten');
  assert.equal(one(file, `SELECT COUNT(*) FROM film WHERE id='${F2}'`), 1, 'the retired Film is untouched');
  // The same identity with the same payload is one fact: the merge goes through and keeps one row.
  exec(file, `UPDATE film_person_credit_record SET character='Alpha' WHERE film_id='${F2}' AND source='tmdb';`);
  await mergeFilms(envOf(file), {from: F2, to: F1, expected: {from: rev(file, 'film', F2), to: rev(file, 'film', F1)}, at: AT, evidence: {verified: true}});
  assert.equal(one(file, `SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='${F1}' AND source='tmdb' AND source_ordinal=2`), 1);
}

// ---- 5b3. verification points of the credit contract (coordinator follow-up) ----
{
  const file = world();
  await writePerson(file, TA, {externalIds: [nativeKey(TA)]});
  const F1 = 'film:tmdb:1', F2 = 'film:tmdb:2';
  exec(file, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('${F2}',1,NULL,'${AT}');`);
  const credit = (film, extra = {}) => mutateFilm(envOf(file), {id: film, expectedRevision: rev(file, 'film', film), at: AT, film: {contractVersion: 1, canonicalIdentity: film === F1 ? 'tmdb:1' : null, originalTitle: 'F', externalIds: [], aliases: []}, ...extra});
  await credit(F1, {credits: {upsert: [{personId: TA, role: 'actor'}]}});
  await credit(F2, {credits: {upsert: [{personId: TA, role: 'actor'}]}});
  const ins = (film, value) => `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${film}','${TA}','${TA}','actor','tmdb',2,'C',${value},'${AT}');`;
  // NULL against a value is a conflict (null-safe comparison), not an identical contribution.
  exec(file, ins(F1, 'NULL') + ins(F2, "'x'"));
  const input = () => ({from: F2, to: F1, expected: {from: rev(file, 'film', F2), to: rev(file, 'film', F1)}, at: AT, evidence: {verified: true}});
  assert.equal(await code(mergeFilms(envOf(file), input())), 'person_credit_conflict', 'a source_value NULL against a value is a conflict');
  // A conflict that arrives AFTER the pre-read (the batch assertion): atomic rollback, nothing written. The code is the writer's generic assertion code, not person_credit_conflict.
  exec(file, `UPDATE film_person_credit_record SET source_value='x' WHERE film_id='${F1}' AND source='tmdb';`);
  const before = JSON.stringify(sql(file, 'SELECT film_id,record_id,role,source,source_ordinal,character,source_value FROM film_person_credit_record ORDER BY 1,2,3,4,5'));
  const late = {done: false};
  const env = envOf(file, {onBatch: async () => { if (!late.done) { late.done = true; exec(file, `UPDATE film_person_credit_record SET source_value='changed' WHERE film_id='${F2}' AND source='tmdb';`); } }});
  const refused = await code(mergeFilms(env, input()));
  assert.ok(refused && refused !== 'person_credit_conflict', 'a conflict after the pre-read is refused by the in-batch assertion with the generic precondition code (' + refused + ')');
  assert.equal(one(file, `SELECT COUNT(*) FROM film WHERE id='${F2}'`), 1, 'the retired Film is untouched: atomic rollback');
  assert.equal(JSON.stringify(sql(file, 'SELECT film_id,record_id,role,source,source_ordinal,character,source_value FROM film_person_credit_record ORDER BY 1,2,3,4,5')).includes('changed'), true);
  assert.equal(one(file, `SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='${F1}'`), Number(JSON.parse(before).filter(row => row.film_id === F1).length), 'the survivor gained no row');
  // Retracting the last richer contribution leaves the legacy credit represented again after the next credit write of that pair.
  exec(file, `DELETE FROM film_person_credit_record WHERE film_id='${F1}';`);
  assert.equal(one(file, `SELECT COUNT(*) FROM film_person_credit WHERE film_id='${F1}'`), 1, 'the legacy credit survives');
  await credit(F1, {credits: {upsert: [{personId: TA, role: 'actor'}]}});
  assert.deepEqual(sql(file, `SELECT source FROM film_person_credit_record WHERE film_id='${F1}'`), [{source: 'legacy'}], 'the surviving legacy credit is represented again once no richer contribution holds the slot');
}

// ---- 5c. the existing receipted person_state path mirrors its aliases and revises the CURRENT holder (review P1 #3) ----
{
  const file = world();
  await writePerson(file, TA, {externalIds: [nativeKey(TA)]});
  await writePerson(file, TD, {externalIds: [nativeKey(TD)]});
  assert.equal(one(file, `SELECT person_id FROM person_record WHERE record_id='${TD}'`), TA, 'the director record joined the actor holder');
  const holderBefore = () => rev(file, 'person', TA);
  const loc = {dimension: 'localization', status: 'provisional', updatedAt: AT, source: 'wikidata', sourceVersion: 'provisional', provenance: {value: 'Клинт'}, value: 'Клинт', nextAction: 'keep_provisional'};
  // A reviewed owner value first; a later provisional value is held and its text becomes a legacy alias (the only path that writes person_alias here).
  const reviewed = {...loc, status: 'reviewed', source: 'owner', sourceVersion: 'owner', value: 'Клинт Иствуд', provenance: {authority: 'owner', value: 'Клинт Иствуд'}, nextAction: 'keep_reviewed'};
  await recordPersonState(envOf(file), {id: TD, expectedRevision: rev(file, 'person', TD), at: AT, requestId: 'r-state-0', person: {localization: reviewed}});
  const before = holderBefore();
  const out = await recordPersonState(envOf(file), {id: TD, expectedRevision: rev(file, 'person', TD), at: AT, requestId: 'r-state-1', person: {localization: loc}});
  assert.equal(out.already, false);
  assert.ok(Number(one(file, `SELECT COUNT(*) FROM person_alias WHERE person_id='${TD}'`)) >= 1, 'the legacy alias exists');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record_alias WHERE record_id='${TD}' AND value='Клинт'`), 1, 'the legacy alias is mirrored on the record in the same batch');
  assert.equal(one(file, `SELECT person_id FROM person_record_alias WHERE record_id='${TD}' AND value='Клинт'`), TA, 'the mirror names the current holder');
  assert.ok(rev(file, 'person', TA) > before, 'the holder, not only the source record, is revised, so a stale merge or split proof fails closed');
  // A migration arriving between the read and the commit rolls the batch back (legacy world).
  const legacy = legacyWorld();
  const racing = {done: false};
  const env = envOf(legacy, {onBatch: async () => { if (!racing.done) { racing.done = true; exec(legacy, 'CREATE TABLE person_record (record_id TEXT PRIMARY KEY);'); } }});
  await writePerson(legacy, TA, {externalIds: [nativeKey(TA)]});
  const refused = await code(recordPersonState(env, {id: TA, expectedRevision: rev(legacy, 'person', TA), at: AT, requestId: 'r-state-2', person: {localization: loc}}));
  assert.ok(refused, 'the absent proof fails the batch once the schema appears');
  assert.equal(one(legacy, `SELECT COUNT(*) FROM person_alias WHERE person_id='${TA}'`), 0, 'no legacy alias without its shadow');
}

// ---- 5e. the native-record admission fence stays within D1's 100 bound parameters per statement ----
{
  const TA = 'person:tmdb_actor/555';
  const Q42 = {scheme: 'wikidata', value: 'Q42', trusted: true};
  const stored = (f, id, keys) => exec(f, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${AT}');` + keys.map(([scheme, value]) => `INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${id}','${scheme}','${value}',1,0,NULL);`).join(''));
  const holder = (f, id) => one(f, `SELECT person_id FROM person_record WHERE record_id='${id}'`);
  const seed = async (f) => { await writePerson(f, TA, {externalIds: [nativeKey(TA), Q42, {scheme: 'imdb', value: 'nm0000999', trusted: true}]}); };
  // a record whose evidence neighborhood names 50 native-capable keys (100 native record ids) still commits under D1's 100 bound parameters per statement
  const wide = world();
  await seed(wide);
  const keys = Array.from({length: 49}, (_, index) => ({scheme: 'tmdb', value: String(8000 + index), trusted: false}));
  await writePerson(wide, 'person:actor/9000', {externalIds: [nativeKey('person:actor/9000'), Q42, {scheme: 'imdb', value: 'nm0000999', trusted: true}, ...keys]}, envOf(wide, {maxBinds: 100}));
  assert.equal(one(wide, `SELECT COUNT(*) FROM person_record WHERE record_id='person:actor/9000'`), 1, 'the wide-neighborhood write committed under 100 binds');
}

// ---- 5d. integrated parity: every fact the standing writers commit to the legacy authority has its shadow, across ALL writer paths (review P1 #2 and #3) ----
// Behavioral inventory, not a file scan: one world is driven through every standing writer entry point (the Person writer, credit upsert and removal, a Film merge, the receipted person_state path, and a credit-only and a state-only FIRST admission of a legacy Person
// that has no record yet), then the legacy authority is compared with the shadow fact by fact: no legacy key, alias, credit or touched Person may lack its shadow, and each writer's record is a seed of the S3 delta through the manifest alone.
{
  const R = await import('../src/domain/canonical-person-reconciliation.js');
  const {typedLegacyKey} = await import('../src/canonical-person-key.js');
  const file = world();
  const Q = {scheme: 'wikidata', value: 'Q42', trusted: true};
  const legacyOnly = (id, keys) => exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${AT}');` + keys.map(([scheme, value]) => `INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${id}','${scheme}','${value}',1,0,NULL);`).join('') + `INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${id}','name','Alias of ${id.slice(7)}',NULL);`);
  const membershipOf = () => Object.fromEntries(sql(file, 'SELECT record_id,person_id FROM person_record ORDER BY record_id').map(row => [row.record_id, row.person_id]));
  const revisionsOf = () => Object.fromEntries([...new Set(Object.values(membershipOf()))].map(id => [id, rev(file, 'person', id)]));
  const inputOf = () => ({
    persons: sql(file, 'SELECT record_id FROM person_record ORDER BY record_id').map(row => ({id: row.record_id, original: null, aliases: [], localization: null})),
    externalIds: sql(file, 'SELECT record_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id ORDER BY record_id,scheme,value').map(row => ({recordId: row.record_id, scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1, obtained: row.obtained})),
    credits: sql(file, 'SELECT DISTINCT film_id,record_id,role FROM film_person_credit_record ORDER BY film_id,record_id,role').map(row => ({filmId: row.film_id, personId: row.record_id, role: row.role})),
    films: sql(file, 'SELECT id,canonical_identity FROM film ORDER BY id').map(row => ({id: row.id, verified: /^tmdb(_tv)?:[0-9]+$/.test(row.canonical_identity ?? '')})),
    decisions: []
  });
  await writePerson(file, TA, {externalIds: [nativeKey(TA), Q], aliases: [{kind: 'name', value: 'Clint Eastwood'}]});
  await writePerson(file, LA, {externalIds: [nativeKey(LA), {scheme: 'imdb', value: 'nm0000142', trusted: true}], aliases: [{kind: 'name', value: 'Клинт Иствуд'}]});
  await writePerson(file, TD, {externalIds: [nativeKey(TD)]});
  const baseline = await R.planReconciliation(inputOf(), {membership: membershipOf(), revisions: revisionsOf()});
  const F1 = 'film:tmdb:51', F2 = 'film:tmdb:52';
  await filmWrite(file, F1, {upsert: [{personId: TA, role: 'actor'}, {personId: LA, role: 'actor'}, {personId: TD, role: 'director'}]});
  await filmWrite(file, F1, {remove: [{personId: LA, role: 'actor'}]});
  await filmWrite(file, F1, {upsert: [{personId: LA, role: 'actor'}]});
  // a credit-only FIRST admission: legacy Persons that have no record yet are credited
  const CO = 'person:role/credit-only', ST = 'person:role/state-only';
  // the actual legacy data shape (production census 2026-12-07): `letterboxd-role` keys, unmapped, no typed external id
  legacyOnly(CO, [['letterboxd-role', 'actor/credit-only']]);
  legacyOnly(ST, [['letterboxd-role', 'actor/state-only']]);
  await filmWrite(file, F2, {upsert: [{personId: CO, role: 'actor'}]});
  // a state-only FIRST admission: the receipted person_state path on a legacy Person that has no record
  const loc = {dimension: 'localization', status: 'provisional', updatedAt: AT, source: 'wikidata', sourceVersion: 'provisional', provenance: {value: 'Стейт'}, value: 'Стейт', nextAction: 'keep_provisional'};
  const reviewed = {...loc, status: 'reviewed', source: 'owner', sourceVersion: 'owner', value: 'Стейт Овнер', provenance: {authority: 'owner', value: 'Стейт Овнер'}, nextAction: 'keep_reviewed'};
  await recordPersonState(envOf(file), {id: ST, expectedRevision: rev(file, 'person', ST), at: AT, requestId: 'r-parity-0', person: {localization: reviewed}});
  await recordPersonState(envOf(file), {id: ST, expectedRevision: rev(file, 'person', ST), at: AT, requestId: 'r-parity-1', person: {localization: loc}});
  // a Film merge moving credits
  await filmWrite(file, 'film:tmdb:53', {upsert: [{personId: TA, role: 'actor'}]});
  exec(file, 'DELETE FROM film_search_term; DELETE FROM film_search_sort;');
  await mergeFilms(envOf(file), {from: 'film:tmdb:53', to: F1, expected: {from: rev(file, 'film', 'film:tmdb:53'), to: rev(file, 'film', F1)}, at: AT, evidence: {verified: true}});
  // parity, fact by fact
  for (const person of sql(file, 'SELECT id FROM person ORDER BY id')) assert.ok(one(file, `SELECT COUNT(*) FROM person_record WHERE record_id='${person.id}'`) >= 1 || one(file, `SELECT COUNT(*) FROM person_redirect WHERE from_id='${person.id}'`) >= 1, person.id + ' has no record (a standing writer committed it without its shadow)');
  for (const row of sql(file, 'SELECT person_id,scheme,value FROM person_external_id ORDER BY person_id,scheme,value')) {
    const typed = typedLegacyKey(row.scheme, row.value);
    if (!typed) continue;
    assert.equal(one(file, `SELECT COUNT(*) FROM person_record_external_id WHERE record_id='${row.person_id}' AND scheme='${typed.scheme}' AND value='${typed.value}'`), 1, row.person_id + ' legacy key ' + row.scheme + ':' + row.value + ' has no shadow evidence row');
  }
  for (const row of sql(file, 'SELECT person_id,value FROM person_alias ORDER BY person_id,value')) assert.ok(one(file, `SELECT COUNT(*) FROM person_record_alias WHERE record_id='${row.person_id}' AND value='${row.value.replace(/'/g, "''")}'`) >= 1, row.person_id + ' legacy alias ' + row.value + ' has no shadow alias');
  for (const row of sql(file, 'SELECT film_id,person_id,role FROM film_person_credit ORDER BY film_id,person_id,role')) assert.ok(one(file, `SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='${row.film_id}' AND record_id='${row.person_id}' AND role='${row.role}'`) >= 1, row.film_id + ' ' + row.person_id + ' ' + row.role + ' legacy credit has no shadow credit');
  // every record the writers touched is a seed of the S3 delta through the manifest alone (no explicit ids)
  const delta = await R.planDelta(baseline, inputOf(), {membership: membershipOf(), revisions: revisionsOf()});
  for (const id of [TA, LA, TD, CO, ST]) assert.ok(delta.seeds.includes(id), id + ' is not a seed of the causal delta');
}

// ---- 6. ADR 0249: a Film credit list of the catalog's real size is one atomic batch whose statement count does not depend on the list ----
{
  // 129 is the largest stored credit list of the catalog (production census 2026-12-07); the former 50-credit bound is gone.
  const sizes = [];
  // The constant count is the writer's own contract: the search index fences and unit rows (AIR-982 S2) grow with the list and are not counted.
  for (const [count, indexed] of [[5, false], [129, false], [129, true]]) {
    const file = world();
    if (!indexed) exec(file, 'DROP TABLE person_search_term; DROP TABLE person_search_sort; DROP TABLE person_search_state;');
    const ids = Array.from({length: count}, (_, i) => 'person:tmdb_actor/' + (7000 + i));
    for (const id of ids) await writePerson(file, id, {externalIds: [nativeKey(id)]});
    const seen = [];
    const env = envOf(file, {maxBinds: 100, onBatch: async statements => { seen.push(statements.filter(item => !isIndexStatement(item.text)).length); }});
    await filmWrite(file, 'film:tmdb:900', {upsert: ids.map(personId => ({personId, role: 'actor'}))}, env);
    sizes.push(Math.max(...seen));
    assert.equal(one(file, "SELECT COUNT(*) FROM film_person_credit WHERE film_id='film:tmdb:900'"), count, count + ' credits stored');
    assert.deepEqual(sql(file, "SELECT person_id FROM film_person_credit WHERE film_id='film:tmdb:900' ORDER BY ordinal").map(row => row.person_id), ids, 'billing order kept as the ordinals');
    assert.equal(one(file, "SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='film:tmdb:900' AND source='legacy'"), count, 'every credit is mirrored in the shadow');
    // a second write of the same list changes nothing and a removal of half of it is one statement too
    await filmWrite(file, 'film:tmdb:900', {upsert: ids.map(personId => ({personId, role: 'actor'}))}, env);
    assert.equal(one(file, "SELECT COUNT(*) FROM film_person_credit WHERE film_id='film:tmdb:900'"), count, 'replay adds no credit');
    await filmWrite(file, 'film:tmdb:900', {remove: ids.slice(0, count >> 1).map(personId => ({personId, role: 'actor'}))}, env);
    assert.equal(one(file, "SELECT COUNT(*) FROM film_person_credit WHERE film_id='film:tmdb:900'"), count - (count >> 1), 'half removed');
    assert.equal(one(file, "SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='film:tmdb:900' AND source='legacy'"), count - (count >> 1), 'the legacy shadow follows the removal');
  }
  assert.equal(sizes[2], sizes[1], 'the writer adds the same own statements with the index tables');
  assert.equal(sizes[0], sizes[1], 'the statement count of the batch does not grow with the credit list (' + sizes.join(' vs ') + ')');
}

// ---- 6b. ADR 0249 review: the ordered-list contract of the credit upsert (existing keeps its ordinal, explicit takes it, implicit appends AT ITS POSITION) holds for mixed lists ----
{
  const file = world();
  const P = n => 'person:tmdb_actor/' + (8000 + n);
  for (let n = 0; n < 8; n++) await writePerson(file, P(n), {externalIds: [nativeKey(P(n))]});
  const ordinals = () => Object.fromEntries(sql(file, "SELECT person_id,ordinal FROM film_person_credit WHERE film_id='film:tmdb:910'").map(row => [row.person_id.slice(-1), row.ordinal]));
  await filmWrite(file, 'film:tmdb:910', {upsert: [{personId: P(0), role: 'actor'}]});
  // the reviewer's case: [implicit A, explicit B at 7] over an existing credit at ordinal 0 is A=1, B=7 (not B=7, A=8)
  await filmWrite(file, 'film:tmdb:910', {upsert: [{personId: P(1), role: 'actor'}, {personId: P(2), role: 'actor', ordinal: 7}]});
  assert.deepEqual(ordinals(), {0: 0, 1: 1, 2: 7});
  // the other order, interleaved runs, a repeated pair (first occurrence wins) and an existing credit that keeps its ordinal
  await filmWrite(file, 'film:tmdb:910', {upsert: [{personId: P(3), role: 'actor', ordinal: 20}, {personId: P(4), role: 'actor'}, {personId: P(5), role: 'actor', ordinal: 3}, {personId: P(6), role: 'actor'}, {personId: P(7), role: 'actor'}, {personId: P(4), role: 'actor', ordinal: 99}, {personId: P(2), role: 'actor', ordinal: 50}]});
  assert.deepEqual(ordinals(), {0: 0, 1: 1, 2: 7, 3: 20, 4: 21, 5: 3, 6: 22, 7: 23});
}

// ---- 7. ADR 0249: the evidence neighborhood is read complete; a snapshot that never settles is a technical failure, never a self-admission ----
{
  // A holder whose single record carries 700 evidence rows (beyond the former 600-row, 200-key and 6-round ceilings; the untrusted rows propose nothing but each key is looked up in the closure): a new record carrying the two bridge keys joins it,
  // judged on the whole neighborhood, under 100 binds.
  const file = world();
  const H = 'person:actor/h0', at = '2026-12-01T10:00:00.000Z';
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${H}','h0',1,'${at}');`
    + `INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${H}','${H}','letterboxd','${at}','${at}');`
    + `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES ('${H}','${H}','imdb_nm','nm0000777',1,0,'seed','credit','${at}',NULL),('${H}','${H}','wikidata','Q777',1,0,'seed','credit','${at}',NULL);`
    + Array.from({length: 700}, (_, i) => `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES ('${H}','${H}','imdb_nm','x${i}',0,0,'seed','credit','${at}',NULL);`).join(''));
  const NEW = 'person:tmdb_actor/4242';
  await writePerson(file, NEW, {externalIds: [nativeKey(NEW), {scheme: 'imdb_nm', value: 'nm0000777', trusted: true}, {scheme: 'wikidata', value: 'Q777', trusted: true}]}, envOf(file, {maxBinds: 100}));
  assert.equal(one(file, `SELECT person_id FROM person_record WHERE record_id='${NEW}'`), H, 'a 700-row neighborhood is judged whole and the record joins its human (no truncated-sample self-admission)');
}
{
  // A snapshot that is not stable on every attempt is a retryable technical failure of the write, not a self-admission of the record.
  const file = world();
  const A = 'person:actor/stable', B = 'person:tmdb_actor/5151', at = '2026-12-01T10:00:00.000Z';
  await writePerson(file, A, {externalIds: [nativeKey(A), {scheme: 'imdb_nm', value: 'nm0000515', trusted: true}]});
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record_external_id WHERE record_id='${A}' AND scheme='imdb_nm' AND value='nm0000515'`), 1, 'the holder carries the shared key');
  // every read of the holder revisions finds the holder moved by a competing write: the snapshot never settles
  const racing = envOf(file, {onQuery: async text => { if (/SELECT id,revision FROM canonical_revision WHERE kind='person'/.test(text)) exec(file, `INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${A}',1,'${at}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`); }});
  assert.equal(await code(writePerson(file, B, {externalIds: [nativeKey(B), {scheme: 'imdb_nm', value: 'nm0000515', trusted: true}]}, racing)), 'film_person_precondition', 'an unsettled snapshot refuses the write retryably');
  assert.equal(one(file, `SELECT COUNT(*) FROM person_record WHERE record_id='${B}'`), 0, 'nothing was admitted');
}

// AIR-764: one real mergeFilms, then the S7 filmography. The retired Film is not a second Film and both roles land on the survivor once.
{
  const file = world();
  await writePerson(file, TA, {externalIds: [nativeKey(TA)]});
  const F1 = 'film:tmdb:1', F2 = 'film:tmdb:2';
  exec(file, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('${F2}',1,NULL,'${AT}');`);
  const credit = (film, extra = {}) => mutateFilm(envOf(file), {id: film, expectedRevision: rev(file, 'film', film), at: AT, film: {contractVersion: 1, canonicalIdentity: film === F1 ? 'tmdb:1' : null, originalTitle: 'F', externalIds: [], aliases: []}, ...extra});
  await credit(F1, {credits: {upsert: [{personId: TA, role: 'actor', ordinal: 1}]}});
  await credit(F2, {credits: {upsert: [{personId: TA, role: 'director', ordinal: 2}]}});
  exec(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${F2}','${TA}','${TA}','director','tmdb',3,'Имя','n','${AT}');`);
  await mergeFilms(envOf(file), {from: F2, to: F1, expected: {from: rev(file, 'film', F2), to: rev(file, 'film', F1)}, at: AT, evidence: {verified: true}});
  assert.equal(one(file, `SELECT COUNT(*) FROM film_person_credit_record WHERE film_id='${F2}'`), 0, 'the retired Film keeps no credit');
  assert.equal(one(file, `SELECT COUNT(*) FROM film_redirect WHERE from_id='${F2}' AND to_film_id='${F1}'`), 1);
  const page = await readPersonFilmography(envOf(file), {personId: TA, limit: 20});
  assert.deepEqual(page.films, [{filmId: F1, roles: ['director', 'actor']}], 'the survivor is one Film and carries both roles');
  assert.equal(page.complete, true);
  assert.deepEqual((await readPersonFilmography(envOf(file), {personId: TA, role: 'director', limit: 20})).films.map(item => item.filmId), [F1]);
  assert.deepEqual((await readPersonFilmography(envOf(file), {personId: TA, role: 'actor', limit: 20})).films.map(item => item.filmId), [F1]);
}

console.log('canonical person writers shadow (AIR-755): identity first, same-batch shadow, legacy compatibility, fail-closed gates, credits and merge: ok');
