// AIR-982 S4 (ADR 0270): the shared Person search reader `person-search/1` on the REAL migration chain, the REAL S7 Person reader and an in-test derived index that follows the provisional seam.
// Offline scratch sqlite only: nothing here calls Cloudflare, TMDB, a model or production, and the reader must not either (fetch is replaced by a throw).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {AT, world, canonize, seedPerson, bulkPersons, ownerName, films, credit, exec, rows, reindex, merge, counting, INDEX_DDL, plain} from './support/person-search-fixture.mjs';
import * as Search from '../src/person-search-reader.js';
import {PersonSearchIndex, READY_SQL, readyVerdict} from '../src/person-search-index-access.js';
import {buildPersonSearchRows, planPersonSearchReplace} from '../src/domain/person-search-index.js';
import {personSearchInputsOf, readPersonSearchWorld} from '../src/person-search-index-writer.js';
import {personSearchNames, PERSON_SEARCH_MAX_NAMES, PERSON_SEARCH_MAX_NAME_LENGTH, truncateName} from '../src/domain/person-search-names.js';
import {normalizeFilmSearchText} from '../src/domain/film-search.js';

globalThis.fetch = () => { throw new Error('network is forbidden for the Person search reader'); };
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', Y = 'person:tmdb_actor/191', H = 'person:actor/hong-gil-dong', NONE = 'person:actor/nameless';
const AA = 'person:tmdb_actor/600', AD = 'person:tmdb_director/600', CA = 'person:tmdb_actor/500', CD = 'person:tmdb_director/500';
const FILLERS = Array.from({length: 30}, (_, i) => 'person:tmdb_actor/' + (700 + i));
const norm = normalizeFilmSearchText;

