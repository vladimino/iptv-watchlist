// AIR-649: the base part of the typed Film detail read is three D1 round trips (authority with the key proposal, the identity snapshot, one base batch). This test pins that budget and proves the answer
// is byte for byte the one of the readers run one by one (`deps.identity` injected: the resolver without the proposal, then displayTitles, the sections and the fence), edge states and partial failures
// included, and that every statement of the new reads is a seek. Full migration chain, sqlite D1 stand-in, synthetic data only.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {filmDetailVerdict} from '../src/film-detail-route.js';
import {resolveFilmIdentity} from '../src/film-aggregate-resolver.js';
import {filmDetailRead} from '../src/canonical-read-model.js';
import {filmCreditsRead} from '../src/film-credits-reader.js';
import {filmPageDetailSpecs} from '../src/film-tmdb-detail.js';

const AT = '2026-12-22T10:00:00.000Z';
const q = value => value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'";
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const film = (id, claims = [], title = 'Original') => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(id)},1,NULL,${q(title)},'${AT}');`
  + claims.map(([scheme, value, trusted = 1, conflicting = 0]) => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'${scheme}','${value}',${trusted},${conflicting});`).join('');
const redirect = (from, to) => `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(from)},${q(to)},'${AT}');`;
const metadata = (id, genres = '["Drama"]') => `INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,content_sha256,updated_at) VALUES (${q(id)},1,2001,99,'S','https://p/x.jpg',NULL,${q(genres)},'{}','${'d'.repeat(64)}','${AT}');`;
const person = (id, filmId, role, ordinal, name) => `INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,'${AT}');`
  + `INSERT OR IGNORE INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(id)},${q(id)},'tmdb','${AT}','${AT}');`
  + (name ? `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES (${q(id)},${q(id)},'name',${q(name)},'legacy',NULL,'original','${AT}',NULL);INSERT INTO person_alias VALUES (${q(id)},'name',${q(name)},NULL);INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(id)},'tmdb',${q(name)},'1','{}','r','${AT}','${AT}');` : '')
  + `INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES (${q(filmId)},${q(id)},'${role}',${ordinal});`
  + `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES (${q(filmId)},${q(id)},${q(id)},'${role}','legacy',${ordinal},NULL,NULL,'${AT}');`;
const source = (filmId, name, value) => `INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(filmId)},'${name}',${q(value)},'1','{}','r','${AT}','${AT}');`;
const owner = (kind, key, link, value, generation = 5) => `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('${kind}',${q(key)},${q(JSON.stringify({localization: {status: 'reviewed', provenance: {authority: 'owner'}, value, updatedAt: AT}}))},${q(link)},'verified',${generation});`;
const projected = (filmId, value) => `INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES (${q(filmId)},'localization','reviewed','owner','1','{"projection":"owner_review"}',${q(value)},'owner','${AT}');`;

const deep = Array.from({length: 9}, (_, i) => film('film:deep' + i) + redirect('film:deep' + i, i ? 'film:deep' + (i - 1) : 'film:deeptarget')).join('');
const alias = (filmId, kind, value) => `INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES (${q(filmId)},'${kind}',${q(value)},NULL);`;
const WORLD = film('film:movie', [['tmdb', '1'], ['letterboxd', 'l1']]) + metadata('film:movie') + alias('film:movie', 'owner_title', 'Вариант владельца') + alias('film:movie', 'title', 'Automatic') + source('film:movie', 'tmdb', 'Фильм') + source('film:movie', 'letterboxd', 'Movie')
  + person('person:tmdb_actor/1', 'film:movie', 'actor', 0, 'Актёр') + person('person:tmdb_actor/2', 'film:movie', 'actor', 1, null) + person('person:tmdb_director/3', 'film:movie', 'director', 0, 'Director')
  + person('person:tmdb_actor/4', 'film:movie', 'actor', 2, 'Disputed') + owner('person', 'a', 'person:tmdb_actor/4', 'One') + owner('person', 'b', 'person:tmdb_actor/4', 'Two')
  + `INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,license,license_url,attribution,observed_at,updated_at,provenance_json) VALUES ('person:tmdb_actor/1','person:tmdb_actor/1','tmdb','present','/face.jpg',NULL,NULL,NULL,'${AT}','${AT}',NULL);`
  + film('film:old') + redirect('film:old', 'film:movie') + owner('film', 'retired-owner', 'film:old', 'Решение владельца')
  + film('film:lbx', [['letterboxd', 'only']], null) + metadata('film:lbx', 'broken')
  + film('film:stale', [['tmdb', '2']]) + projected('film:stale', 'Отозвано') + source('film:stale', 'tmdb', 'Живое')
  + film('film:clash', [['tmdb', '3']]) + owner('film', 'c1', 'film:clash', 'A') + owner('film', 'c2', 'film:clash', 'B')
  + film('film:torn', [['tmdb', '4']]) + projected('film:torn', 'Проекция') + owner('film', 't', 'film:torn', 'Решение', 4)
  + film('film:ret', [['tmdb', '9']]) + `INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:ret','retire','abc','9','9','{}','{"by":"owner","at":"x","source":"s"}','owner_request','{}','${AT}');`
  + film('film:c1', [['tmdb', '7']]) + film('film:c2', [['tmdb', '7', 0, 1]])
  + film('film:untrusted', [['tmdb', '8', 0, 0]])
  + film('film:deeptarget', [['tmdb', '10']]) + deep
  + film('film:loopa', [['tmdb', '11']]) + film('film:loopb') + redirect('film:loopa', 'film:loopb') + redirect('film:loopb', 'film:loopa');

