// AIR-1013 (ADR 0276): one human who exists as a Letterboxd and a TMDB Person is joined from the evidence of one Film (the Letterboxd credit and the TMDB response's `original_name`, same role, one candidate a side).
// Offline: the real migration chain and the real writers (mutatePerson, mutateFilm, the membership writers, the linker), modelled on TMDB movie 31017. No Cloudflare, TMDB, model or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm, mutatePerson} from '../src/canonical-mutations.js';
import {rejectKeyRow, splitPerson} from '../src/canonical-person-membership.js';
import {writeRecordEvidence} from '../src/canonical-person-store.js';
import {readCanonicalPerson, readPersonFilmography} from '../src/canonical-person-reader.js';
import {catalogFilmCredits} from '../src/film-credits-reader.js';
import {linkFilmCreditNames, NAME_LINK_RULE} from '../src/canonical-person-name-link.js';
import {matchCreditNames} from '../src/domain/person-name-link.js';

// ---- 0. the pure matcher ----
const lb = (name, key, role = 'actor', extra = {}) => ({role, key, name, nameOnly: !key, ...extra});
const tm = (originalName, key, role = 'actor', name = originalName) => ({role, key, name, originalName});
{
  const pairs = input => matchCreditNames(input).pairs.map(pair => [pair.slug, pair.tmdbId, pair.roles.join('+')]);
  assert.deepEqual(pairs({letterboxd: [lb('Kiefer Sutherland', 'kiefer-sutherland')], tmdb: [tm('Kiefer Sutherland', '2628', 'actor', 'Кифер Сазерленд')]}), [['kiefer-sutherland', '2628', 'actor']], 'the localized name is never compared, the original name is');
  assert.deepEqual(pairs({letterboxd: [lb('Kiefer Sutherland', 'kiefer-sutherland')], tmdb: [tm('Kiefer W. Sutherland', '2628', 'actor', 'Kiefer Sutherland')]}), [], 'an equal localized name proves nothing');
  assert.deepEqual(pairs({letterboxd: [lb('Pénélope  Cruz', 'penelope-cruz')], tmdb: [tm('Penelope Cruz', '955')]}), [['penelope-cruz', '955', 'actor']], 'personFold');
  assert.deepEqual(pairs({letterboxd: [lb('Sam Lee', 'sam-lee')], tmdb: [tm('Sam Lee', '1', 'director')]}), [], 'the role must be the same');
  const twoIds = matchCreditNames({letterboxd: [lb('Sam Lee', 'sam-lee')], tmdb: [tm('Sam Lee', '1'), tm('Sam Lee', '2')]});
  assert.deepEqual([twoIds.pairs, twoIds.ambiguous], [[], [{role: 'actor', name: 'sam lee', slugs: ['sam-lee'], tmdbIds: ['1', '2']}]], 'two TMDB candidates are ambiguous');
  assert.equal(matchCreditNames({letterboxd: [lb('Sam Lee', 'sam-lee'), lb('Sam Lee', null)], tmdb: [tm('Sam Lee', '1')]}).ambiguous.length, 1, 'a second Letterboxd person without a slug is a candidate too');
  assert.equal(matchCreditNames({letterboxd: [lb('Sam Lee', 'sam-lee'), lb('Sam Lee', 'sam-lee-1')], tmdb: [tm('Sam Lee', '1')]}).pairs.length, 0);
  assert.deepEqual(pairs({letterboxd: [lb('Sam Lee', 'sam-lee'), lb('Sam Lee', 'sam-lee', 'director')], tmdb: [tm('Sam Lee', '1'), tm('Sam Lee', '1', 'director')]}), [['sam-lee', '1', 'actor+director']], 'one pair over both roles');
  const cross = matchCreditNames({letterboxd: [lb('Sam Lee', 'sam-lee'), lb('Sam Lee', 'sam-lee', 'director')], tmdb: [tm('Sam Lee', '1'), tm('Sam Lee', '2', 'director')]});
  assert.deepEqual([cross.pairs, cross.conflicts.map(item => item.reason)], [[], ['slug_matches_two_ids', 'slug_matches_two_ids']], 'one slug cannot be two TMDB people');
  const crossId = matchCreditNames({letterboxd: [lb('Sam Lee', 'sam-lee'), lb('Sam Lee', 'other-sam', 'director')], tmdb: [tm('Sam Lee', '1'), tm('Sam Lee', '1', 'director')]});
  assert.deepEqual([crossId.pairs.length, crossId.conflicts.map(item => item.reason)], [0, ['id_matches_two_slugs', 'id_matches_two_slugs']]);
}