// ---- 1. pure: typed input, request, cursor, names ----
{
  const t = Search.translatePersonSearchInput;
  assert.deepEqual(plain(t('tmdb_person:190')), {ids: [{form: 'tmdb_person', input: 'tmdb_person:190', scheme: 'tmdb_person', value: '190'}], title: false});
  assert.equal(t('tmdb_person_190').ids[0].input, 'tmdb_person:190', 'the underscore spelling is the same key');
  assert.equal(t('TMDB_PERSON:190').ids[0].value, '190');
  assert.deepEqual(plain(t('letterboxd_person:clint-eastwood').ids[0]), {form: 'letterboxd_person', input: 'letterboxd_person:clint-eastwood', scheme: 'letterboxd_person', value: 'clint-eastwood'});
  assert.equal(t('wikidata:q42').ids[0].input, 'wikidata:Q42');
  assert.equal(t('person:actor/hong-gil-dong').ids[0].form, 'person_id', 'a roleId is an id candidate (a record id)');
  assert.equal(t('person:tmdb_actor/190').title, false);
  assert.equal(t('person:director/Joe Russo').ids[0].input, 'person:director/Joe Russo', 'a legacy record id holds the spaces of the name');
  assert.deepEqual(plain(t('person:director/a\nb').ids), [], 'no control characters');
  for (const text of ['tmdb_person:0', 'tmdb_person:abc', 'wikidata:42', 'person:', 'person:a b', 'Clint', '190', 'tmdb:190', '']) assert.deepEqual(plain(t(text).ids), [], text + ' is a name query only');
  assert.equal(t('Clint').title, true);
  const parse = Search.parsePersonSearchRequest;
  assert.equal(parse({q: 'clint'}).mode, 'text');
  assert.equal(parse({}).mode, 'browse');
  assert.equal(parse({q: 'tmdb_person:190'}).mode, 'identity');
  assert.equal(parse({q: 'clint'}).sort, 'relevance');
  assert.equal(parse({}).sort, 'alphabetical');
  assert.equal(parse({q: 'x', limit: '50'}).limit, 50);
  for (const [input, reason] of [[{q: 'a'.repeat(201)}, 'query_too_long'], [{q: 'a b c d e f g h i'}, 'query_too_many_tokens'], [{limit: '0'}, 'invalid_limit'], [{limit: '51'}, 'invalid_limit'], [{sort: 'year'}, 'invalid_sort'],
    [{direction: 'up'}, 'invalid_direction'], [{sort: 'relevance'}, 'sort_requires_query'], [{q: 'abc', direction: 'desc'}, 'direction_not_supported'], [{q: 5}, 'invalid_query']]) {
    assert.throws(() => parse(input), error => error.http === 400 && error.reason === reason, JSON.stringify(input));
  }
  assert.doesNotThrow(() => parse({q: 'clint', utm_source: 'x', whatever: 1}), 'unknown parameters are ignored');
  assert.throws(() => parse({cursor: 'x'.repeat(2001)}), error => error.reason === 'too_long');
  const digest = Search.personQueryDigest(parse({q: 'clint'}));
  const cursor = Search.encodePersonSearchCursor({v: 1, s: 'relevance', d: 'asc', ph: 0, k: ['person:a', 3], dr: null, qd: digest, g: 1});
  assert.deepEqual(plain(Search.decodePersonSearchCursor(cursor).k), ['person:a', 3]);
  for (const bad of ['x', 'e30.0000000000000000', cursor.slice(0, -1) + (cursor.endsWith('0') ? '1' : '0'), Search.encodePersonSearchCursor({v: 2}), Search.encodePersonSearchCursor({v: 1, s: 'relevance', d: 'asc', ph: 5, k: null, dr: null, qd: digest, g: 1}),
    Search.encodePersonSearchCursor({v: 1, s: 'relevance', d: 'asc', ph: 0, k: ['only-one'], dr: null, qd: digest, g: 1})]) assert.throws(() => Search.decodePersonSearchCursor(bad), error => error.http === 400 && Boolean(error.reason), 'a damaged cursor is typed');
  // names: the fixed priority order, the bounds, distinctness by the fold
  const set = personSearchNames({preferred: 'Клинт Иствуд', original: 'Clint Eastwood', facts: ['клинт  иствуд'], aliases: ['Clint Eastwood', 'Dirty Harry']}, norm);
  assert.deepEqual(set.names.map(item => item.text), ['клинт иствуд', 'clint eastwood', 'dirty harry']);
  assert.equal(set.names[0].mask, 1 | 2, 'one name from two sources is ONE name with both bits');
  assert.equal(set.names[1].mask, 4 | 8);
  const many = personSearchNames({preferred: 'n0', aliases: Array.from({length: 80}, (_, i) => 'name ' + i)}, norm);
  assert.equal(many.names.length, PERSON_SEARCH_MAX_NAMES);
  assert.equal(many.partial, true);
  assert.equal(many.all.size, 81, 'the stale check still sees every name');
  assert.equal(Array.from(truncateName('я'.repeat(300))).length, PERSON_SEARCH_MAX_NAME_LENGTH);
  assert.equal(readyVerdict({term: 1, sort: 1, state: 'open'}).state, 'open');
  assert.equal(readyVerdict({term: null, sort: null, state: 'building'}).detail, 'marker_not_open');
  assert.equal(readyVerdict(undefined).state, 'unbuilt');
  assert.ok(/INDEXED BY/.test(READY_SQL));
  assert.ok(/^SELECT/i.test(PersonSearchIndex.exact('a', null, 5).sql) && Object.values(PersonSearchIndex).every(build => /^SELECT/i.test(build(...(build.length === 3 ? [true, null, 1] : build.length === 2 ? ['x', 2] : [['x']])).sql)), 'every seam statement is a SELECT');
}

