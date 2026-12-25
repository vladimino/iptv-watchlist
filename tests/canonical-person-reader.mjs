// AIR-758 (ADR 0236 card S7, ADR 0242): the dormant Canonical Person read model and the complete reverse filmography.
// Offline scratch sqlite only: nothing here calls Cloudflare, TMDB, a model or production, and the reader must not either (fetch is replaced by a throw).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';
import * as Members from '../src/canonical-person-membership.js';
import * as Reader from '../src/canonical-person-reader.js';
import * as Model from '../src/domain/canonical-person-read-model.js';
import * as Policy from '../src/domain/person-name-policy.js';

globalThis.fetch = () => { throw new Error('network is forbidden for the Person reader'); };
const AT = '2026-12-05T10:00:00.000Z';
const plain = value => JSON.parse(JSON.stringify(value));
const code = promise => promise.then(() => null, error => error.code || error.message);
const LA = 'person:actor/clint-eastwood', LD = 'person:director/clint-eastwood', TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190';
const evidence = (value, extra = {kind: 'ru_label', proof: {key: 'Q42', responseDigest: 'sha:q42'}}) => JSON.stringify({language: 'ru', languageBasis: 'explicit', languageValue: value, ...extra});

// ---- 1. the pure model ----
{
  const f = (recordId, status, source, authority, value, origin = 'dimension', observedAt = AT, language = null) => ({recordId, status, source, authority, value, origin, observedAt, language});
  const PROOF = {key: 'Q1', responseDigest: 'sha:1'};
  // the persisted shapes of person-name-policy.js: an external fact needs its typed kind, value-bound language AND the identity-verified response proof; an AI fact needs the validated proof bound to its value and input
  const ext = (recordId, source, kind, value, observedAt = AT) => ({...f(recordId, null, source, null, value, 'source', observedAt, 'ru'), provenance: {kind, proof: PROOF}, sourceVersion: 'sv'});
  const owner = f('r1', 'reviewed', 'owner', 'owner', 'Владелец');
  const wiki = ext('r2', 'wikidata', 'ru_label', 'Википедия');
  const tmdbTr = ext('r3', 'tmdb', 'ru_translation', 'ТМДБ');
  const aka = ext('r6', 'tmdb', 'aka', 'Прозвище');
  const VALIDATED = {validated: true, kind: 'ru_translation', model: '@cf/test/model', promptVersion: 'v1', inputDigest: 'in:1', acceptedValue: 'Модель', confidence: 'high', quality: 'shape_only'};
  const ai = {...f('r4', 'provisional', 'ai', null, 'Модель'), provenance: VALIDATED, sourceVersion: 'v1'};
  const dict = f('r5', 'reviewed', 'dictionary', 'dictionary', 'Словарь');
  const all = [dict, ai, aka, tmdbTr, wiki, owner];
  assert.equal(Model.preferredName(all).value, 'Владелец', 'owner first');
  assert.equal(Model.preferredName(all.filter(item => item !== owner)).value, 'Википедия', 'then the Wikidata ru label');
  assert.equal(Model.preferredName([dict, ai, aka, tmdbTr]).value, 'ТМДБ', 'then the TMDB ru translation');
  assert.equal(Model.preferredName([dict, ai, aka]).value, 'Прозвище', 'then a TMDB Cyrillic AKA');
  assert.equal(Model.preferredName([dict, ai]).value, 'Модель', 'a validated provisional AI value is the best name left once a dictionary-era row is no name (AIR-980)');
  assert.equal(Model.preferredName([dict, ai]).status, 'provisional');
  // the evidence and the source version travel with the name
  assert.deepEqual(plain(Model.preferredName([dict, ai]).evidence), {kind: 'ru_translation', model: '@cf/test/model', promptVersion: 'v1', inputDigest: 'in:1', confidence: 'high', quality: 'shape_only'});
  assert.equal(Model.preferredName([dict, ai]).sourceVersion, 'v1');
  assert.deepEqual(plain(Model.preferredName([wiki]).evidence), {kind: 'ru_label', proof: PROOF});
  // The AI tier needs the VALIDATED proof bound to the value; metadata strings are not proof (the exact counterexample of the review: model and prompt only).
  const badAi = [{...ai, provenance: null}, {...ai, provenance: {}}, {...ai, provenance: {model: 'fake', promptVersion: 'fake'}}, {...ai, provenance: {...VALIDATED, validated: false}}, {...ai, provenance: {...VALIDATED, validated: 'true'}},
    {...ai, provenance: {...VALIDATED, inputDigest: ''}}, {...ai, provenance: {...VALIDATED, inputDigest: undefined}}, {...ai, provenance: {...VALIDATED, model: ' '}}, {...ai, provenance: {...VALIDATED, promptVersion: undefined}},
    {...ai, provenance: {...VALIDATED, acceptedValue: 'Другое'}}, {...ai, provenance: {...VALIDATED, acceptedValue: undefined}}, {...ai, provenance: {...VALIDATED, kind: 'aka'}},
    {...ai, origin: 'source', value: 'Неверный Latin x', provenance: null}, {...ai, value: 'Latin only', provenance: {...VALIDATED, acceptedValue: 'Latin only'}}, {...ai, origin: 'source', provenance: {model: 'fake', promptVersion: 'fake'}, value: 'Брюс Уиллис'}];
  for (const raw of badAi) {
    assert.equal(Model.preferredName([raw]).status, 'missing', 'an ai row without the validated, value-bound proof is not a name');
    assert.equal(Model.preferredName([dict, raw]).value, null, 'and a dictionary-era row is no fallback name (AIR-980)');
    assert.equal(Model.projectAliases({aliases: [], facts: [raw], preferred: Model.preferredName([raw])})[0].type, 'unverified', 'it stays a searchable alias');
  }
  assert.equal(Model.preferredName([{...ai, origin: 'source', status: null}]).status, 'provisional', 'a validated ai source row is admitted too');
  // The EXTERNAL tier needs typed kind, value-bound Russian language AND the identity-verified response proof. A language flag or a source name alone is not external.
  const badExternal = [{...wiki, provenance: {kind: 'ru_label'}}, {...wiki, provenance: {kind: 'ru_label', proof: {key: 'Q1'}}}, {...wiki, provenance: {kind: 'ru_label', proof: {responseDigest: 'd'}}}, {...wiki, provenance: {kind: 'ru_label', proof: {key: ' ', responseDigest: 'd'}}},
    {...wiki, provenance: null}, {...wiki, language: null}, {...wiki, provenance: {kind: 'aka', proof: PROOF}}, {...wiki, provenance: {kind: 'ru_translation', proof: PROOF}}, {...tmdbTr, provenance: {kind: 'ru_label', proof: PROOF}}, {...tmdbTr, provenance: {proof: PROOF}},
    {...wiki, source: 'tmdb_translation'}, {...wiki, source: 'legacy'}, {...wiki, source: 'epg'}, {...f('x', null, 'wikidata', null, 'Только язык', 'source', AT, 'ru')}, {...wiki, value: 'English', language: 'ru'}];
  for (const raw of badExternal) {
    assert.equal(Model.preferredName([raw]).status, 'missing', 'an external fact without kind, language and identity proof is not a name: ' + JSON.stringify(raw.provenance) + ' ' + raw.source);
    assert.equal(Model.preferredName([dict, raw]).value, null);
  }
  assert.equal(Model.projectAliases({aliases: [], facts: [badExternal[0]], preferred: Model.preferredName([badExternal[0]])})[0].type, 'unverified');
  // the shared leaf itself: the ranking, displayability and sufficiency the Person Enrichment writer consumes too
  assert.deepEqual(['owner', 'wikidata_ru_label', 'tmdb_ru_translation', 'tmdb_aka', 'ai', 'missing'].map(tier => Policy.RANK[tier]), [100, 90, 80, 70, 60, 0]);
  assert.equal(Policy.RANK.bridge, undefined, 'AIR-980: the historical bridge tier is retired');
  const cand = (source, kind, value, extra = {}) => ({source, kind, value, ...extra});
  assert.equal(Policy.rankOf(cand('ai', 'ru_translation', 'Имя')), 0, 'an AI candidate without the validated flag is missing');
  assert.equal(Policy.rankOf(cand('ai', 'ru_translation', 'Имя', {validated: true})), 60);
  assert.equal(Policy.displayable(cand('wikidata', 'ru_label', 'Latin')), false, 'an automatic tier needs Russian script');
  assert.equal(Policy.displayable(cand('owner', 'owner', 'Latin Owner')), true);
  assert.equal(Policy.sufficient(cand('ai', 'ru_translation', 'Имя', {validated: true})), false, 'AI never stops further work');
  assert.equal(Policy.sufficient(cand('tmdb', 'aka', 'Имя')), true);
  assert.equal(Policy.candidateOfFact({...wiki, provenance: {kind: 'ru_label'}}), null);
  assert.deepEqual(plain(Policy.candidateOfFact(wiki)), {value: 'Википедия', recordId: 'r2', observedAt: AT, source: 'wikidata', kind: 'ru_label'});
  assert.ok(!/^\s*import\b/m.test(fs.readFileSync('src/domain/person-name-policy.js', 'utf8')), 'the shared policy is a pure leaf with no imports');
  // AIR-980: the stored dictionary-era name (reviewed or demoted provisional) is no name authority: a Person with only such a row is `missing` (the pending-enrichment state), never blank or a crash, and its value stays a searchable alias.
  const demoted = {...f('r7', 'provisional', 'dictionary', null, 'Демот'), provenance: {authority: 'bridge', demotedFrom: 'dictionary'}};
  for (const row of [dict, demoted, {...dict, origin: 'source', status: null}]) {
    assert.equal(Policy.candidateOfFact(row), null, 'a dictionary-era row maps to no candidate');
    const name = Model.preferredName([row], 'Original Name');
    assert.deepEqual(plain(name), {value: null, status: 'missing', tier: 'missing', source: null, authority: null, recordId: null, sourceVersion: null, evidence: null, original: 'Original Name', conflicts: [], signal: null});
    assert.equal(Model.topNameFact([row]), null, 'the enrichment writer sees no stored display, so it may replace it');
    assert.equal(Model.projectAliases({aliases: [], facts: [row], preferred: name})[0].type, 'unverified', 'the value stays searchable');
  }
  assert.equal(Model.preferredName([dict, demoted, owner]).value, 'Владелец', 'owner still wins beside dictionary-era rows');
  assert.deepEqual(plain(Model.preferredName([], 'Hong Gil-dong')), {value: null, status: 'missing', tier: 'missing', source: null, authority: null, recordId: null, sourceVersion: null, evidence: null, original: 'Hong Gil-dong', conflicts: [], signal: null});
  assert.equal(Model.preferredName([{...ai, value: '  '}, f('r', 'rejected', 'x', null, 'Нет')]).status, 'missing', 'an empty or unaccepted value is no name');
  for (let i = 0; i < 6; i++) { const shuffled = [...all].sort(() => Math.random() - 0.5); assert.deepEqual(plain(Model.preferredName(shuffled)), plain(Model.preferredName(all))); }
  // Decision 6: the MOST RECENT owner decision wins across a merge; the older one is kept, and the conflict is signalled for the owner queue.
  const older = f('r1', 'reviewed', 'owner', 'owner', 'Старое', 'dimension', '2026-01-01T00:00:00.000Z');
  const newer = f('r2', 'reviewed', 'owner', 'owner', 'Новое', 'dimension', '2026-12-01T00:00:00.000Z');
  for (const order of [[older, newer], [newer, older]]) {
    const name = Model.preferredName(order);
    assert.equal(name.value, 'Новое'); assert.deepEqual(plain(name.conflicts).map(item => item.value), ['Старое']); assert.equal(name.signal, 'owner_name_conflict');
    assert.deepEqual(plain(Model.projectAliases({aliases: [], facts: order, preferred: name})).map(item => item.value).sort(), ['Новое', 'Старое'], 'both owner variants stay aliases');
  }
  assert.equal(Model.preferredName([ext('a', 'wikidata', 'ru_label', 'Один'), ext('b', 'wikidata', 'ru_label', 'Два', '2026-12-04T00:00:00.000Z')]).signal, 'name_conflict');
  assert.equal(Model.preferredName([ext('a', 'wikidata', 'ru_label', 'Один'), ext('b', 'wikidata', 'ru_label', 'Два', '2026-12-04T00:00:00.000Z')]).value, 'Один', 'newest observation within one tier');
  // Unsupported values are never a Russian-first name: an unlisted source, a listed source without value-bound evidence, English text, a bare reviewed value.
  const unverified = [f('a', null, 'legacy', null, 'English name', 'source', AT, 'ru'), f('b', null, 'wikidata', null, 'Без доказательства', 'source', AT, null), f('c', 'reviewed', 'wikidata', null, 'Просто проверено'), f('d', 'provisional', 'ai', null, 'Latin only'), f('e', 'provisional', 'wikidata', null, 'Кэш', 'dimension', AT, null)];
  assert.equal(Model.preferredName(unverified).status, 'missing');
  assert.equal(Model.preferredName([...unverified, dict]).status, 'missing', 'unverified candidates and a dictionary-era row are no name');
  assert.equal(Model.preferredName([...unverified, ai]).value, 'Модель', 'nor validated AI');
  const aliases = Model.projectAliases({aliases: [{value: 'Clint Eastwood', kind: 'name', recordId: 'r1', type: 'credit'}, {value: 'clint  eastwood', kind: 'name', recordId: 'r2', type: 'credit'}], facts: [owner, unverified[0]], preferred: Model.preferredName([owner])});
  assert.equal(aliases.length, 3);
  assert.equal(aliases.find(item => item.value === 'Владелец').preferred, true);
  assert.equal(aliases.find(item => item.value === 'English name').type, 'unverified', 'an unverified value is searchable, never a name');
  assert.equal(Model.originalName([{kind: 'name', value: 'B', type: 'credit', recordId: 'r2'}, {kind: 'name', value: 'A', type: 'original', recordId: 'r9'}]), 'A');
  // cursor
  const member = await Model.membershipDigest(TA, [TD, TA]);
  assert.equal(member, await Model.membershipDigest(TA, [TA, TD]));
  assert.notEqual(member, await Model.membershipDigest(TA, [TA]));
  assert.notEqual(member, await Model.membershipDigest(TD, [TA, TD]));
  const token = Model.encodeCursor({personId: TA, role: null, after: 'film:x/ю', member});
  assert.deepEqual(plain(Model.decodeCursor(token)), {kind: 'film', personId: TA, role: null, after: 'film:x/ю', member});
  for (const bad of [undefined, '', 'x!', 'e30', Model.encodeCursor({personId: TA, role: 'writer', after: 'f', member}), Model.encodeCursor({personId: TA, after: 'f', member: 'zz'}), Model.encodeCursor({kind: 'other', personId: TA, after: 'f', member}), token + '.', 'a'.repeat(2700)]) assert.equal(Model.decodeCursor(bad), null);
  assert.equal(Model.pageLimit(undefined), 50); assert.equal(Model.pageLimit(0), null); assert.equal(Model.pageLimit(91), null); assert.equal(Model.pageLimit(1.5), null); assert.equal(Model.pageLimit(90), 90);
  assert.deepEqual(plain(Model.mergeFilmIds({director: ['f2', 'f5'], actor: ['f1', 'f2', 'f3']}, 3)), {page: ['f1', 'f2', 'f3'], hasMore: true});
}