function world(extra = '', personMode = 'legacy') {
  const file = migrated();
  exec(file, `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=5 WHERE id=1;` + WORLD + extra);
  if (personMode === 'canonical') exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1;");
  return file;
}
const SEGMENTS = ['tmdb_1', 'l1', 'film%3Amovie', 'film%3Aold', 'only', 'tmdb_2', 'tmdb_3', 'tmdb_4', 'tmdb_9', 'tmdb_7', 'tmdb_8', 'tmdb_10', 'film%3Adeep8', 'film%3Aloopa', 'tmdb_11', 'tmdb_555', 'film%3Anone', 'tmdb_tv%3A1', 'bad%'];
const sequential = (env, segment) => filmDetailVerdict(env, segment, {identity: input => resolveFilmIdentity(env, input)});
async function measured(file, segment, options) {
  const db = d1Standin(file, options);
  const answer = await filmDetailVerdict({DB: db}, segment);
  return {answer, statements: db.calls.queries + db.calls.statements, trips: db.calls.queries + db.calls.batches};
}
async function same(file, segment, label = segment) {
  const fast = await measured(file, segment), slow = await sequential({DB: d1Standin(file)}, segment);
  assert.equal(JSON.stringify(fast.answer), JSON.stringify(slow), label);
  return fast;
}

// ---- the same bytes, and the budget, under both Person authorities ----
for (const mode of ['legacy', 'canonical']) {
  const file = world('', mode), before = sha(file);
  const seen = {};
  for (const segment of SEGMENTS) seen[segment] = await same(file, segment, mode + ' ' + segment);
  assert.equal(sha(file), before, 'no GET writes');
  // the cases are what they claim to be
  assert.equal(seen.tmdb_1.answer.sections.credits.authority, mode);
  assert.deepEqual(seen.tmdb_1.answer.sections.metadata.otherTitles, ['Вариант владельца'], 'the default read serves the owner variants, and no other alias');
  assert.equal(seen.tmdb_1.answer.display.title.value, 'Решение владельца', 'a retired id keeps its owner decision');
  assert.equal(seen.tmdb_2.answer.display.title.value, 'Живое', 'an unbacked owner projection is stale');
  assert.equal(seen.tmdb_3.answer.display.state, 'title_conflict');
  assert.equal(seen.only.answer.sections.metadata.state, 'resolved');
  assert.deepEqual([seen.tmdb_9.answer.verdict, seen.tmdb_7.answer.verdict, seen.tmdb_8.answer.verdict, seen.tmdb_555.answer.verdict, seen['film%3Aloopa'].answer.verdict], ['retired', 'conflict', 'unverified', 'absent', 'cycle']);
  assert.equal(seen.tmdb_10.answer.display.state, 'unavailable', 'a too deep retired-id set is refused by the readers, not by this batch');
  // AIR-1317: the reads of the Person addresses ride in the base batch and add no round trip.
  for (const segment of ['tmdb_1', 'l1', 'film%3Amovie', 'film%3Aold', 'only', 'tmdb_2', 'tmdb_3', 'tmdb_4']) assert.equal(seen[segment].trips, 3, mode + ' ' + segment + ' round trips');
  for (const segment of ['tmdb_9', 'tmdb_7', 'tmdb_8', 'film%3Anone']) assert.equal(seen[segment].trips, 2, mode + ' ' + segment + ' round trips');
  // AIR-1302: only an absent movie id asks once more, whether a Film replaced it (ADR 0305 decision 6).
  assert.equal(seen.tmdb_555.trips, 3, mode + ' tmdb_555 round trips');
  // AIR-1317: the two statements of the Person addresses. ADR 0334: the table probe in the seed (until its answer is kept), and in canonical mode the fallback facts of the holders without a stored name.
  assert.equal(seen.tmdb_1.statements, mode === 'legacy' ? 22 : 24);
  if (mode === 'canonical') {
    const people = seen.tmdb_1.answer.sections.credits.people;
    assert.deepEqual(people.map(item => item.path), ['/person/3-director', '/person/1', '/person/4-disputed'], 'the address of the Person page, a Cyrillic original included; «Актёр» has no Latin name');
  }
  // the HTML document asks for the status only
  const db = d1Standin(file), status = await filmDetailVerdict({DB: db}, 'tmdb_1', {statusOnly: true});
  assert.deepEqual([status.htmlStatus, db.calls.queries + db.calls.batches], [200, 2]);
}