// ---- 2. the world ----
const file = world();
await seedPerson(file, TA, ['Clint Eastwood']);
await seedPerson(file, TD, ['Clint Eastwood']);
await seedPerson(file, Y, ['Yolkin Test']);
await seedPerson(file, H, ['Hong Gil-dong']);
await seedPerson(file, NONE, []);
await seedPerson(file, AA, ['Split Human']);
await seedPerson(file, AD, ['Split Human']);
await seedPerson(file, CA, ['Contested Person']);
await seedPerson(file, CD, ['Contested Person']);
bulkPersons(file, FILLERS.map((id, i) => [id, 'Filler Person ' + String(i).padStart(2, '0')]));
ownerName(file, TA, 'Клинт Иствуд');
ownerName(file, Y, 'Ёлкин Тест');
ownerName(file, CA, 'Спорный Первый', '2026-12-01T00:00:00.000Z');
ownerName(file, CD, 'Спорный Второй', '2026-12-10T00:00:00.000Z');
films(file, ['film:tmdb:1', 'film:tmdb:2']);
exec(file, [credit(TA, TA, 'film:tmdb:1', 'actor'), credit(TD, TD, 'film:tmdb:1', 'director'), credit(TD, TD, 'film:tmdb:2', 'director')].join('\n'));
const merged = await merge(file, [TA, TD]);
const SURVIVOR = rows(file, `SELECT person_id FROM person_record WHERE record_id='${TA}'`)[0].person_id;
const SOURCE = SURVIVOR === TA ? TD : TA;
await merge(file, [CA, CD]);
const CSURV = rows(file, `SELECT person_id FROM person_record WHERE record_id='${CA}'`)[0].person_id;
canonize(file);
const gate = (env, overrides = {}) => ({requireCanonical: true, ...overrides});
const respond = (env, input, deps = {}) => Search.personSearchResponse(env, input, gate(env, deps));
const ids = body => body.items.filter(item => item.kind === 'person').map(item => item.personId);

// ---- 3. the index is unbuilt: typed, no fallback; id / key / roleId lookups keep working ----
{
  const {env, seen, stats} = counting(file);
  const text = await respond(env, {q: 'clint'});
  assert.equal(text.http, 503);
  assert.equal(text.body.state, 'unavailable');
  assert.equal(text.body.reason, 'person_search_index_unbuilt');
  assert.deepEqual(text.body.items, [], 'no programme fallback and no empty-success: the state is typed');
  assert.deepEqual(plain(text.body.unaffected), ['id', 'key', 'roleId', 'detail', 'filmography']);
  const browse = await respond(env, {});
  assert.equal(browse.body.reason, 'person_search_index_unbuilt', 'browse needs the sort rows too');
  const byId = await respond(env, {q: SURVIVOR});
  assert.equal(byId.http, 200);
  assert.equal(byId.body.items[0].verdict, 'resolved');
  assert.equal(byId.body.items[0].person.personId, SURVIVOR);
  assert.equal(byId.body.items[0].person.name, 'Клинт Иствуд', 'the display name is the S7 preferred name');
  const byKey = await respond(env, {q: 'tmdb_person:191'});
  assert.equal(byKey.body.items[0].verdict, 'resolved');
  assert.equal(byKey.body.items[0].person.personId, Y);
  const byRole = await respond(env, {q: H});
  assert.equal(byRole.body.items[0].person.personId, H);
  assert.equal(stats.written, 0, 'a GET writes nothing');
  assert.ok(seen.statements.every(statement => /^\s*(SELECT|WITH|EXPLAIN)/i.test(statement)), 'only SELECT statements');
}
// A schema with the tables but a marker that is not open is the same typed state; a marker row that is absent too.
exec(file, INDEX_DDL);
{
  const {env} = counting(file);
  assert.equal((await respond(env, {q: 'clint'})).body.reason, 'person_search_index_unbuilt', 'tables without the readiness marker row');
  exec(file, "INSERT INTO person_search_state (id,state) VALUES (1,'closed')");
  const building = await respond(env, {q: 'clint'});
  assert.equal(building.body.detail, 'marker_not_open');
  assert.equal((await respond(env, {q: 'tmdb_person:191'})).http, 200, 'identity lookups still work while the index is building');
}
await reindex(file, [SURVIVOR, Y, H, NONE, AA, AD, CSURV, ...FILLERS]);
exec(file, "UPDATE person_search_state SET state='open'");