// ---- 2. the reader on the real schema ----
const chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-r' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const IDS = [LA, LD, TA, TD, 'person:tmdb_actor/191', 'person:tmdb_actor/192', 'person:role/hong'];
const world = () => {
  const file = copyOf(chain);
  exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,NULL,'${AT}');
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${IDS.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
  `);
  return file;
};
const trace = {statements: []};
const envOf = (file, options = {}) => ({DB: d1Standin(file, {onQuery: text => { trace.statements.push(text); }, ...options})});
const writeEnv = file => ({DB: d1Standin(file)});
const rev = (file, id) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r);
const source = id => (id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd');
const keyOf = id => (id.startsWith('person:tmdb') ? ['tmdb_person', id.split('/')[1]] : ['letterboxd_person', id.split('/')[1]]);
const seed = async (file, ids = [LA, LD, TA, TD], name = 'Clint Eastwood') => {
  for (const id of ids) {
    const [scheme, value] = keyOf(id);
    await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: id, expectedRevision: 0, records: [{recordId: id, source: source(id), externalIds: [{scheme, value, trusted: true, source: source(id), obtained: 'credit', observedAt: AT}], aliases: [{value: name, source: source(id), type: 'credit', observedAt: AT}], credits: []}]});
  }
};
const films = (file, count, prefix = 'film:r/') => exec(file, 'INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ' + Array.from({length: count}, (_, i) => `('${prefix}${String(i).padStart(4, '0')}',1,NULL,'${AT}')`).join(',') + ';');
const credit = (person, record, film, role, ordinal = 0, character = null) => `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${film}','${record}','${person}','${role}','tmdb',${ordinal},${character ? `'${character}'` : 'NULL'},NULL,'${AT}');`;
const mergeOf = (file, ids, mergeId = 'm:' + ids.join('+')) => Members.mergePersons(writeEnv(file), {mergeId, personIds: ids, expectedRevisions: Object.fromEntries(ids.map(id => [id, rev(file, id)])), basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
const walk = async (env, input) => {
  const seen = []; let cursor = null; let pages = 0;
  do { const page = await Reader.readPersonFilmography(env, {...input, cursor}); seen.push(...page.films); cursor = page.nextCursor; pages++; assert.ok(pages < 1000); } while (cursor);
  return {seen, pages};
};

// 2.1 refusals: no schema, a held marker, bad input
{
  const empty = path.join(path.dirname(chain), 'person-reader-empty.sqlite'); fs.writeFileSync(empty, '');
  assert.equal(await code(Reader.readCanonicalPerson(envOf(empty), TA)), 'canonical_person_schema', 'before O1 the reader refuses, it never guesses');
  const file = world();
  assert.equal(await code(Reader.readCanonicalPerson(envOf(file), 'Clint Eastwood')), 'person_read_invalid', 'a name is not a selector');
  assert.equal(await code(Reader.readPersonFilmography(envOf(file), {personId: TA, role: 'writer'})), 'person_read_invalid');
  assert.equal(await code(Reader.readPersonFilmography(envOf(file), {personId: TA, limit: 0})), 'person_read_invalid');
  assert.equal(await code(Reader.readPersonFilmography(envOf(file), {personId: TA, limit: 91})), 'person_read_invalid');
  assert.equal(await code(Reader.readPersonAliases(envOf(file), {personId: TA, limit: 91})), 'person_read_invalid');
  assert.equal(await code(Reader.resolvePersonByKey(envOf(file), {scheme: 'name', value: 'x'})), 'person_read_invalid');
  assert.deepEqual(plain(await Reader.readCanonicalPerson(envOf(file), TA)), {found: false, requestedId: TA, id: TA, redirected: false, authority: {mode: 'legacy', generation: 0}}, 'an unknown Person is reported, not invented');
  exec(file, "UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");
  assert.equal(await code(Reader.readCanonicalPerson(envOf(file), TA)), 'film_person_held', 'a held marker is the fail-closed gate');
  assert.equal(await code(Reader.readPersonFilmography(envOf(file), {personId: TA})), 'film_person_held');
}

// 2.2 the Person: names by the one hierarchy over real legacy rows, aliases, ids, roles, no portrait, merge and redirect
{
  const file = world();
  await seed(file);
  films(file, 3);
  exec(file, [credit(TA, TA, 'film:r/0000', 'actor'), credit(TD, TD, 'film:r/0000', 'director'), credit(LA, LA, 'film:r/0001', 'actor')].join('\n'));
  const env = envOf(file);
  const bare = await Reader.readCanonicalPerson(env, TA);
  assert.equal(bare.found, true);
  assert.deepEqual(plain(bare.name), {value: null, status: 'missing', tier: 'missing', source: null, authority: null, recordId: null, sourceVersion: null, evidence: null, original: 'Clint Eastwood', conflicts: [], signal: null});
  assert.deepEqual(bare.portrait, {reference: null, source: null, license: null, attribution: null, licenseUrl: null, status: 'absent', recordId: null}, 'no portrait row is the proven absent portrait (AIR-757), never fabricated');
  assert.deepEqual(plain(bare.roles), ['actor']);
  assert.deepEqual(plain(bare.aliases).map(item => [item.value, item.preferred]), [['Clint Eastwood', false]]);
  // before the merge the actor and the director record of TMDB 190 sit in two Persons (legacy shadow): the key has no unique holder, so NEITHER presents it as effective
  assert.deepEqual(plain(bare.externalIds), [{scheme: 'tmdb_person', value: '190', native: true, holder: 'ambiguous', holderPersonId: null, effective: false, records: [TA], assertions: [{recordId: TA, source: 'tmdb', obtained: 'credit', trusted: true, conflicting: false, observedAt: AT}]}]);
  assert.equal((await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '190'})).state, 'ambiguous', 'the resolution says the same');
  assert.deepEqual(plain(bare.partial), {records: false, externalIds: false, aliases: false, formerIds: false});
  assert.equal(bare.aliasCursor, null);
  // REAL legacy rows: a cached Wikidata candidate without value-bound language evidence is no name (it stays a searchable unverified alias); an AI value is provisional; a dictionary-era row is no name any more (AIR-980)
  exec(file, `
  INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES ('${TA}','localization','provisional','ai','Клинт Иствуд (ИИ)',NULL,'${AT}'),('${LA}','localization','reviewed','dictionary','Клинт Иствуд (словарь)','dictionary','${AT}');
  INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${TA}','wikidata','Клинт Иствуд','v1','{}','req-1','${AT}','${AT}'),('${TA}','legacy','Clint Eastwood Jr','v1','{}','req-2','${AT}','${AT}');`);
  // a raw `ai` row with no validation provenance (a legacy or hand-written row) is NOT a name, however Russian it looks; it stays a searchable unverified alias
  const raw = await Reader.readCanonicalPerson(env, TA);
  assert.deepEqual([raw.name.value, raw.name.status], [null, 'missing'], 'a raw ai row is not validated AI');
  assert.ok(raw.aliases.some(item => item.value === 'Клинт Иствуд (ИИ)' && item.type === 'unverified'));
  // metadata strings alone (model and prompt) are still not validation
  exec(file, `UPDATE person_dimension SET provenance_json='{"model":"@cf/test/model","promptVersion":"2026-12-05","confidence":0.8}' WHERE person_id='${TA}';`);
  assert.equal((await Reader.readCanonicalPerson(env, TA)).name.status, 'missing', 'model and prompt strings are not proof');
  exec(file, `UPDATE person_dimension SET provenance_json='{"validated":true,"kind":"ru_translation","model":"@cf/test/model","promptVersion":"2026-12-05","inputDigest":"in:1","acceptedValue":"Клинт Иствуд (ИИ)","confidence":"high","quality":"shape_only"}' WHERE person_id='${TA}';`);
  const ai = await Reader.readCanonicalPerson(env, TA);
  assert.deepEqual([ai.name.value, ai.name.status], ['Клинт Иствуд (ИИ)', 'provisional'], 'a value stored with the validated-AI provenance is provisional; Cyrillic and a source name alone are not external evidence');
  assert.deepEqual(plain(ai.name.evidence), {kind: 'ru_translation', model: '@cf/test/model', promptVersion: '2026-12-05', inputDigest: 'in:1', confidence: 'high', quality: 'shape_only'}, 'the provenance is kept in the read contract');
  assert.ok(ai.aliases.some(item => item.value === 'Клинт Иствуд' && item.type === 'unverified'));
  assert.ok(ai.aliases.some(item => item.value === 'Clint Eastwood Jr' && !item.preferred));
  // AIR-980: a Person whose only name is a stored dictionary-era row (reviewed, then the demoted provisional shape the earlier O5 operation wrote) reads as the `missing` (pending enrichment) state, never blank or a crash; the value stays a searchable alias.
  for (const [label, update] of [['reviewed', ''], ['demoted', `UPDATE person_dimension SET status='provisional',authority=NULL,provenance_json='{"authority":"bridge","demotedFrom":"dictionary"}' WHERE person_id='${LA}' AND dimension='localization';`]]) {
    if (update) exec(file, update);
    const dictOnly = await Reader.readCanonicalPerson(env, LA);
    assert.deepEqual([dictOnly.found, dictOnly.name.value, dictOnly.name.status, dictOnly.name.tier], [true, null, 'missing', 'missing'], label + ' dictionary row: no display name');
    assert.ok(dictOnly.aliases.some(item => item.value === 'Клинт Иствуд (словарь)' && item.type === 'unverified' && !item.preferred), label + ' dictionary row stays a searchable alias');
    assert.equal(sql(file, `SELECT COUNT(*) n FROM person_dimension WHERE person_id='${LA}' AND dimension='localization' AND value='Клинт Иствуд (словарь)'`)[0].n, 1, 'the stored row is kept');
  }
  // language evidence WITHOUT the identity-verified response proof is not external
  exec(file, `UPDATE person_localization_source SET provenance_json='${evidence('Клинт Иствуд', {})}' WHERE person_id='${TA}' AND source='wikidata';`);
  assert.equal((await Reader.readCanonicalPerson(env, TA)).name.status, 'provisional', 'a language flag alone is not external; the validated AI value stays');
  exec(file, `UPDATE person_localization_source SET provenance_json='${evidence('Клинт Иствуд')}' WHERE person_id='${TA}' AND source='wikidata';`);
  const external = await Reader.readCanonicalPerson(env, TA);
  assert.deepEqual([external.name.value, external.name.status, external.name.source], ['Клинт Иствуд', 'external', 'wikidata'], 'value-bound Russian evidence from a credible source is external');
  exec(file, `UPDATE person_localization_source SET provenance_json='${evidence('Другое значение')}' WHERE person_id='${TA}' AND source='wikidata';`);
  assert.equal((await Reader.readCanonicalPerson(env, TA)).name.status, 'provisional', 'evidence bound to another value proves nothing');
  exec(file, `UPDATE person_dimension SET status='reviewed',authority='owner',source='owner',value='Клинт Иствуд!' WHERE person_id='${TA}';`);
  assert.deepEqual([(await Reader.readCanonicalPerson(env, TA)).name.value, (await Reader.readCanonicalPerson(env, TA)).name.status], ['Клинт Иствуд!', 'owner'], 'the owner name is never outranked');
  // a merge: the retired id still resolves, the survivor carries both roles and every record
  const merged = await mergeOf(file, [TA, TD]);
  const survivor = merged.survivor;
  const viaRetired = await Reader.readCanonicalPerson(env, survivor === TA ? TD : TA);
  assert.equal(viaRetired.found, true); assert.equal(viaRetired.redirected, true); assert.equal(viaRetired.id, survivor);
  assert.deepEqual(plain(viaRetired.roles), ['director', 'actor']);
  assert.deepEqual(plain(viaRetired.records).map(item => item.recordId), [TA, TD].sort());
  assert.deepEqual(plain(viaRetired.formerIds), [survivor === TA ? TD : TA]);
  assert.equal(viaRetired.externalIds.length, 1, 'actor and director records of one TMDB id are one key');
  assert.deepEqual(plain(viaRetired.externalIds[0].records), [TA, TD], 'both native records carry it');
  assert.deepEqual([viaRetired.externalIds[0].holder, viaRetired.externalIds[0].effective], ['self', true], 'after the merge the survivor is the one holder');
}

// 2.2b owner decisions of different dates across a merge: the most recent wins, both stay, the conflict is signalled (real person_dimension rows)
{
  const file = world();
  await seed(file, [TA, TD]);
  exec(file, `INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES ('${TA}','localization','reviewed','owner','Старое','owner','2026-01-01T00:00:00.000Z'),('${TD}','localization','reviewed','owner','Новое','owner','2026-12-01T00:00:00.000Z');`);
  await mergeOf(file, [TA, TD]);
  const person = await Reader.readCanonicalPerson(envOf(file), TA);
  assert.deepEqual([person.name.value, person.name.signal, plain(person.name.conflicts).map(item => item.value)], ['Новое', 'owner_name_conflict', ['Старое']]);
  assert.ok(person.aliases.some(item => item.value === 'Старое' && item.type === 'owner'));
}

// 2.2c scalars are read by priority, never from a prefix: a Person with more records and aliases than the list caps
{
  const file = world();
  await seed(file, [TA, 'person:tmdb_actor/191']);
  const extra = Array.from({length: 230}, (_, i) => `person:tmdb_actor/${5000 + i}`);
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${extra.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
  INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ${extra.map(id => `('${id}','${TA}','tmdb','${AT}','${AT}')`).join(',')};
  INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at) VALUES ${Array.from({length: 450}, (_, i) => `('${extra[i % 230]}','${TA}','name','Alias ${String(i).padStart(4, '0')}','tmdb',NULL,'alias','${AT}')`).join(',')};
  INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at) VALUES ('${extra[229]}','${TA}','name','Original Name','tmdb',NULL,'original','${AT}');
  INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES ('${extra[229]}','localization','reviewed','owner','Владелец последней записи','owner','${AT}');`);
  const person = await Reader.readCanonicalPerson(envOf(file), TA);
  assert.equal(person.name.value, 'Владелец последней записи', 'an owner fact on the last record is never lost to a prefix');
  assert.equal(person.name.original, 'Original Name', 'the original alias is chosen from ALL aliases');
  assert.equal(person.partial.records, true); assert.equal(person.partial.aliases, true); assert.ok(person.aliasCursor);
  assert.equal(person.records.length, 200);
  assert.ok(person.aliases.some(item => item.value === 'Владелец последней записи' && item.type === 'owner'), 'an accepted name is an alias whatever the stored alias page says');
  // the cut alias list continues without a gap or a repeat
  const rows = []; let cursor = null;
  do { const page = await Reader.readPersonAliases(envOf(file), {personId: TA, limit: 90, cursor}); rows.push(...page.aliases); cursor = page.nextCursor; } while (cursor);
  assert.equal(rows.length, 452); assert.equal(new Set(rows.map(item => item.recordId + item.value)).size, 452);
  const first = await Reader.readPersonAliases(envOf(file), {personId: TA, limit: 90});
  assert.equal(await code(Reader.readPersonAliases(envOf(file), {personId: 'person:tmdb_actor/191', cursor: first.nextCursor})), 'person_cursor_invalid', 'a cursor belongs to its Person');
  assert.equal(await code(Reader.readPersonFilmography(envOf(file), {personId: TA, cursor: first.nextCursor})), 'person_cursor_invalid', 'an alias cursor is not a film cursor');
}

// 2.3 the complete reverse filmography
{
  const file = world();
  await seed(file, [TA, TD]);
  await mergeOf(file, [TA, TD], 'm');
  const person = TA;
  films(file, 260);
  const lines = [];
  for (let i = 0; i < 260; i++) {
    const film = 'film:r/' + String(i).padStart(4, '0');
    lines.push(credit(person, TA, film, 'actor', 15, 'Role A'));                  // an ensemble position beyond ten
    if (i % 4 === 0) lines.push(credit(person, TA, film, 'actor', 16, 'Role B')); // two characters in one Film: one Film, not two
    if (i % 10 === 0) lines.push(credit(person, TD, film, 'director', 0));        // both roles in one Film
  }
  exec(file, lines.join('\n'));
  assert.equal(sql(file, 'SELECT COUNT(*) n FROM watchlist_film')[0].n, 0, 'no Film is on the Watchlist, in the EPG, a favourite or a top ten: the catalog is the boundary');
  const env = envOf(file);
  const all = await walk(env, {personId: person, limit: 90});
  assert.equal(all.pages, 3, '260 Films at 90 a page');
  assert.equal(all.seen.length, 260, 'a very large filmography is served in pages, never refused');
  assert.deepEqual(plain(all.seen).map(item => item.filmId), [...plain(all.seen).map(item => item.filmId)].sort());
  assert.equal(new Set(all.seen.map(item => item.filmId)).size, 260, 'distinct Films');
  assert.deepEqual(plain(all.seen[0].roles), ['director', 'actor']);
  assert.deepEqual(plain(all.seen[1].roles), ['actor']);
  assert.equal(all.seen.filter(item => item.roles.length === 2).length, 26);
  // the role filter decides INCLUSION only: every role of an included Film is still returned
  const directed = await walk(env, {personId: person, role: 'director', limit: 7});
  assert.equal(directed.seen.length, 26);
  assert.ok(directed.seen.every(item => item.roles.length === 2 && item.roles[0] === 'director' && item.roles[1] === 'actor'), 'a director-filtered Film that is also an acting credit carries both roles');
  assert.equal((await walk(env, {personId: person, role: 'actor', limit: 90})).seen.length, 260);
  // the retired id gives the same Person; the first page reports partial completeness and a cursor
  const first = await Reader.readPersonFilmography(env, {personId: TD, limit: 25});
  assert.equal(first.id, TA); assert.equal(first.redirected, true); assert.equal(first.complete, false); assert.equal(first.films.length, 25); assert.ok(first.nextCursor);
  assert.equal((await walk(env, {personId: person, limit: 90})).seen.at(-1).filmId, 'film:r/0259');
  // the live keyset is honest: a Film that sorts before the cursor and appears after page 1 is not served late (a restart sees it); one after the cursor is; nothing repeats
  const page1 = await Reader.readPersonFilmography(env, {personId: person, limit: 90});
  exec(file, "INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:a/before',1,NULL,'" + AT + "'),('film:z/after',1,NULL,'" + AT + "');\n" + credit(person, TA, 'film:a/before', 'actor', 0) + credit(person, TA, 'film:z/after', 'actor', 0));
  const rest = []; let cursor = page1.nextCursor;
  while (cursor) { const next = await Reader.readPersonFilmography(env, {personId: person, limit: 90, cursor}); rest.push(...next.films); cursor = next.nextCursor; }
  const ids = rest.map(item => item.filmId);
  assert.ok(!ids.includes('film:a/before')); assert.ok(ids.includes('film:z/after'));
  assert.equal(new Set([...page1.films.map(item => item.filmId), ...ids]).size, page1.films.length + ids.length, 'no Film repeats across pages');
  assert.ok((await walk(env, {personId: person, limit: 90})).seen.some(item => item.filmId === 'film:a/before'), 'a restart sees the late Film');
  // a cursor belongs to its Person, its role filter and its kind
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: LA, cursor: page1.nextCursor})), 'person_cursor_stale', 'a cursor for a Person that no longer has members is stale');
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: person, role: 'actor', cursor: page1.nextCursor})), 'person_cursor_invalid');
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: person, cursor: 'not-a-cursor!'})), 'person_cursor_invalid');
}

// 2.3b a retired Film id never becomes a second Film: the reader fails closed instead of guessing (complementary roles across pages)
{
  const file = world();
  await seed(file, [TA, TD]);
  await mergeOf(file, [TA, TD], 'm');
  films(file, 12, 'film:q/');
  exec(file, [credit(TA, TA, 'film:q/0000', 'actor'), credit(TA, TA, 'film:q/0005', 'actor'), credit(TA, TD, 'film:q/0001', 'director'), credit(TA, TA, 'film:q/0009', 'actor'),
    "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:q/0001','film:q/0000','" + AT + "');"].join('\n'));
  const env = envOf(file);
  const error = await Reader.readPersonFilmography(env, {personId: TA, limit: 90}).then(() => null, caught => caught);
  assert.equal(error.code, 'person_filmography_noncanonical'); assert.equal(error.filmId, 'film:q/0001'); assert.equal(error.redirectedTo, 'film:q/0000');
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: TA, limit: 1})), null, 'a page before the retired Film is served');
  assert.equal(await code(walk(env, {personId: TA, limit: 1})), 'person_filmography_noncanonical', 'a traversal never completes over an inconsistent row');
}

// 2.3c membership changes between pages invalidate the cursor, through the REAL writers (mergePersons, splitPerson): the ledger, the redirect and the moved credits are the writers' own.
{
  const file = world();
  await seed(file, [TA, LA]);
  films(file, 40, 'film:s/');
  const rows = [];
  for (let i = 10; i < 40; i++) rows.push(credit(TA, TA, 'film:s/' + String(i).padStart(4, '0'), 'actor'));
  // LA is a different record of the same human: it shares the VERIFIED Film film:tmdb:1 with TA (the co-credit the writer proves the merge on) and adds Films smaller than the cursor of page 1
  rows.push(credit(TA, TA, 'film:tmdb:1', 'actor'), credit(LA, LA, 'film:tmdb:1', 'actor'), credit(LA, LA, 'film:s/0001', 'actor'), credit(LA, LA, 'film:s/0002', 'actor'), credit(LA, LA, 'film:s/0039', 'actor'));
  exec(file, rows.join('\n'));
  const env = envOf(file);
  const page1 = await Reader.readPersonFilmography(env, {personId: TA, limit: 10});
  assert.ok(page1.nextCursor);
  const aliasPage1 = await Reader.readCanonicalPerson(env, TA);
  assert.equal(aliasPage1.aliasCursor, null, 'two aliases fit the first page');
  const merged = await Members.mergePersons(writeEnv(file), {mergeId: 'm:real', personIds: [TA, LA], expectedRevisions: {[TA]: rev(file, TA), [LA]: rev(file, LA)}, basis: 'co_credit', evidence: {films: ['film:tmdb:1'], names: ['clint eastwood']}, at: AT});
  assert.ok(merged && !merged.already, 'the real writer applied the merge');
  assert.equal(sql(file, "SELECT COUNT(*) n FROM person_merge WHERE merge_id='m:real' AND kind='merge' AND basis='co_credit'")[0].n, 1, 'the ledger row of the real merge');
  const survivor = sql(file, "SELECT survivor_person_id s FROM person_merge WHERE merge_id='m:real'")[0].s;
  const retired = survivor === TA ? LA : TA;
  assert.equal(sql(file, `SELECT COUNT(*) n FROM person_redirect WHERE from_id='${retired}' AND to_person_id='${survivor}'`)[0].n, 1, 'the real redirect');
  assert.equal(sql(file, `SELECT COUNT(*) n FROM person_record WHERE person_id='${survivor}'`)[0].n, 2, 'both records now belong to the survivor');
  // the cursor of page 1 belonged to TA's old membership: a Film smaller than it (0001, 0002) would be skipped, and `complete` would be a lie
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: TA, limit: 10, cursor: page1.nextCursor})), 'person_cursor_stale', 'a real merge between pages invalidates the cursor');
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: retired, limit: 10, cursor: page1.nextCursor})), 'person_cursor_invalid', 'a cursor of another requested id is never accepted');
  const restart = await walk(env, {personId: TA, limit: 10});
  assert.equal(restart.seen.length, 33, 'a restart sees the complete union through the redirect, each Film once');
  assert.ok(restart.seen.some(item => item.filmId === 'film:s/0001'));
  assert.deepEqual(plain(restart.seen.find(item => item.filmId === 'film:s/0039').roles), ['actor']);
  // a split between pages, through the real splitPerson that reverts the merge
  const again = await Reader.readPersonFilmography(env, {personId: survivor, limit: 10});
  const split = await Members.splitPerson(writeEnv(file), {splitId: 's:real', personId: survivor, expectedRevision: rev(file, survivor), separate: [LA], reverts: 'm:real', basis: 'split', at: AT});
  assert.equal(split.created.length, 1, 'the real writer split the record off');
  const fresh = split.created[0].personId;
  assert.equal(sql(file, "SELECT COUNT(*) n FROM person_merge WHERE merge_id='s:real' AND kind='split'")[0].n, 1, 'the ledger row of the real split');
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: survivor, limit: 10, cursor: again.nextCursor})), 'person_cursor_stale', 'a real split between pages invalidates the cursor');
  assert.equal((await walk(env, {personId: survivor, limit: 10})).seen.length, 31, 'after the split the survivor is complete without the separated record');
  assert.equal((await walk(env, {personId: fresh, limit: 10})).seen.length, 4, 'the new Person owns the credits of its record');
  // the same holds for an alias continuation, and a continuation whose Person has vanished is stale, never an empty complete list
  exec(file, "INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at) VALUES " + Array.from({length: 450}, (_, i) => `('${TA}','${survivor}','name','Alias ${String(i).padStart(3, '0')}','tmdb',NULL,'credit','${AT}')`).join(',') + ';');
  const big = await Reader.readCanonicalPerson(env, survivor);
  assert.ok(big.aliasCursor && big.partial.aliases);
  // the writers never delete a record (a trigger forbids it): this fixture drops that guard in the SCRATCH copy only, to prove the reader refuses a continuation whose holder has no records left
  const guard = sql(file, "SELECT sql FROM sqlite_master WHERE name='person_record_no_delete'")[0].sql;
  exec(file, 'DROP TRIGGER person_record_no_delete; PRAGMA foreign_keys=OFF; DELETE FROM person_record_alias WHERE person_id=\'' + survivor + '\'; DELETE FROM film_person_credit_record WHERE person_id=\'' + survivor + '\'; DELETE FROM person_record WHERE person_id=\'' + survivor + '\';\n' + guard + ';');
  assert.equal(await code(Reader.readPersonAliases(env, {personId: survivor, cursor: big.aliasCursor})), 'person_cursor_stale', 'a continuation of a vanished holder is stale, not found:false complete:true');
  assert.equal((await Reader.readPersonAliases(env, {personId: survivor})).complete, true, 'without a cursor an unknown Person is plainly not found');
  assert.equal(await code(Reader.readPersonAliases(env, {personId: survivor, cursor: 'x!'})), 'person_cursor_invalid');
}

// 2.3d the digest is a live-read guard, proven separately with direct SQL (a fixture race, NOT a writer execution)
{
  const file = world();
  await seed(file, [TA, 'person:tmdb_actor/191']);
  films(file, 12, 'film:u/');
  exec(file, Array.from({length: 12}, (_, i) => credit(TA, TA, 'film:u/' + String(i).padStart(4, '0'), 'actor')).join('\n'));
  const env = envOf(file);
  const first = await Reader.readPersonFilmography(env, {personId: TA, limit: 5});
  exec(file, `UPDATE person_record SET person_id='${TA}' WHERE record_id='person:tmdb_actor/191';`);
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: TA, limit: 5, cursor: first.nextCursor})), 'person_cursor_stale', 'a raw membership change is caught by the digest alone');
}

// 2.4 bounded work, no write, no network
{
  const file = world();
  await seed(file, [TA, 'person:tmdb_actor/191']);
  films(file, 1500);
  exec(file, Array.from({length: 1500}, (_, i) => credit(TA, TA, 'film:r/' + String(i).padStart(4, '0'), 'actor', i % 40)).join('\n'));
  const rowStats = {read: 0, written: 0};
  const before = trace.statements.length;
  const env = envOf(file, {rowStats});
  await Reader.readPersonFilmography(env, {personId: TA, limit: 1});
  const small = rowStats.read; rowStats.read = 0;
  await Reader.readPersonFilmography(env, {personId: TA, limit: 10});
  assert.ok(rowStats.read - small <= 25, 'nine more Films cost a bounded number of extra rows (' + (rowStats.read - small) + ')');
  assert.equal(rowStats.written, 0);
  await Reader.readCanonicalPerson(env, TA);
  await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '190'});
  const issued = trace.statements.slice(before);
  assert.ok(issued.length > 0 && issued.every(text => /^\s*(SELECT|WITH)\b/i.test(text)), 'a read issues SELECT statements only');
  assert.ok(!issued.some(text => /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(text.replace(/'[^']*'/g, ''))), 'no statement writes');
  // ACTUAL work (SQLite VM steps), not the plan string or the number of rows returned: ten thousand duplicate credits of the first Film and thousands of credits of an unrelated Person do not move it
  const steps = (db, statement) => Number(/(?:Virtual Machine Steps|VM-steps):\s*(\d+)/.exec(String(sqliteSync(['-bail', db], {input: ".stats on\n" + statement + ";\n", encoding: 'utf8'}).stdout))?.[1]);
  const pageSql = Reader.FILM_IDS_SQL.replace(/\?/g, () => '@p').split('@p');
  const bind = values => pageSql.reduce((text, part, index) => text + part + (index < values.length ? (typeof values[index] === 'number' ? values[index] : "'" + values[index] + "'") : ''), '');
  const page = db => steps(db, bind([TA, 'actor', '', TA, 'actor', 3]));
  const baseline = page(file);
  assert.ok(baseline > 0, 'the VM step counter works');
  const heavy = copyOf(file);
  exec(heavy, 'INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES (\'film:dup/x\',1,NULL,\'' + AT + '\');\n' + Array.from({length: 4000}, (_, i) => credit(TA, TA, 'film:r/0000', 'actor', 100 + i)).join('\n') + '\n' + Array.from({length: 3000}, (_, i) => credit('person:tmdb_actor/191', 'person:tmdb_actor/191', 'film:r/' + String(i % 1500).padStart(4, '0'), 'actor', 200 + i)).join('\n'));
  const loaded = page(heavy);
  assert.ok(loaded <= baseline * 1.25 + 20, 'duplicate credits of one Film and unrelated Persons do not make a small page costlier (' + baseline + ' vs ' + loaded + ')');
  // the same page through the real reader still serves the same Films
  assert.deepEqual(plain((await Reader.readPersonFilmography(envOf(heavy), {personId: TA, limit: 3})).films).map(item => item.filmId), ['film:r/0000', 'film:r/0001', 'film:r/0002']);
}

// 2.5 key resolution and the effective native key: native-first, independent of a disputed bridge
{
  const file = world();
  await seed(file, [TA, 'person:tmdb_actor/191', 'person:tmdb_actor/192']);
  const env = envOf(file);
  assert.deepEqual(plain(await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '190'})), {state: 'resolved', personId: TA, native: true, key: {scheme: 'tmdb_person', value: '190'}});
  // record 191 asserts the key of 190 through a bridge row: the native mapping of 190 does not move
  await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: 'person:tmdb_actor/191', expectedRevision: rev(file, 'person:tmdb_actor/191'), records: [{recordId: 'person:tmdb_actor/191', source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
  assert.equal(sql(file, "SELECT COUNT(*) n FROM person_record_external_id WHERE record_id='person:tmdb_actor/191' AND value='190'")[0].n, 1, 'the bridge row is stored');
  assert.equal((await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '190'})).personId, TA, 'a disputed bridge never moves a native key');
  // THE LEGACY SHADOW FIXTURE, BEFORE any rejection: 191 holds native 191 and a trusted, non-rejected bridge assertion of 190. Native precedence (holderSql) maps 190 to TA only, so 191 must NOT present 190 as
  // its effective key, although the raw assertion is trusted and unrejected; the projection and the resolver agree, and no claim is stored for another holder.
  const claims = key => sql(file, `SELECT person_id FROM person_key_claim WHERE scheme='tmdb_person' AND value='${key}'`).map(row => row.person_id);
  const before = await Reader.readCanonicalPerson(env, 'person:tmdb_actor/191');
  const keyOf190 = people => people.externalIds.find(item => item.value === '190');
  assert.deepEqual([keyOf190(before).native, keyOf190(before).holder, keyOf190(before).holderPersonId, keyOf190(before).effective], [false, 'other', TA, false], 'a trusted foreign assertion is not an effective key');
  assert.deepEqual(plain(keyOf190(before).assertions).map(item => [item.trusted, item.conflicting]), [[true, false]], 'the raw flags survive under assertions');
  const own191 = before.externalIds.find(item => item.value === '191');
  assert.deepEqual([own191.native, own191.holder, own191.effective], [true, 'self', true]);
  assert.deepEqual((await Reader.readCanonicalPerson(env, TA)).externalIds.filter(item => item.value === '190').map(item => [item.holder, item.effective]), [['self', true]]);
  assert.deepEqual(claims('190'), [TA], 'the stored claim agrees with the effective holder');
  // after a REJECTION of the assertion nothing changes in the effective mapping
  exec(file, "UPDATE person_record_external_id SET conflicting=1,trusted=0 WHERE record_id='person:tmdb_actor/191' AND value='190';");
  const holder = await Reader.readCanonicalPerson(env, 'person:tmdb_actor/191');
  const native191 = holder.externalIds.find(item => item.value === '191'), asserted190 = keyOf190(holder);
  assert.deepEqual([native191.native, native191.holder, native191.effective], [true, 'self', true]);
  assert.deepEqual([asserted190.native, asserted190.holder, asserted190.effective], [false, 'other', false], 'a rejected bridge assertion is raw provenance of a key held elsewhere');
  assert.deepEqual(plain(asserted190.assertions).map(item => [item.trusted, item.conflicting]), [[false, true]]);
  const native190 = (await Reader.readCanonicalPerson(env, TA)).externalIds.find(item => item.value === '190');
  assert.deepEqual([native190.native, native190.holder, native190.effective], [true, 'self', true], 'the native key of 190 is untouched by the rejected row elsewhere');
  assert.equal((await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '190'})).personId, TA);
  // a bridge-only key nobody trusts: no holder at all
  await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: 'person:tmdb_actor/192', expectedRevision: rev(file, 'person:tmdb_actor/192'), records: [{recordId: 'person:tmdb_actor/192', source: 'tmdb', externalIds: [{scheme: 'wikidata', value: 'Q5', trusted: false, source: 'wikidata', obtained: 'external_ids', observedAt: AT}]}]});
  const q5 = (await Reader.readCanonicalPerson(env, 'person:tmdb_actor/192')).externalIds.find(item => item.value === 'Q5');
  assert.deepEqual([q5.holder, q5.effective], ['none', false], 'an untrusted assertion maps to nobody');
  assert.equal((await Reader.resolvePersonByKey(env, {scheme: 'wikidata', value: 'Q5'})).state, 'unknown');
  // SPLIT NATIVE HOLDERS in legacy mode: the actor and the director record of one id in two Persons. Neither presents the key as effective; the resolver says ambiguous; no claim is stored; the dormant reader writes nothing
  await seed(file, [LA, LD]);
  for (const id of [LA, LD]) {
    const mine = (await Reader.readCanonicalPerson(env, id)).externalIds.find(item => item.value === 'clint-eastwood');
    assert.deepEqual([mine.native, mine.holder, mine.effective], [true, 'ambiguous', false], 'a split native key is held by nobody effectively');
  }
  assert.deepEqual(plain(await Reader.resolvePersonByKey(env, {scheme: 'letterboxd_person', value: 'clint-eastwood'})), {state: 'ambiguous', personId: null, native: true, key: {scheme: 'letterboxd_person', value: 'clint-eastwood'}});
  assert.deepEqual(sql(file, "SELECT person_id FROM person_key_claim WHERE scheme='letterboxd_person'"), [], 'no claim for an ambiguous key');
  // once the writer merges them (a real merge), the one holder is effective
  await mergeOf(file, [LA, LD], 'm:lb');
  const joined = await Reader.readCanonicalPerson(env, LA);
  assert.deepEqual(joined.externalIds.filter(item => item.value === 'clint-eastwood').map(item => [item.holder, item.effective]), [['self', true]]);
  // a bare native pair: actor and director records of one TMDB id with NO explicit key row still show the native key, from the record ids
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/777','tmdb_actor/777',1,'${AT}'),('person:tmdb_director/777','tmdb_director/777',1,'${AT}');
  INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_actor/777','person:tmdb_actor/777','tmdb','${AT}','${AT}'),('person:tmdb_director/777','person:tmdb_actor/777','tmdb','${AT}','${AT}');`);
  const bare = await Reader.readCanonicalPerson(env, 'person:tmdb_actor/777');
  assert.deepEqual(plain(bare.externalIds), [{scheme: 'tmdb_person', value: '777', native: true, holder: 'self', holderPersonId: 'person:tmdb_actor/777', effective: true, records: ['person:tmdb_actor/777', 'person:tmdb_director/777'], assertions: []}]);
  assert.deepEqual(plain(await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '777'})), {state: 'resolved', personId: 'person:tmdb_actor/777', native: true, key: {scheme: 'tmdb_person', value: '777'}}, 'the resolution agrees with the projection');
  // a TMDB assertion with no native holder anywhere is NOT native: the scheme alone proves nothing
  const imdb = (id, scheme, value) => Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: id, expectedRevision: rev(file, id), records: [{recordId: id, source: 'tmdb', externalIds: [{scheme, value, trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
  await imdb('person:tmdb_actor/192', 'tmdb_person', '888');
  assert.deepEqual(plain(await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '888'})), {state: 'resolved', personId: 'person:tmdb_actor/192', native: false, key: {scheme: 'tmdb_person', value: '888'}}, 'a bridge-only TMDB key resolves to its one holder and is not native');
  assert.deepEqual((await Reader.readCanonicalPerson(env, 'person:tmdb_actor/192')).externalIds.filter(item => item.value === '888').map(item => [item.native, item.holder, item.effective]), [[false, 'self', true]]);
  // a bridge-only key held by two Persons is a computed ambiguity, never stored; unknown keys are unknown
  await imdb(TA, 'imdb_nm', 'nm0000142');
  assert.equal((await Reader.resolvePersonByKey(env, {scheme: 'imdb_nm', value: 'nm0000142'})).personId, TA);
  assert.deepEqual((await Reader.readCanonicalPerson(env, TA)).externalIds.filter(item => item.value === 'nm0000142').map(item => [item.native, item.holder, item.effective]), [[false, 'self', true]], 'a normal unique bridge is effective for its holder');
  await imdb('person:tmdb_actor/192', 'imdb_nm', 'nm0000142');
  assert.deepEqual(plain(await Reader.resolvePersonByKey(env, {scheme: 'imdb_nm', value: 'nm0000142'})), {state: 'ambiguous', personId: null, native: false, key: {scheme: 'imdb_nm', value: 'nm0000142'}});
  assert.equal(sql(file, "SELECT COUNT(*) n FROM person_key_claim WHERE scheme='imdb_nm'")[0].n, 0, 'the ambiguity is computed, not materialized');
  for (const id of [TA, 'person:tmdb_actor/192']) assert.deepEqual((await Reader.readCanonicalPerson(env, id)).externalIds.filter(item => item.value === 'nm0000142').map(item => [item.holder, item.effective]), [['ambiguous', false]], 'two trusted bridge holders: neither is effective');
  assert.equal((await Reader.resolvePersonByKey(env, {scheme: 'wikidata', value: 'Q1'})).state, 'unknown');
  assert.deepEqual(plain(await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '999'})), {state: 'unknown', personId: null, native: false, key: {scheme: 'tmdb_person', value: '999'}});
}

