// ADR 0334 (AIR-1319): every switched reader over one world with the name table absent, filled and partly filled. Offline scratch SQLite, no Worker, D1 or network.
//   - the three answers are equal;
//   - a marked stored name reaches every reader in canonical mode, so a stored branch that is skipped or garbled fails;
//   - in any other Person mode the marked table changes no answer;
//   - a credit the reader does not show is not read for its name and cannot move the answer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Authority from '../src/film-person-authority.js';
import * as NameModel from '../src/domain/canonical-person-read-model.js';
import {declaredLanguage} from '../src/localization-resolution.js';
import {catalogCanonicalFilmFromD1, catalogEmbeddedCast} from '../src/canonical-catalog-reader.js';
import {catalogFilmCredits, FILM_CREDITS_ROLE_CAP} from '../src/film-credits-reader.js';
import {filmDetailVerdict} from '../src/film-detail-route.js';
import {CREDITS_MAX, readFilmAggregate} from '../src/film-aggregate.js';
import {readAdminLiveNameFacts, readAdminLivePeople} from '../src/admin-live-reader.js';
import {guideFilmCards} from '../src/person-page-route.js';
import {notificationPersonNames} from '../src/notification-reconciler.js';
import {backfill} from '../scripts/person-display-name.mjs';

const AT = '2026-12-22T10:00:00.000Z', FILM = 'film:tmdb:400';
const q = value => (value == null ? 'NULL' : "'" + String(value).replaceAll("'", "''") + "'");
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const without = migrated(125), chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-r' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

const id = n => 'person:tmdb_actor/' + n;
const person = n => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id(n))},${q('tmdb_actor/' + n)},1,'${AT}');`;
const record = (n, holder = n, source = 'tmdb') => `INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(id(n))},${q(id(holder))},'${source}','${AT}','${AT}');`;
const alias = (n, value, type = 'original') => `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES (${q(id(n))},${q(id(n === 31 ? 3 : n))},'name',${q(value)},'legacy',NULL,'${type}','${AT}',NULL);`;
const localized = (n, value, status, source, authority) => `INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES (${q(id(n))},'localization','${status}','${source}',${q(value)},${q(authority)},'${AT}');`;
const credit = (n, ordinal, role = 'actor', holder = n) => `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}',${q(id(n))},${q(id(holder))},'${role}','legacy',${ordinal},NULL,NULL,'${AT}');`;
const legacyCredit = (n, ordinal, role = 'actor') => `INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('${FILM}',${q(id(n))},'${role}',${ordinal});INSERT INTO person_alias VALUES (${q(id(n))},'name',${q('Legacy ' + n)},NULL);`;

// 1 owner name, 2 original only, 3 two records of one human, 4 a Russian TMDB spelling and no accepted name, 5 no name at all; 9 directs.
const PEOPLE = [1, 2, 3, 4, 5, 9];
const WORLD = [
  `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
   UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
   UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
   UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;
   INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',1,'tmdb:400','Cast','${AT}');
   INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${FILM}',1,'${AT}');
   INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${FILM}','tmdb','400',1,0);`,
  ...PEOPLE.map(person), ...[1, 2, 3, 4, 5, 9].map(n => record(n)), person(31), record(31, 3), alias(31, 'Morgan Freeman', 'credit'),
  alias(1, 'Clint Eastwood'), localized(1, 'Клинт Иствуд', 'reviewed', 'owner', 'owner'),
  alias(2, 'Gene Hackman'), alias(3, 'Morgan Freeman'), alias(4, 'Latin Spelling'), alias(4, 'Русское Написание', 'credit'), alias(9, 'Some Director'),
  localized(9, 'Режиссёр', 'reviewed', 'owner', 'owner'),
  ...[1, 2, 3, 4, 5].map((n, i) => credit(n, i)), credit(9, 0, 'director'),
  ...[1, 2, 3, 4, 5].map((n, i) => legacyCredit(n, i)), legacyCredit(9, 0, 'director'),
].join('\n');