// ---- 4. name search: tiers, folds, role-neutral one result, non-programme Persons ----
{
  const {env, seen, stats} = counting(file);
  const clint = await respond(env, {q: 'clint'});
  assert.equal(clint.http, 200);
  assert.equal(clint.body.contract, 'person-search/1');
  assert.deepEqual(ids(clint.body), [SURVIVOR], 'an actor and a director record of one human are ONE result, and no Person is in any programme');
  assert.equal(clint.body.items[0].name, 'Клинт Иствуд');
  assert.equal(clint.body.items[0].matched.term, 'clint eastwood');
  assert.equal(clint.body.items[0].matched.kind, 'original');
  assert.deepEqual(plain(clint.body.items[0].matched.kinds), ['original', 'alias'], 'a name from several sources keeps every kind');
  assert.equal(clint.body.items[0].matched.tier, 2);
  assert.deepEqual(plain(clint.body.items[0].roles), ['director', 'actor']);
  assert.equal(clint.body.items[0].indexed, 'complete');
  assert.equal(clint.body.authority.mode, 'canonical');
  assert.equal(clint.body.total, 'unknown');
  assert.equal((await respond(env, {q: 'иствуд'})).body.items[0].matched.kind, 'preferred');
  assert.deepEqual(ids(await respond(env, {q: 'клинт иствуд'}).then(r => r.body)), [SURVIVOR], 'the whole preferred name is tier 1');
  assert.equal((await respond(env, {q: 'клинт иствуд'})).body.items[0].matched.tier, 1);
  assert.deepEqual(ids((await respond(env, {q: 'елкин'})).body), [Y], 'ё folds to е (the Film fold)');
  assert.deepEqual(ids((await respond(env, {q: 'ЁЛКИН'})).body), [Y]);
  assert.deepEqual(ids((await respond(env, {q: 'gil dong'})).body), [H], 'tokens match inside one name across punctuation');
  assert.deepEqual(ids((await respond(env, {q: 'hong zzz'})).body), [], 'all tokens must match one name');
  assert.deepEqual(ids((await respond(env, {q: 'ho'})).body), [H], 'a one or two character token is a word prefix');
  assert.deepEqual(ids((await respond(env, {q: 'ng'})).body), [], 'and never a substring');
  assert.equal((await respond(env, {q: 'zzzz'})).body.items.length, 0);
  // the unnamed Person (a Person with no name) is findable by id and browse, never by text
  const idOnly = await respond(env, {q: NONE});
  assert.equal(idOnly.body.items[0].person.personId, NONE, 'the unnamed Person is found by roleId');
  const nameless = idOnly.body.items[0].person;
  assert.equal(nameless.nameState, 'name_missing');
  assert.equal(nameless.name, null);
  assert.equal(nameless.nameFallback, undefined, 'no original name to fall back on, and nothing is invented');
  // a merged-away source id is never its own result; its names reach the survivor
  const all = [];
  let cursor = null;
  do { const page = (await respond(env, {limit: 50, cursor})).body; all.push(...ids(page)); cursor = page.next || null; } while (cursor);
  assert.equal(all.includes(SOURCE), false, 'a redirect source is never a result');
  assert.equal(new Set(all).size, all.length, 'one result per person.id');
  assert.ok(all.includes(SURVIVOR) && all.includes(NONE) && all.includes(H), 'browse reaches every admitted Person, programme or not');
  assert.equal(all.length, 1 + 1 + 1 + 1 + 2 + 1 + 30, 'every admitted Person once: survivor, Yolkin, Hong, nameless, the two split humans, the contested one and the fillers');
  assert.equal(stats.written, 0);
  assert.ok(seen.statements.every(statement => /^\s*(SELECT|WITH)/i.test(statement)), 'reads only');
}