// ---- the world: real migrations, the Film and Person authorities open ----
const AT = '2026-12-22T10:00:00.000Z';
const chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-nl' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const one = (file, text) => Object.values(sql(file, text)[0] || {})[0];
const envOf = (file, options) => ({DB: d1Standin(file, options)});
const rev = (file, kind, id) => Number(one(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0)`));
const FILM = 'film:1k3g', OTHER = 'film:other';
const SLUG = 'kiefer-sutherland', ID = '2628';
const LA = 'person:actor/kiefer-sutherland', LD = 'person:director/kiefer-sutherland', TA = 'person:tmdb_actor/2628', TD = 'person:tmdb_director/2628';
const world = ({mode = 'canonical', anchor = '31017'} = {}) => {
  const file = copyOf(chain);
  exec(file, `
    UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
    ${mode === 'canonical' ? "UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1;" : ''}
    INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',1,'tmdb:31017','Dark City','${AT}'),('${OTHER}',1,'tmdb:5','Other','${AT}');
    INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${FILM}','tmdb','${anchor}',1,0,NULL),('${OTHER}','tmdb','5',1,0,NULL);`);
  return file;
};
// A Person as C1 creates one (no external ids; the credit writer follows).
const admit = (file, id, env = envOf(file)) => mutatePerson(env, {id, expectedRevision: rev(file, 'person', id), at: AT, person: {contractVersion: 1, roleId: id.slice(7)}});
const credit = (file, film, pairs) => mutateFilm(envOf(file), {id: film, expectedRevision: rev(file, 'film', film), at: AT, film: {contractVersion: 1, canonicalIdentity: film === FILM ? 'tmdb:31017' : 'tmdb:5', originalTitle: 'F', externalIds: [], aliases: []}, credits: {upsert: pairs.map(([personId, role]) => ({personId, role}))}});
const addPerson = async (file, id, role = id.includes('director') ? 'director' : 'actor', film = FILM) => { await admit(file, id); await credit(file, film, [[id, role]]); };
const LETTERBOXD = [lb('Kiefer Sutherland', SLUG)], TMDB = [tm('Kiefer Sutherland', 2628, 'actor', 'Кифер Сазерленд')];
const link = (file, extra = {}, env = envOf(file)) => linkFilmCreditNames(env, {filmId: FILM, tmdbId: '31017', letterboxd: LETTERBOXD, tmdb: TMDB, at: AT, ...extra});
const holder = (file, record) => one(file, `SELECT person_id FROM person_record WHERE record_id='${record}'`);
const claim = file => one(file, `SELECT person_id FROM person_key_claim WHERE scheme='tmdb_person' AND value='${ID}'`);
const TABLES = ['person_record', 'person_record_external_id', 'person_redirect', 'person_merge', 'person_merge_member', 'person_key_claim', 'canonical_revision', 'film_person_credit_record'];
const dump = file => JSON.stringify(TABLES.map(table => sql(file, 'SELECT * FROM ' + table + ' ORDER BY 1,2,3')));
const outcome = result => Object.fromEntries(['linked', 'claimed', 'already', 'skipped', 'conflicts', 'ambiguous', 'failed', 'deferred'].filter(name => result[name].length).map(name => [name, result[name].map(item => item.reason || item.code || item.slug)]));
const films = async (file, id) => (await readPersonFilmography(envOf(file), {personId: id})).films.map(film => [film.filmId, film.roles.slice().sort().join('+')]);