async function fill(file) {
  const db = d1Standin(file);
  await backfill(db, statements => db.batch(statements.map(([text, params]) => db.prepare(text).bind(...params))), {apply: true, pause: 0});
  return file;
}
const world = template => { const file = copyOf(template); exec(file, WORLD); return file; };
const absent = world(without), filled = await fill(world(chain)), partial = copyOf(filled), marked = copyOf(filled);
exec(partial, `DELETE FROM person_display_name WHERE person_id IN (${[1, 3, 9].map(n => q(id(n))).join(',')})`);
assert.equal(Number(sql(filled, 'SELECT COUNT(*) n FROM person_display_name')[0].n), PEOPLE.length);
exec(marked, "UPDATE person_display_name SET preferred_name='STORED '||person_id");

// The two readers that are no exports are taken from their source and run over the real helpers.
const slice = (file, from, to) => { const text = fs.readFileSync(file, 'utf8'), a = text.indexOf(from), b = text.indexOf(to, a); assert.ok(a >= 0 && b > a, file + ': ' + from); return text.slice(a, b); };
const nameGroups = new Function('FilmPersonAuthority', 'CanonicalPersonReadModel', 'LocalizationSources', slice('src/mcp-tools/analytics.js', 'async function nameGroups(', '\n}\n') + '\n}\nreturn nameGroups;')(Authority, NameModel, {declaredLanguage});
const stuckNames = new Function('many', 'personNameTablePresent', 'readPersonNameRows', 'canonicalCreditName', 'declaredLanguage', 'displayTitles', 'PERSON_NAME_FACTS_SQL', 'PERSON_ORIGINAL_SQL',
  slice('src/catalog-enrichment-episode-d1.js', 'const STUCK_PERSON_NAMES_SQL', '\n') + '\n' + slice('src/catalog-enrichment-episode-d1.js', 'async function stuckNames(', '\n// -> {}') + '\nreturn stuckNames;')(
  Authority.many, Authority.personNameTablePresent, Authority.readPersonNameRows, NameModel.canonicalCreditName, declaredLanguage, async () => ({titles: new Map()}), Authority.PERSON_NAME_FACTS_SQL, Authority.PERSON_ORIGINAL_SQL);

const envOf = (file, options) => ({DB: d1Standin(file, options)});
const display = async ids => ({titles: new Map(ids.map(filmId => [filmId, {value: 'Каст', tier: 'tmdb', source: 'tmdb'}]))});
const personIds = PEOPLE.map(id);
const plain = value => JSON.parse(JSON.stringify(value, (key, item) => (item instanceof Map ? [...item] : item)));
// Readers that answer in every Person mode (some refuse a legacy one, which is an answer too).
const ANY_MODE = {
  cast: env => catalogEmbeddedCast(env, [{id: 'tmdb_400'}]).then(answer => ({kind: answer.kind, cast: answer.cast})),
  filmPage: env => catalogCanonicalFilmFromD1(env, '400'),
  aggregate: async env => (await readFilmAggregate(env, 'tmdb_400')).body.display.credits,
  credits: env => catalogFilmCredits(env, FILM),
  detail: async env => (await filmDetailVerdict(env, 'tmdb_400', {displayTitles: display})).sections.credits,
  notification: env => notificationPersonNames(env.DB, personIds),
  stuck: env => stuckNames(env, env.DB, personIds.map(personId => ({kind: 'person', id: personId, parts: [], attempts: 1}))),
};
const CANONICAL_ONLY = {
  adminFacts: env => readAdminLiveNameFacts(env, personIds),
  adminPeople: async env => (await readAdminLivePeople(env, personIds, {readAt: AT})).items,
  cards: async env => (await guideFilmCards(env, [FILM])).films[FILM].credits,
  analytics: async env => {
    const groups = personIds.map(personId => ({key: {actor: personId}}));
    await nameGroups(env, async (text, params = []) => (await env.DB.prepare(text).bind(...params).all()).results, groups, ['actor']);
    return groups;
  },
};
const answer = async (read, file) => plain(await read(envOf(file)));