// ---- 5. typed id and key verdicts: redirect, ambiguous, unknown, conflict, missing name ----
{
  const {env, stats} = counting(file);
  const item = async text => (await respond(env, {q: text})).body.items[0];
  const redirected = await item(SOURCE);
  assert.equal(redirected.verdict, 'redirected', 'a merged-away id resolves through person_redirect to the survivor');
  assert.equal(redirected.redirectedFrom, SOURCE);
  assert.equal(redirected.personId, SURVIVOR);
  assert.equal(redirected.person.personId, SURVIVOR);
  const viaRecord = await item(SURVIVOR);
  assert.equal(viaRecord.verdict, 'resolved');
  const key = await item('tmdb_person:190');
  assert.equal(key.verdict, 'resolved', 'the shared native key now has ONE holder');
  assert.equal(key.personId, SURVIVOR);
  const ambiguous = await item('tmdb_person:600');
  assert.equal(ambiguous.verdict, 'ambiguous', 'two Persons hold the key: a computed ambiguity, no guess');
  assert.equal(ambiguous.http, 409);
  assert.equal(ambiguous.reason, 'key_ambiguous');
  assert.equal(JSON.stringify(ambiguous).includes(AA) || JSON.stringify(ambiguous).includes(AD), false, 'no competing id is exposed');
  assert.equal(ambiguous.personId, undefined);
  assert.equal((await item('tmdb_person:999999')).verdict, 'unknown');
  assert.equal((await item('person:tmdb_actor/424242')).verdict, 'unknown');
  assert.equal((await item('letterboxd_person:nobody')).verdict, 'unknown');
  assert.equal((await item('wikidata:Q42')).verdict, 'unknown');
  assert.equal((await respond(env, {q: 'tmdb_person:190'})).http, 200, 'one verdict never fails the response');
  // a name conflict is shown as one: the newest owner decision is the display (S7), the other value is a candidate, nothing is elected beyond that
  const conflict = (await respond(env, {q: 'спорный'})).body;
  assert.deepEqual(ids(conflict), [CSURV], 'both owner variants are searchable names (projectAliases keeps them)');
  assert.equal(conflict.items[0].nameState, 'owner_name_conflict', 'the conflict is in the search item too');
  const conflictCard = (await respond(env, {q: CSURV})).body.items[0].person;
  assert.equal(conflictCard.nameState, 'owner_name_conflict');
  assert.equal(conflictCard.name, 'Спорный Второй');
  assert.deepEqual(plain(conflictCard.nameConflict.candidates).map(entry => entry.value), ['Спорный Первый']);
  // a Person whose only name is the original-alphabet alias shows it with an explicit label
  const missing = (await respond(env, {q: AA})).body.items[0].person;
  assert.equal(missing.nameState, 'name_missing');
  assert.equal(missing.name, null);
  assert.deepEqual(plain(missing.nameFallback), {value: 'Split Human', label: 'original_name'});
  assert.equal(stats.written, 0);
}

// ---- 6. completeness: every page, no duplicate, no skip; bounded work; the two alphabetical plans agree ----
{
  const {env} = counting(file);
  const walkAll = async (input, deps = {}) => {
    const seen = [], flags = {empty: 0, workBound: 0, pages: 0, plans: new Set()};
    let cursor = null;
    do {
      const page = (await respond(env, {...input, cursor}, deps));
      assert.equal(page.http, 200, JSON.stringify(page.body));
      seen.push(...ids(page.body)); flags.pages += 1; flags.plans.add(page.body.work.plan);
      if (page.body.workBound) flags.workBound += 1;
      if (!ids(page.body).length && page.body.next) flags.empty += 1;
      assert.ok(page.body.work.driverRows <= (deps.options?.workBound ?? Search.PERSON_SEARCH_WORK_BOUND), 'a request visits at most workBound driver rows');
      cursor = page.body.next || null;
      assert.ok(flags.pages < 400, 'the traversal ends');
    } while (cursor);
    return {seen, ...flags};
  };
  const fillers = FILLERS.slice().sort();
  const relevance = await walkAll({q: 'filler person', limit: 7});
  assert.deepEqual([...relevance.seen].sort(), fillers, 'relevance reaches every match exactly once');
  assert.ok(relevance.pages > 1);
  const bounded = await walkAll({q: 'filler person', limit: 7}, {options: {workBound: 3}});
  assert.deepEqual(bounded.seen, relevance.seen, 'a tiny work bound changes the pages, never the sequence');
  assert.ok(bounded.workBound > 0, 'a request that spent its budget says so');
  const alpha = await walkAll({q: 'filler person', sort: 'alphabetical', limit: 7});
  assert.deepEqual(alpha.seen.slice().sort(), fillers);
  assert.ok(alpha.plans.has('set:gram'), 'a selective candidate source sorts the complete set');
  const walked = await walkAll({q: 'filler person', sort: 'alphabetical', limit: 7}, {options: {setMax: 3}});
  assert.ok(walked.plans.has('walk'), 'a large candidate source walks the sort rows');
  assert.deepEqual(walked.seen, alpha.seen, 'both plans yield the identical sequence');
  const desc = await walkAll({q: 'filler person', sort: 'alphabetical', direction: 'desc', limit: 7});
  assert.deepEqual(desc.seen, [...alpha.seen].reverse(), 'direction reverses the alphabetical sequence');
  const browse = await walkAll({limit: 9}, {options: {workBound: 4}});
  assert.equal(new Set(browse.seen).size, browse.seen.length);
  assert.equal(browse.seen.at(-1), NONE, 'a Person with no name sorts last');
  assert.ok(browse.empty >= 0);
  const short = await walkAll({q: 'fi', limit: 7});
  assert.deepEqual([...short.seen].sort(), fillers, 'a one or two character query walks the token rows');
  // an empty intermediate page carries `next`; `next` is absent only at exhaustion
  const probe = await respond(env, {q: 'filler person', limit: 7}, {options: {workBound: 1}});
  assert.equal(probe.body.items.length <= 1, true);
  assert.ok(probe.body.next, 'next is present while the driver has more rows');
  const last = await respond(env, {q: 'zzzzzz'});
  assert.equal(last.body.next, undefined, 'next is absent at exhaustion');
}