// ---- 1. TMDB first, Letterboxd later: both Persons exist and become one, reversibly ----
{
  const file = world();
  await addPerson(file, TA, 'actor', OTHER);
  await addPerson(file, LA);
  await addPerson(file, LD);
  assert.notEqual(holder(file, TA), holder(file, LA), 'before the link: two canonical Persons');
  const result = await link(file);
  assert.deepEqual(outcome(result), {linked: [SLUG]});
  assert.deepEqual([holder(file, LA), holder(file, LD), holder(file, TA)], [LA, LA, LA]);
  assert.equal(claim(file), LA);
  assert.equal(one(file, `SELECT to_person_id FROM person_redirect WHERE from_id='${TA}'`), LA, 'the retired id stays resolvable');
  assert.deepEqual(sql(file, 'SELECT kind,basis,survivor_person_id FROM person_merge'), [{kind: 'merge', basis: 'external_bridge', survivor_person_id: LA}], 'one append-only ledger entry');
  assert.deepEqual(sql(file, `SELECT record_id,trusted,conflicting,obtained,json_extract(provenance_json,'$.observation.provenance.rule') AS rule FROM person_record_external_id WHERE scheme='tmdb_person'`), [{record_id: LA, trusted: 1, conflicting: 0, obtained: 'bridge', rule: NAME_LINK_RULE}]);
  const both = [[FILM, 'actor+director'], [OTHER, 'actor']].sort();
  assert.deepEqual((await films(file, LA)).sort(), both, 'filmography and roles of both sides');
  assert.deepEqual((await films(file, TA)).sort(), both, 'the retired id answers with the survivor');
  const before = dump(file);
  assert.deepEqual(outcome(await link(file)), {already: [SLUG]});
  assert.equal(dump(file), before, 'a replay writes nothing');

  // The owner splits the TMDB record away: the link is never redone.
  const split = copyOf(file);
  await splitPerson(envOf(split), {splitId: 'split:1', personId: LA, expectedRevision: rev(split, 'person', LA), separate: [TA], at: AT});
  assert.notEqual(holder(split, TA), LA);
  const after = dump(split);
  assert.deepEqual(outcome(await link(split)), {conflicts: ['split']});
  assert.equal(dump(split), after, 'a split pair is not touched again');
}

// ---- 2. Letterboxd first: evidence and claim now, the later TMDB admission joins the Person ----
{
  const file = world();
  await addPerson(file, LA);
  assert.deepEqual(outcome(await link(file)), {claimed: [SLUG]});
  assert.equal(claim(file), LA, 'the Letterboxd Person claims the TMDB key before any TMDB record exists');
  assert.equal(one(file, 'SELECT COUNT(*) FROM person_merge'), 0);
  const before = dump(file);
  assert.deepEqual(outcome(await link(file)), {already: [SLUG]});
  assert.equal(dump(file), before, 'a replay writes nothing');
  // the later admission, through the real writers, in both role forms
  await admit(file, TA);
  assert.equal(holder(file, TA), LA, 'the TMDB actor record joins at admission');
  assert.equal(one(file, `SELECT to_person_id FROM person_redirect WHERE from_id='${TA}'`), LA);
  await admit(file, TD);
  assert.equal(holder(file, TD), LA, 'its role sibling follows');
  assert.equal(claim(file), LA);
  await credit(file, OTHER, [[TA, 'actor'], [TD, 'director']]);
  assert.deepEqual((await films(file, LA)).sort(), [[FILM, 'actor'], [OTHER, 'actor+director']].sort());
  assert.deepEqual(outcome(await link(file)), {already: [SLUG]});
}
{
  // without a claim the admission is unchanged: its own Person
  const file = world();
  await addPerson(file, LA);
  await admit(file, TA);
  assert.equal(holder(file, TA), TA);
  // a Person that also asserts another TMDB id does not take the record through its claim
  const two = world();
  await addPerson(two, LA);
  await link(two);
  await seed(two, LA, 'tmdb_person', '999');
  await admit(two, TA);
  assert.equal(holder(two, TA), TA);
  // director admitted first
  const director = world();
  await addPerson(director, LA);
  await link(director);
  await admit(director, TD);
  assert.equal(holder(director, TD), LA);
}