for (const [name, read] of Object.entries({...ANY_MODE, ...CANONICAL_ONLY})) {
  const live = await answer(read, absent), text = JSON.stringify(live);
  assert.match(text, /Клинт Иствуд|Режиссёр/, name + ' names somebody');
  assert.deepEqual(await answer(read, filled), live, name + ': filled answers as without the table');
  assert.deepEqual(await answer(read, partial), live, name + ': partly filled answers as without the table');
  assert.match(JSON.stringify(await answer(read, marked)), /STORED person:tmdb_actor/, name + ': the stored name is what is read');
}

// ---- any other Person mode: the table changes nothing ----
{
  const legacy = [absent, marked].map(file => { const copy = copyOf(file); exec(copy, "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1"); return copy; });
  for (const [name, read] of Object.entries(ANY_MODE)) {
    const [before, after] = [await answer(read, legacy[0]), await answer(read, legacy[1])];
    assert.deepEqual(after, before, name + ': legacy names unchanged');
    assert.doesNotMatch(JSON.stringify(after), /STORED/, name);
  }
}

// ---- only the shown credits are read for their names ----
{
  const many = world(chain), extra = Array.from({length: FILM_CREDITS_ROLE_CAP + 5}, (_, i) => 1000 + i);
  exec(many, extra.map((n, i) => person(n) + record(n) + alias(n, 'Extra ' + n) + credit(n, 10 + i)).join('\n'));
  const unshown = id(extra.at(-1));
  const facts = [];
  const env = envOf(many, {onBatch: async list => facts.push(...list.map(item => item.text).filter(text => text.startsWith('WITH picked')))});
  await catalogFilmCredits(env, FILM);
  const read = (await env.DB.prepare(facts[0]).all()).results;
  assert.equal(new Set(read.map(row => row.person_id)).size, FILM_CREDITS_ROLE_CAP + 2, 'the director and the capped actors, no more');
  assert.ok(!read.some(row => row.person_id === unshown));
  // a name of an actor past the aggregate's cap changes between the two reads of the section
  assert.ok(extra.length > CREDITS_MAX);
  // the section's second read sees the change
  const during = async target => {
    let reads = 0;
    const file = copyOf(many);
    const env = envOf(file, {onQuery: text => { if (text.includes('capped AS MATERIALIZED') && ++reads === 2) exec(file, `INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES (${q(target)},'localization','reviewed','owner','Другое','owner','${AT}')`); }});
    const out = await readFilmAggregate(env, 'tmdb_400');
    assert.equal(reads, 2);
    return out.body.display;
  };
  assert.equal((await during(unshown)).credits.status, 'partial', 'an unshown actor does not move the section');
  assert.equal((await during(id(1000))).reason, 'generation_moved', 'a shown actor without a stored name does');
}
// ---- no reader's statement walks person_record: a record is looked up from the Film's credits ----
{
  const texts = new Set();
  const env = {DB: d1Standin(filled, {onQuery: text => texts.add(text), onBatch: async list => list.forEach(item => texts.add(item.text))})};
  for (const read of Object.values({...ANY_MODE, ...CANONICAL_ONLY})) await read(env);
  const credits = [...texts].filter(text => text.includes('film_person_credit_record'));
  assert.ok(credits.some(text => text.startsWith('WITH picked')), 'the fallback facts of the Film page are among them');
  // EXPLAIN names the table by its alias in the statement
  for (const text of credits) {
    const aliases = ['person_record', ...[...text.matchAll(/\bperson_record (?:AS )?([a-z])\b/g)].map(match => match[1])];
    const explained = sqliteSync(['-bail', filled], {input: 'EXPLAIN QUERY PLAN ' + text + ';', encoding: 'utf8', maxBuffer: 1 << 24});
    assert.equal(explained.status, 0, explained.stderr);
    const scans = explained.stdout.split('\n').filter(line => aliases.some(name => new RegExp('SCAN ' + name + '\\b').test(line)));
    assert.deepEqual(scans, [], text.slice(0, 160));
  }
}
console.log('person-display-name-readers: ok');