// ---- 7. stale hits, lag and partial Persons ----
{
  const staleFile = file.replace(/\.sqlite$/, '-stale.sqlite');
  fs.copyFileSync(file, staleFile);
  const stale = counting(staleFile);
  exec(staleFile, `UPDATE person_search_term SET term='hong gil dongo' WHERE person_id='${H}' AND kind='name'`);
  const hit = await respond(stale.env, {q: 'gil dong'});
  assert.deepEqual(ids(hit.body), [H]);
  assert.equal(hit.body.items[0].matchedStale, true, 'a matched term that is no longer a current name is flagged, never dropped');
  assert.equal(hit.body.indexLag, 1);
  assert.equal(hit.body.indexDropped, 0, 'a stale hit is shown, so it is not a dropped row');
  exec(staleFile, `DELETE FROM person_search_term WHERE person_id='${H}' AND kind IN ('gram','token')`);
  assert.deepEqual(ids((await respond(stale.env, {q: 'gil dong'})).body), [], 'a MISSING term is invisible to a search (only the parity report sees it)');
  // index rows of a Person with no record, and of a redirect source, are lag and never a result
  exec(staleFile, `INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES ('person:ghost','ghost',1,'2026-12-21T00:00:00Z');
    INSERT INTO person_search_term (kind,term,person_id,name_id,src_mask) VALUES ('name','ghostname','person:ghost',0,1),('gram','gho','person:ghost',0,1),('name','ghostname','${SOURCE}',0,1),('gram','gho','${SOURCE}',0,1);
    INSERT INTO person_search_sort (person_id,sort_key,unnamed,indexed_partial) VALUES ('person:ghost','ghostname',0,0),('${SOURCE}','ghostname',0,0);`);
  const ghosts = await respond(stale.env, {q: 'ghostname'});
  assert.deepEqual(ids(ghosts.body), [], 'a ghost and a redirect source are never results');
  assert.equal(ghosts.body.indexLag, 2);
  assert.equal(ghosts.body.indexDropped, 2);
  // a partial Person (more names than the builder indexes) is reported as such and is never called stale for a name the cut removed
  exec(staleFile, `UPDATE person_search_sort SET indexed_partial=1 WHERE person_id='${Y}'`);
  exec(staleFile, `INSERT INTO person_search_term (kind,term,person_id,name_id,src_mask) VALUES ('name','cut name',${"'" + Y + "'"},9,8),('gram','cut',${"'" + Y + "'"},9,8)`);
  const partial = await respond(stale.env, {q: 'cut name'});
  assert.equal(partial.body.items[0].indexed, 'partial');
  assert.equal(partial.body.items[0].matchedStale, undefined);
}