// ADR 0311: a removed Film answers like an unknown id, also through its redirect; restored, it is found again.
{
  const file = world();
  const decide = (request, kind, over) => exec(file, `INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('${request}','film:movie','${kind}',${over},'site','2026-12-26T12:00:00.000Z')`);
  decide('a', 'remove', 'NULL');
  for (const segment of ['tmdb_1', 'film%3Amovie', 'film%3Aold']) {
    const answer = await filmDetailVerdict({DB: d1Standin(file)}, segment);
    assert.deepEqual([answer.verdict, answer.apiStatus, answer.filmId, answer.display], ['absent', 404, undefined, undefined], segment);
  }
  decide('b', 'restore', '(SELECT MAX(seq) FROM film_catalog_removal_decision)');
  assert.equal((await filmDetailVerdict({DB: d1Standin(file)}, 'tmdb_1')).verdict, 'found');
}

// ---- one broken part stays one broken part ----
for (const [label, ddl, mode] of [
  ['metadata', 'DROP TABLE film_metadata;', 'legacy'],
  ['owner entries', 'ALTER TABLE owner_review_entry RENAME TO gone;', 'legacy'],
  ['owner marker', 'DROP TABLE owner_review_authority;', 'legacy'],
  ['title source', 'ALTER TABLE film_localization_source RENAME TO gone;', 'legacy'],
  ['person names', 'ALTER TABLE person_localization_source RENAME TO gone;', 'legacy'],
  ['portraits', 'ALTER TABLE person_portrait_source RENAME TO gone;', 'canonical'],
  ['person authority', 'DROP TABLE canonical_person_authority;', 'legacy'],
  ['retirement ledger', 'ALTER TABLE tmdb_retirement_decision RENAME TO gone;', 'legacy'],
]) {
  const file = world('', mode);
  exec(file, 'PRAGMA foreign_keys=OFF;' + ddl);
  for (const segment of ['tmdb_1', 'film%3Aold', 'tmdb_555']) await same(file, segment, label + ' ' + segment);
}
{
  // a failed base batch leaves the other parts served
  const file = world();
  exec(file, 'PRAGMA foreign_keys=OFF;ALTER TABLE film_metadata RENAME TO gone;');
  const {answer} = await measured(file, 'tmdb_1');
  assert.deepEqual([answer.verdict, answer.display.state, answer.sections.metadata.state], ['found', 'resolved', 'unavailable']);
}
// ---- an identity that moves between the identity snapshot and the base batch is refused, as by the closing fence ----
{
  const file = world();
  const db = d1Standin(file, {onBatch: async statements => { if (statements.some(item => /FROM film_metadata/.test(item.text))) exec(file, "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:movie','letterboxd','l2',1,0);"); }});
  const answer = await filmDetailVerdict({DB: db}, 'tmdb_1');
  assert.deepEqual([answer.verdict, answer.reason, answer.filmId], ['unavailable', 'identity_moved', undefined]);
}