// ---- 3. guards: each refusal writes nothing ----
function seed(file, record, scheme, value, extra = {}) {
  const person = holder(file, record);
  return writeRecordEvidence(envOf(file), {personId: person, expectedRevision: rev(file, 'person', person), at: AT, records: [{recordId: record, source: record.includes('tmdb') ? 'tmdb' : 'letterboxd', externalIds: [{scheme, value, trusted: true, source: 'fixture', obtained: 'bridge', observedAt: AT, ...extra}]}]});
}
const refused = async (file, expected, extra) => {
  const before = dump(file);
  const result = await link(file, extra);
  assert.deepEqual(outcome(result), expected);
  assert.equal(dump(file), before, 'nothing written: ' + JSON.stringify(expected));
  return result;
};
const pairWorld = async () => { const file = world(); await addPerson(file, TA, 'actor', OTHER); await addPerson(file, LA); return file; };
{
  // ambiguity
  const file = await pairWorld();
  await refused(file, {ambiguous: [undefined]}, {tmdb: [...TMDB, tm('Kiefer Sutherland', 1)]});
  // the owner rejected the assertion (rejectKeyRow): never again, and the later admission does not join either
  const rejected = world();
  await addPerson(rejected, LA);
  await link(rejected);
  await rejectKeyRow(envOf(rejected), {scheme: 'tmdb_person', value: ID, recordId: LA, source: 'owner', observedAt: AT, expectedRevisions: {[LA]: rev(rejected, 'person', LA)}, at: AT});
  await refused(rejected, {conflicts: ['rejected']});
  await admit(rejected, TA);
  assert.equal(holder(rejected, TA), TA);
  await refused(rejected, {conflicts: ['rejected']});
  // the Letterboxd side already holds another TMDB identity
  const other = await pairWorld();
  await seed(other, LA, 'tmdb_person', '999');
  await refused(other, {conflicts: ['other_tmdb_identity']});
  // the TMDB side already holds another Letterboxd identity
  const taken = await pairWorld();
  await seed(taken, TA, 'letterboxd_person', 'kiefer-sutherland-1');
  await refused(taken, {conflicts: ['other_letterboxd_identity']});
  // a third Person asserts the TMDB id
  const elsewhere = world();
  await addPerson(elsewhere, LA);
  await addPerson(elsewhere, 'person:actor/someone-else');
  await seed(elsewhere, 'person:actor/someone-else', 'tmdb_person', ID);
  await refused(elsewhere, {conflicts: ['tmdb_id_held_elsewhere']});
  // the two sides disagree on IMDb
  const imdb = await pairWorld();
  await seed(imdb, LA, 'imdb_nm', 'nm0000662');
  await seed(imdb, TA, 'imdb_nm', 'nm0000001');
  await refused(imdb, {conflicts: ['bridge_keys_disagree']});
  // not this Film's credit, no Letterboxd Person, another TMDB movie, before the canonical switch
  const absent = world();
  await addPerson(absent, TA, 'actor', OTHER);
  await refused(absent, {skipped: ['letterboxd_record_missing']});
  await addPerson(absent, LA, 'actor', OTHER);
  await refused(absent, {skipped: ['not_credited']});
  const anchor = world({anchor: '1'});
  await addPerson(anchor, LA);
  const before = dump(anchor);
  assert.equal((await link(anchor)).state, 'unanchored');
  assert.equal(dump(anchor), before);
  const legacy = world({mode: 'legacy'});
  await addPerson(legacy, LA);
  const stored = dump(legacy);
  assert.equal((await link(legacy)).state, 'inactive');
  assert.equal(dump(legacy), stored);
  // a bounded call defers, the next one finishes
  const bounded = await pairWorld();
  await refused(bounded, {deferred: [SLUG]}, {limit: 0});
  assert.deepEqual(outcome(await link(bounded)), {linked: [SLUG]});
}