// ---- 2.5 D1 refuses a compound SELECT with many terms (AIR-763): the reader must not build one ----
// sqlite accepts a UNION ALL of any length, D1 does not (`too many terms in compound SELECT`, observed for 12 terms; the exact cutoff is not claimed). The guard below is the test binding's model of that refusal at >= 12 terms.
{
  const terms = text => (text.match(/\bUNION(\s+ALL)?\b/gi) || []).length + 1;
  const guarded = (file, seen = []) => envOf(file, {onQuery: text => { seen.push(text); if (terms(text) >= 12) throw Object.assign(new Error('D1_ERROR: too many terms in compound SELECT at offset 0: SQLITE_ERROR'), {kind: 'request', details: {status: 400}}); }});
  const oldRoles = count => "SELECT p.film_id,EXISTS (SELECT 1 FROM film_person_credit_record WHERE person_id=? AND role='director' AND film_id=p.film_id) AS director,EXISTS (SELECT 1 FROM film_person_credit_record WHERE person_id=? AND role='actor' AND film_id=p.film_id) AS actor FROM (" + Array(count).fill('SELECT ? AS film_id').join(' UNION ALL ') + ') p';
  const oldKeys = count => Array(count).fill('SELECT ? AS scheme,? AS value').join(' UNION ALL ');
  // the guard refuses exactly the two shapes the reader used to build and accepts the fixed ones
  assert.ok(terms(oldRoles(20)) >= 12 && terms(oldRoles(90)) >= 12 && terms(oldKeys(45)) >= 12, 'the old shapes are over the guard');
  assert.ok(terms(oldRoles(1)) < 12 && terms(oldKeys(1)) < 12, 'and a small old shape is not');
  const probe = guarded(world());
  for (const text of [oldRoles(20), oldKeys(45)]) await assert.rejects(probe.DB.prepare(text).bind(...Array(text.split('?').length - 1).fill('x')).all(), /too many terms in compound SELECT/);
  // the former_id case of the live failure: 20 distinct Films, 22 credit rows, both roles; read through the RETIRED id; every page size, with and without the role filter
  const file = world();
  await seed(file, [TA, TD]);
  await mergeOf(file, [TA, TD], 'm');
  films(file, 20, 'film:g/');
  const rows = [];
  for (let i = 0; i < 20; i++) rows.push(credit(TA, TA, 'film:g/' + String(i).padStart(4, '0'), 'actor', 0));
  rows.push(credit(TA, TD, 'film:g/0003', 'director', 0), credit(TA, TD, 'film:g/0011', 'director', 0));
  exec(file, rows.join('\n'));
  assert.equal(sql(file, 'SELECT COUNT(*) n FROM film_person_credit_record')[0].n, 22);
  const expected = Array.from({length: 20}, (_, i) => ({filmId: 'film:g/' + String(i).padStart(4, '0'), roles: i === 3 || i === 11 ? ['director', 'actor'] : ['actor']}));
  for (const limit of [1, 12, 20, 90]) {
    const seen = [];
    const walked = await walk(guarded(file, seen), {personId: TD, limit});
    assert.deepEqual(plain(walked.seen), expected, 'former id, limit ' + limit);
    assert.equal(walked.pages, Math.ceil(20 / limit));
    assert.ok(seen.every(text => terms(text) < 12), 'no statement of the reader is a wide compound SELECT');
  }
  assert.deepEqual(plain((await walk(guarded(file), {personId: TD, role: 'director', limit: 12})).seen), expected.filter(item => item.roles.includes('director')));
  // more than one page of 90, duplicate credits (two characters, two sources), a redirected credited Film and a stale cursor, all under the guard and equal to the unguarded read
  const big = world();
  await seed(big, [TA, TD]);
  await mergeOf(big, [TA, TD], 'm');
  films(big, 130, 'film:h/');
  const lines = [];
  for (let i = 0; i < 130; i++) {
    const film = 'film:h/' + String(i).padStart(4, '0');
    lines.push(credit(TA, TA, film, 'actor', 5, 'A'));
    if (i % 3 === 0) lines.push(credit(TA, TA, film, 'actor', 6, 'B'));
    if (i % 7 === 0) lines.push(credit(TA, TD, film, 'director', 0));
  }
  exec(big, lines.join('\n'));
  const reference = await walk(envOf(big), {personId: TD, limit: 90});
  const underGuard = await walk(guarded(big), {personId: TD, limit: 90});
  assert.equal(reference.pages, 2); assert.deepEqual(plain(underGuard), plain(reference));
  assert.equal(new Set(underGuard.seen.map(item => item.filmId)).size, 130, 'duplicate credits are one Film');
  const first = await Reader.readPersonFilmography(guarded(big), {personId: TD, limit: 90});
  assert.equal(await code(Reader.readPersonFilmography(guarded(big), {personId: LA, cursor: first.nextCursor})), 'person_cursor_stale');
  exec(big, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:h/0100','film:h/0000','" + AT + "');");
  assert.equal(await code(walk(guarded(big), {personId: TD, limit: 90})), 'person_filmography_noncanonical', 'a retired credited Film still fails closed under the guard');
  // the work is unchanged and the shape is fixed: per non-empty page one roles statement with three parameters (the person twice and ONE JSON array), whatever the page size
  for (const count of [1, 12, 90]) {
    const seen = [];
    const env = {DB: d1Standin(big, {onQuery: text => { seen.push(text); }})};
    exec(big, "DELETE FROM film_redirect WHERE from_id='film:h/0100';");
    const page = await Reader.readPersonFilmography(env, {personId: TD, limit: count});
    assert.equal(page.films.length, count);
    assert.equal(seen.filter(text => /json_each\(/.test(text) && /EXISTS \(SELECT 1 FROM film_person_credit_record/.test(text)).length, 1, 'one roles statement per page, ' + count + ' Films');
    assert.equal(seen.filter(text => /^SELECT from_id,to_film_id FROM film_redirect/.test(text)).length, 1);
  }
  const plan = sqliteSync([file], {input: "EXPLAIN QUERY PLAN SELECT p.value AS film_id,EXISTS (SELECT 1 FROM film_person_credit_record WHERE person_id='x' AND role='director' AND film_id=p.value) AS d FROM json_each('[\"a\"]') p;", encoding: 'utf8'}).stdout;
  assert.ok(/USING (COVERING )?INDEX/.test(plan) && !/SCAN film_person_credit_record/.test(plan), 'both EXISTS seeks stay index seeks: ' + plan);

  // the key projection: 12 and more than 45 keys of one Person (native, bridge, conflicting, ambiguous) read under the guard, equal to the reference computed with the old UNION ALL shape on unguarded sqlite
  for (const count of [12, 50]) {
    const kfile = world();
    await seed(kfile, [TA, TD, 'person:tmdb_actor/192']);
    await mergeOf(kfile, [TA, TD], 'm');
    const ids = Array.from({length: count}, (_, i) => 'nm' + String(1000 + i).padStart(7, '0'));
    for (let at = 0; at < ids.length; at += 12) await Store.writeRecordEvidence(writeEnv(kfile), {at: AT, personId: TA, expectedRevision: rev(kfile, TA), records: [{recordId: TA, source: 'tmdb', externalIds: ids.slice(at, at + 12).map(value => ({scheme: 'imdb_nm', value, trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}))}]});
    await Store.writeRecordEvidence(writeEnv(kfile), {at: AT, personId: 'person:tmdb_actor/192', expectedRevision: rev(kfile, 'person:tmdb_actor/192'), records: [{recordId: 'person:tmdb_actor/192', source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value: ids[1], trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}, {scheme: 'imdb_nm', value: ids[2], trusted: false, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
    exec(kfile, "UPDATE person_record_external_id SET conflicting=1,trusted=0 WHERE record_id='" + TA + "' AND value='" + ids[3] + "';");
    const underKeyGuard = await Reader.readCanonicalPerson(guarded(kfile), TA);
    const unguarded = await Reader.readCanonicalPerson(envOf(kfile), TA);
    assert.deepEqual(plain(underKeyGuard.externalIds), plain(unguarded.externalIds), 'the guard changes nothing');
    assert.ok(underKeyGuard.externalIds.length >= count, 'no key is omitted: ' + underKeyGuard.externalIds.length);
    // reference: the OLD statement shape (a UNION ALL of the keys) run on unguarded sqlite, folded with the reader's own rule
    const {holderSql, nativeIdsSql} = await import('../src/canonical-person-key.js');
    const list = underKeyGuard.externalIds;
    const reference = {};
    for (let at = 0; at < list.length; at += 45) {
      const chunk = list.slice(at, at + 45);
      const text = 'SELECT k.scheme AS scheme,k.value AS value,' + holderSql('k') + ' AS holder,EXISTS (SELECT 1 FROM person_record r WHERE r.record_id IN ' + nativeIdsSql('k') + ') AS native_held,(SELECT COUNT(DISTINCT e.person_id) FROM person_record_external_id e WHERE e.scheme=k.scheme AND e.value=k.value AND e.trusted=1 AND e.conflicting=0) AS trusted_holders FROM (' + oldKeys(chunk.length) + ') k';
      for (const row of (await envOf(kfile).DB.prepare(text).bind(...chunk.flatMap(item => [item.scheme, item.value])).all()).results) reference[row.scheme + '/' + row.value] = row.holder ? (row.holder === TA ? 'self' : 'other') : (Number(row.native_held) === 1 || Number(row.trusted_holders) > 1 ? 'ambiguous' : 'none');
    }
    assert.deepEqual(Object.fromEntries(list.map(item => [item.scheme + '/' + item.value, item.holder])), reference, 'holder semantics equal the original shape for ' + count + ' keys');
    assert.ok(Object.values(reference).includes('self') && Object.values(reference).includes('ambiguous'), 'effective and ambiguous keys are both present in the reference: ' + [...new Set(Object.values(reference))]);
  }
  // one statement per 45 keys is kept
  const kseen = [];
  const k50 = world();
  await seed(k50, [TA]);
  for (let at = 0; at < 100; at += 12) await Store.writeRecordEvidence(writeEnv(k50), {at: AT, personId: TA, expectedRevision: rev(k50, TA), records: [{recordId: TA, source: 'tmdb', externalIds: Array.from({length: Math.min(12, 100 - at)}, (_, i) => ({scheme: 'imdb_nm', value: 'nm' + String(2000 + at + i).padStart(7, '0'), trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}))}]});
  await Reader.readCanonicalPerson({DB: d1Standin(k50, {onQuery: text => { kseen.push(text); }})}, TA);
  assert.equal(kseen.filter(text => /FROM json_each\(\?\) j|json_each\('\[\[/.test(text) || /json_extract\(j\.value/.test(text)).length, 3, '101 keys are three chunks of 45: the statement count is unchanged');
}

// ---- 3. wiring: the identity route reads S7 only after the catalog reader branches on person mode ----
{
  const importers = [];
  const walkDir = dir => { for (const entry of fs.readdirSync(dir, {withFileTypes: true})) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walkDir(full); else if (/\.(js|mjs)$/.test(entry.name) && !/canonical-person-reader\.js$|canonical-person-read-model\.js$|person-name-policy\.js$|^person-enrichment-[a-z]+\.js$/.test(entry.name) && /canonical-person-read(er|-model)|person-name-policy/.test(fs.readFileSync(full, 'utf8'))) importers.push(full); } };
  walkDir('src');
  // The shared credit selection derives its canonical names through the pure name policy. The catalog reader also imports S7 for the identity route.
  const policyOnly = ['src/person-name-check.js', 'src/film-aggregate.js', 'src/prediction-model-input.js', 'src/person-search-index-writer.js', 'src/film-credits-reader.js', 'src/catalog-enrichment-episode-d1.js'];
  const importLines = file => fs.readFileSync(file, 'utf8').split('\n').filter(line => /^\s*import\s/.test(line)).join('\n');
  for (const file of policyOnly) assert.ok(!/canonical-person-reader/.test(importLines(file)), file + ' imports only the pure read model, not the reader');
  assert.match(importLines('src/canonical-catalog-reader.js'), /canonical-person-reader/, 'the catalog reader imports S7');
  assert.deepEqual(importers.filter(file => !policyOnly.includes(file) && file !== 'src/canonical-catalog-reader.js'), ['src/admin-live-reader.js', 'src/canonical-person-owner-overlay.js', 'src/canonical-person-owner-preview.js', 'src/notification-reconciler.js', 'src/person-detail-route.js', 'src/person-filmography-reader.js', 'src/person-page-route.js', 'src/person-search-reader.js'], 'only the public Person page of ADR 0271 (person-page-route.js and its person-filmography-reader.js), the AIR-982 S4 read-only Admin Person modules and the S6a owner command (read-only preview and overlay) import the Canonical Person reader besides the catalog reader; the unbundled Admin live reader (AIR-1023) takes only its request gate, and so does the Notification Center step of ADR 0291 stage 2 (AIR-1135)');
  const build = fs.readFileSync('build.mjs', 'utf8');
  assert.ok(/scopedImports\('src\/canonical-person-reader\.js','CanonicalPersonReader'/.test(build), 'the build bundles it as one scope');
  assert.ok(build.indexOf("'src/canonical-person-reader.js'") < build.indexOf("'src/canonical-catalog-reader.js'"), 'S7 is scoped before the catalog reader that calls it');
  assert.ok(!/CanonicalPersonReader\.(readCanonicalPerson|readPersonAliases|readPersonFilmography|resolvePersonByKey)/.test(fs.readFileSync('src/worker.js', 'utf8')), 'worker.js does not name the S7 functions; the identity route reaches them through CanonicalCatalogReader');
  // the Person Enrichment modules (AIR-756) are the intended writer-side consumers of the shared name policy and are themselves dormant: no other module imports them and the build does not bundle them
  const enrichmentImporters = [];
  const walkEnrichment = dir => { for (const entry of fs.readdirSync(dir, {withFileTypes: true})) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walkEnrichment(full); else if (/\.(js|mjs)$/.test(entry.name) && !/^person-enrichment-[a-z]+\.js$/.test(entry.name) && /person-enrichment-(plan|store|producer|ai|sources)/.test(fs.readFileSync(full, 'utf8'))) enrichmentImporters.push(full); } };
  walkEnrichment('src');
  // the ONE Worker integration point is the Catalog Enrichment drain, which runs the Person lane only while the `person` scope row is on (default off; see tests/person-enrichment-lane.mjs)
  // AIR-980: the O5 dictionary-demotion operator that also imported person-enrichment-store is deleted; the drain is the only importer.
  assert.deepEqual(enrichmentImporters.slice().sort(), ['src/catalog-enrichment-drain.js', 'src/person-name-check.js'].sort(), 'only the Catalog Enrichment drain and the name check it runs (ADR 0296, off by default) import the Person Enrichment modules');
  // AIR-756: they are bundled as scopes in front of the drain, which is their only caller (the lane is a no-op while the `person` scope row is off)
  for (const name of ['store', 'producer', 'writer', 'lane', 'plan', 'sources', 'ai']) assert.ok(build.includes("'src/person-enrichment-" + name + ".js'"), 'the build scopes person-enrichment-' + name);
  assert.ok(build.indexOf("'src/person-enrichment-lane.js'") < build.indexOf("'src/catalog-enrichment-drain.js'"), 'the lane is scoped before the drain that calls it');
  // the owner `same` evidence module (AIR-756 S5) is read only by the dormant membership writers; nothing else in src imports it and the build does not bundle it
  const ownerImporters = [];
  const walkOwner = dir => { for (const entry of fs.readdirSync(dir, {withFileTypes: true})) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walkOwner(full); else if (/\.(js|mjs)$/.test(entry.name) && entry.name !== 'canonical-person-owner.js' && /canonical-person-owner/.test(fs.readFileSync(full, 'utf8'))) ownerImporters.push(entry.name); } };
  walkOwner('src');
  assert.deepEqual(ownerImporters.sort(), ['canonical-person-membership.js', 'canonical-person-owner-commands.js', 'canonical-person-owner-editor.js', 'canonical-person-owner-merge.js', 'canonical-person-owner-preview.js', 'canonical-person-owner-registration.js', 'person-enrichment-lane.js'], 'only the membership writers, the registration check, the owner-command adapter, the owner editor persistence, the S6a owner command preview, the S6b-1 merge and undo previews and the Person lane (its settlement pass) import the owner evidence module');
  // AIR-756 (review P1.4): the owner path is wired. The editor, the registration check, the owner command and the membership writers it needs are bundled as scopes in front of the Person lane, whose per-run settlement pass and the existing
  // owner name-review route are their only callers; every write still sits behind the owner-review authority, the writer route marker and the receipts' own guards.
  for (const name of ['canonical-person-owner', 'canonical-person-owner-registration', 'canonical-person-membership', 'canonical-person-owner-commands', 'canonical-person-owner-editor']) assert.ok(build.includes("'src/" + name + ".js'"), 'the build scopes ' + name);
  assert.ok(build.indexOf("'src/canonical-person-owner-editor.js'") < build.indexOf("'src/person-enrichment-lane.js'"), 'the editor is scoped before the lane that settles through it');
  assert.ok(/CanonicalPersonOwnerEditor\.registerOwnerDecision/.test(fs.readFileSync('src/admin/person-name-route.js', 'utf8')) && /CanonicalPersonOwnerEditor\.applyRegisteredDecision/.test(fs.readFileSync('src/admin/person-name-route.js', 'utf8')), 'the existing authenticated owner name-review route is the consumer');
}
console.log('canonical-person-reader: ok');