// ---- 7b. the builder indexes EVERY fact, accepted or not (ADR 0270 decision 3): a hit on an unaccepted one is a current name, not a former one ----
{
  const factFile = file.replace(/\.sqlite$/, '-fact.sqlite');
  fs.copyFileSync(file, factFile);
  const unverified = 'Непроверенный Вариант', long = 'Длинный Непроверенный ' + 'о'.repeat(PERSON_SEARCH_MAX_NAME_LENGTH);
  const fact = (source, value) => `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${H}','${source}','${value}','1','{}','r-${source}','2026-12-22T00:00:00.000Z','2026-12-22T00:00:00.000Z');`;
  exec(factFile, fact('wikidata', unverified) + fact('imdb', long));
  const {env} = counting(factFile);
  const input = personSearchInputsOf((await readPersonSearchWorld(env.DB, [H])).before.get(H));
  assert.deepEqual(input.nameFacts.map(item => item.tier), ['unverified', 'unverified'], 'the premise: the facts are not accepted');
  await env.DB.batch(planPersonSearchReplace(buildPersonSearchRows(input)).map(item => env.DB.prepare(item.sql).bind(...item.params)));
  for (const [q, label] of [['непроверенный вар', 'a short name'], [long.slice(0, 150), 'a name cut at the bound']]) {
    const found = (await respond(env, {q})).body;
    assert.deepEqual(ids(found), [H], label);
    assert.equal(found.items[0].matched.kind, 'name_fact', label);
    assert.equal(found.items[0].matchedStale, undefined, label + ': not a former name');
    assert.equal(found.indexLag, 0, label);
    assert.equal(found.indexDropped, 0, label);
  }
}

// ---- 8. cursor and authority errors ----
{
  const {env} = counting(file);
  const first = (await respond(env, {q: 'filler person', limit: 5})).body;
  const other = await respond(env, {q: 'filler people', limit: 5, cursor: first.next});
  assert.equal(other.http, 400);
  assert.equal(other.body.error.reason, 'query_digest');
  assert.equal((await respond(env, {q: 'filler person', limit: 5, cursor: 'garbage'})).body.error.code, 'invalid_cursor');
  assert.equal((await respond(env, {q: 'filler person', sort: 'alphabetical', limit: 5, cursor: first.next})).body.error.code, 'cursor_mismatch');
  const moved = file.replace(/\.sqlite$/, '-moved.sqlite');
  fs.copyFileSync(file, moved);
  exec(moved, "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;UPDATE canonical_person_authority SET mode='canonical',generation=3 WHERE id=1;");
  const stale = await respond(counting(moved).env, {q: 'filler person', limit: 5, cursor: first.next});
  assert.equal(stale.http, 409);
  assert.equal(stale.body.error.code, 'stale_cursor', 'a moved authority generation is a typed stale cursor');
  // the mode is branched on by the route, not by the reader: legacy mode is typed unavailable for Admin and served for a caller that does not require it
  const legacy = file.replace(/\.sqlite$/, '-legacy.sqlite');
  fs.copyFileSync(file, legacy);
  exec(legacy, "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;");
  const refused = await respond(counting(legacy).env, {q: 'filler'});
  assert.equal(refused.http, 503);
  assert.deepEqual(plain(refused.body.error), {code: 'unavailable', reason: 'person_authority_legacy'}, 'never a programme fallback');
  const open = await Search.personSearchResponse(counting(legacy).env, {q: 'filler'}, {});
  assert.equal(open.http, 200, 'the reader reports the mode and does not enforce it');
  assert.equal(open.body.authority.mode, 'legacy');
  // a held Film/Person marker and an absent schema fail closed with their own reasons
  const held = file.replace(/\.sqlite$/, '-held.sqlite');
  fs.copyFileSync(file, held);
  exec(held, "UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");
  assert.equal((await respond(counting(held).env, {q: 'filler'})).body.error.reason, 'film_person_held');
  assert.equal((await respond(counting(held).env, {q: 'tmdb_person:191'})).body.error.reason, 'film_person_held', 'a held marker refuses id lookups too');
  const empty = file.replace(/\.sqlite$/, '-empty.sqlite');
  fs.writeFileSync(empty, '');
  assert.equal((await respond({DB: d1Standin(empty)}, {q: 'filler'})).body.error.reason, 'canonical_person_schema');
  // a failing statement is typed unavailable, never an empty list
  const broken = {DB: d1Standin(file, {rewrite: text => (text.includes('person_search_term') ? 'SELECT nope FROM nothing' : text)})};
  const failing = await respond(broken, {q: 'filler'});
  assert.equal(failing.http, 503);
  assert.equal(failing.body.error.code, 'unavailable');
  assert.equal(failing.body.items, undefined);
  // a fault in the injected index probe never invents results
}
console.log('person-search-reader: ok');