// ---- 4. a failure is reported, never thrown, and the next run of the Film finishes the work ----
{
  // a fact changes between the read and the evidence batch
  const raced = await pairWorld();
  let done = false;
  const result = await link(raced, {}, envOf(raced, {onBatch: async () => { if (!done) { done = true; exec(raced, `UPDATE film_external_id SET trusted=0 WHERE film_id='${FILM}'`); } }}));
  assert.deepEqual(outcome(result), {failed: ['film_person_precondition']});
  assert.equal(one(raced, "SELECT COUNT(*) FROM person_record_external_id WHERE scheme='tmdb_person'"), 0);
  exec(raced, `UPDATE film_external_id SET trusted=1 WHERE film_id='${FILM}'`);
  assert.deepEqual(outcome(await link(raced)), {linked: [SLUG]});
  // the TMDB Person moves between the evidence batch and the merge batch: the evidence stays, the merge is retried
  const half = await pairWorld();
  let batches = 0;
  const partial = await link(half, {}, envOf(half, {onBatch: async () => { if (++batches === 2) exec(half, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA}'`); }}));
  assert.deepEqual(outcome(partial), {failed: ['film_person_revision_conflict']});
  assert.deepEqual([holder(half, TA), claim(half)], [TA, TA], 'the native claim still wins; nothing is joined');
  assert.deepEqual(outcome(await link(half)), {linked: [SLUG]});
  assert.equal(holder(half, TA), LA);
  // a third Person asserts the id after the read: no revision of the pair moves, the guard inside the batch refuses
  const third = await pairWorld();
  await addPerson(third, 'person:actor/someone-else');
  let asserted = false;
  const beaten = await link(third, {}, envOf(third, {onBatch: async () => { if (!asserted) { asserted = true; exec(third, `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES ('person:actor/someone-else','person:actor/someone-else','tmdb_person','${ID}',1,0,'fixture','bridge','${AT}',NULL)`); } }}));
  assert.deepEqual(outcome(beaten), {failed: ['film_person_precondition']});
  assert.equal(holder(third, TA), TA);
}

// ---- a TMDB Person admitted after the read holds the id by its native key, with no bridge row: the batch refuses the claim, the next run joins ----
{
  const file = world();
  await addPerson(file, LA);
  let admitted = false;
  const beaten = await link(file, {}, envOf(file, {onBatch: async () => { if (!admitted) { admitted = true; await addPerson(file, TA, 'actor', OTHER); } }}));
  assert.deepEqual(outcome(beaten), {failed: ['film_person_precondition']});
  assert.equal(one(file, "SELECT COUNT(*) FROM person_record_external_id WHERE scheme='tmdb_person' AND record_id='" + LA + "'"), 0);
  assert.deepEqual(outcome(await link(file)), {linked: [SLUG]});
}

// ---- 5. a director pair, and a second Film of the same pair ----
{
  const file = world();
  await addPerson(file, TD, 'director', OTHER);
  await addPerson(file, LD);
  const credits = {letterboxd: [lb('Kiefer Sutherland', SLUG, 'director')], tmdb: [tm('Kiefer Sutherland', 2628, 'director')]};
  assert.deepEqual(outcome(await link(file, credits)), {linked: [SLUG]});
  assert.deepEqual([holder(file, TD), holder(file, LD)], [LD, LD]);
  await addPerson(file, LD, 'director', OTHER);
  const before = dump(file);
  assert.deepEqual(outcome(await link(file, {filmId: OTHER, tmdbId: '5', ...credits})), {already: [SLUG]});
  assert.equal(dump(file), before);
}

// ---- the display fallback of a joined Person: the Russian TMDB spelling, also when the Letterboxd record is named only after the join ----
{
  const file = world();
  await addPerson(file, TA, 'actor', OTHER);
  await mutatePerson(envOf(file), {id: TA, expectedRevision: rev(file, 'person', TA), at: AT, person: {contractVersion: 1, roleId: TA.slice(7), aliases: [{kind: 'name', value: 'Кифер Сазерленд'}]}});
  await addPerson(file, LA);
  await link(file);
  assert.equal(holder(file, TA), LA, 'the Letterboxd record holds the joined Person');
  const fallback = async () => (await readCanonicalPerson(envOf(file), LA)).name.original;
  assert.equal(await fallback(), 'Кифер Сазерленд');
  await mutatePerson(envOf(file), {id: LA, expectedRevision: rev(file, 'person', LA), at: AT, person: {contractVersion: 1, roleId: LA.slice(7), aliases: [{kind: 'name', value: 'Kiefer Sutherland'}]}});
  assert.equal(await fallback(), 'Кифер Сазерленд', 'record id order alone would take the Latin name');
  const credits = await catalogFilmCredits(envOf(file), FILM);
  assert.equal(credits.people.find(item => item.personId === LA)?.name.value, 'Кифер Сазерленд', JSON.stringify(credits));
}

// ---- a merge the stored evidence refuses is a visible conflict, not a failure to retry ----
{
  const file = world();
  await addPerson(file, TA, 'actor', OTHER);
  await addPerson(file, LA);
  await addPerson(file, 'person:actor/namesake', 'actor', OTHER);
  // a third Person holds a trusted key of the TMDB Person (stored past the claim guard, as drifted data would be): the two listed Persons are not the whole human
  const triggers = sql(file, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_record_external_id'");
  exec(file, triggers.map(row => 'DROP TRIGGER ' + row.name + ';').join('') + [TA, 'person:actor/namesake'].map(record => `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES ('${record}','${record}','wikidata','Q1',1,0,'wikidata','external_ids','${AT}');`).join('') + triggers.map(row => row.sql + ';').join(''));
  const result = await link(file);
  assert.deepEqual(outcome(result), {conflicts: ['merge_unproven']}, JSON.stringify(result));
  assert.notEqual(holder(file, TA), holder(file, LA));
}

console.log('canonical person name link (AIR-1013, ADR 0276): matcher, both admission orders, guards, replay, split not redone, retry');