// ---- every new statement seeks: no table scan ----
{
  const file = world('', 'canonical'), texts = [];
  const db = d1Standin(file, {onBatch: async statements => texts.push(...statements.map(item => item.text))});
  for (const segment of ['tmdb_1', 'l1', 'film%3Aold']) await filmDetailVerdict({DB: db}, segment);
  const legacy = world(), own = d1Standin(legacy, {onBatch: async statements => texts.push(...statements.map(item => item.text))});
  await filmDetailVerdict({DB: own}, 'tmdb_1');
  const names = /^SEARCH|^SCAN (CONSTANT ROW|chain|start|up|c|s|o|u|own|a|survivor|j|json_each|\(subquery|[0-9]+-ROW)/;
  const base = [...filmDetailRead('film:movie', {withCredits: true}).specs, ...filmCreditsRead('film:movie', 'canonical').specs].map(([sql]) => sql.slice(0, 40));
  const checked = texts.filter(text => /^SELECT \* FROM \(WITH RECURSIVE start/.test(text) || base.some(head => text.startsWith(head.split('?')[0])));
  assert.ok(checked.length >= 10);
  for (const text of new Set(checked)) {
    for (const {detail} of d1Standin(file).sql('EXPLAIN QUERY PLAN ' + text)) {
      const step = detail.replace(/^[|` -]+/, '');
      // the shared canonical cast selection keeps its own plan test (tests/film-detail-credits.mjs)
      if (text.includes('owner_review_entry')) assert.doesNotMatch(step, /owner_review_entry_1 \(kind=/, 'owner decisions are read by identity, not by kind');
      if (/^SCAN /.test(step) && !/AS \(?WITH a\(film_d/.test(text) && !text.includes('film_d,limit_d')) assert.match(step, names, step + ' <- ' + text.slice(0, 200));
    }
  }
}
// ---- production countries and characters (migration 0116): one batch, mapped to the canonical Person by the TMDB actor record ----
{
  const character = (record, position, name, voice = 0) => `INSERT INTO film_character (film_id,record_id,position,character_name,voice) VALUES ('film:movie','person:tmdb_actor/${record}',${position},${q(name)},${voice});`;
  const credit = (id, holder, ordinal) => `INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('film:movie','${id}','actor',${ordinal});`
    + `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('film:movie','${id}','${holder}','actor','legacy',${ordinal},NULL,NULL,'${AT}');`;
  const record = (id, holder) => [...new Set([holder, id])].map(own => `INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES ('${own}','${own.slice(7)}',1,'${AT}');`).join('') + `INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${id}','${holder}','tmdb','${AT}','${AT}');`;
  const name = (id, holder, value) => `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES ('${id}','${holder}','name','${value}','legacy',NULL,'original','${AT}',NULL);INSERT INTO person_alias VALUES ('${holder}','name','${value}',NULL);`;
  // 5: a Letterboxd credit whose Person also holds a TMDB actor record (a merge). 6: the Person holds only the TMDB director record of the same TMDB person.
  // 7: the Person only has trusted evidence of the TMDB id. 8: the TMDB actor record now belongs to another Person (a split), so it names nobody here.
  const extra = record('person:actor/merged', 'person:actor/merged') + record('person:tmdb_actor/55', 'person:actor/merged') + name('person:actor/merged', 'person:actor/merged', 'Merged') + credit('person:actor/merged', 'person:actor/merged', 3)
    + record('person:tmdb_director/66', 'person:tmdb_director/66') + name('person:tmdb_director/66', 'person:tmdb_director/66', 'Both') + credit('person:tmdb_director/66', 'person:tmdb_director/66', 4)
    + record('person:actor/bridged', 'person:actor/bridged') + name('person:actor/bridged', 'person:actor/bridged', 'Bridged') + credit('person:actor/bridged', 'person:actor/bridged', 5)
    + `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES ('person:actor/bridged','person:actor/bridged','tmdb_person','77',1,0,'tmdb','bridge','${AT}');`
    + record('person:tmdb_actor/88', 'person:tmdb_actor/88')
    + `INSERT INTO film_production_country (film_id,country_code,position) VALUES ('film:movie','US',0),('film:movie','DE',1);`
    + character(1, 0, 'Hero') + character(1, 1, 'Narrator', 1) + character(55, 0, 'Merged role') + character(66, 0, null, 1) + character(77, 0, 'Bridged role') + character(88, 0, 'Split away') + character(999, 0, 'Unknown actor');
  for (const mode of ['canonical', 'legacy']) {
    const file = world(extra, mode), before = sha(file);
    const {answer, trips} = await same(file, 'tmdb_1', mode + ' countries and characters');
    assert.equal(trips, 3, 'no extra round trip');
    assert.deepEqual(answer.sections.metadata.countries, ['US', 'DE'], 'stored order');
    const characters = Object.fromEntries(answer.sections.credits.people.filter(item => item.characters).map(item => [item.name.value, item.characters.map(role => [role.name, role.voice])]));
    assert.deepEqual(characters, mode === 'legacy' ? {} : {'Актёр': [['Hero', false], ['Narrator', true]], Merged: [['Merged role', false]], Both: [[null, true]], Bridged: [['Bridged role', false]]});
    assert.equal(sha(file), before, 'no GET writes');
    for (const sql of texts(file)) for (const {detail} of d1Standin(file).sql('EXPLAIN QUERY PLAN ' + sql)) assert.doesNotMatch(detail.replace(/^[|` -]+/, ''), /^SCAN (?!k\b|CONSTANT|\(subquery)/, detail);
  }
  function texts() { return filmPageDetailSpecs('film:movie', {characters: true}).map(([text]) => text.replace('?', "'film:movie'")); }
  // without the schema the answer is as before
  const file = world('', 'canonical');
  exec(file, 'PRAGMA foreign_keys=OFF;DROP TABLE film_character;DROP TABLE film_production_country;');
  const {answer} = await same(file, 'tmdb_1', 'no countries schema');
  assert.deepEqual([answer.verdict, answer.sections.metadata.countries, answer.sections.credits.state, answer.sections.credits.people.some(item => item.characters)], ['found', undefined, 'resolved', false]);
}
console.log('film-detail-base-read: ok');
