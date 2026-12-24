// AIR-1034: golden guard over the WHOLE derivation of a stored Person search unit: stored rows -> the writer's reads -> personSearchInputsOf -> buildPersonSearchRows.
// The unit also depends on functions outside the builder (originalName, preferredName, the name policy, declaredLanguage, the Film fold). A change of any of them that
// makes a stored unit differ leaves the open index stale, and only a parity pass would see it (AIR-1013 did exactly that without a version bump). Offline scratch sqlite.
//
// When this test fails: docs/runbooks/person-search-index-backfill.md, "After a change of the unit rules". Never replace the digests of a delivered version:
// raise PERSON_SEARCH_BUILDER_VERSION and ADD the new entry.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {world, exec, q, writeEnv, AT} from './support/person-search-fixture.mjs';
import {buildPersonSearchRows, PERSON_SEARCH_BUILDER_VERSION} from '../src/domain/person-search-index.js';
import {personSearchInputsOf, readPersonSearchWorld} from '../src/person-search-index-writer.js';

const DAY1 = '2026-01-01T00:00:00.000Z', DAY2 = '2026-02-01T00:00:00.000Z';
const proof = {key: 'k', responseDigest: 'd'};
const russian = (value, extra = {}) => ({language: 'ru', languageBasis: 'explicit', languageValue: value, ...extra});
const external = (source, kind, value, extra = {}) => ({source, value, provenance: russian(value, {kind, proof, ...extra})});
const ai = (value, extra = {}) => ({source: 'ai', value, provenance: {validated: true, kind: 'ru_translation', model: 'm', promptVersion: 'p', inputDigest: 'i', acceptedValue: value, ...extra}});
const owner = (value, at) => ({status: 'reviewed', authority: 'owner', source: 'owner', value, at});
const alias = (value, type = 'credit', kind = 'name', source = 'tmdb') => ({value, type, kind, source});

// Each case is one Person: its member records (the first id is also the Person). Where two names compete, their alphabetical order is the opposite of the expected rank.
const CASES = {
  'original: type order': [{id: 'person:actor/a1', aliases: [alias('Alpha Other', 'other'), alias('Bravo Legacy', 'legacy'), alias('Charlie Credit', 'credit'), alias('Delta Original', 'original')]}],
  'original: credit before legacy and other': [{id: 'person:actor/a2', aliases: [alias('Alpha Other', 'other'), alias('Bravo Legacy', 'legacy'), alias('Charlie Credit', 'credit')]}],
  'original: legacy before other': [{id: 'person:actor/a3', aliases: [alias('Alpha Other', 'other'), alias('Bravo Legacy', 'legacy')]}],
  'original: Russian TMDB spelling first': [{id: 'person:actor/a4', aliases: [alias('Ivan Petrov', 'original')]}, {id: 'person:tmdb_actor/4', aliases: [alias('Иван Петров', 'credit')]}],
  'original: Cyrillic of a non-TMDB record has no priority': [{id: 'person:actor/a5', aliases: [alias('Ivan Sidorov', 'original'), alias('Иван Сидоров', 'credit')]}],
  'original: record id, then value': [{id: 'person:actor/b6', aliases: [alias('Alpha')]}, {id: 'person:actor/a6', aliases: [alias('Zulu'), alias('Yankee')]}],
  'owner over wikidata': [{id: 'person:actor/c1', dimension: owner('Яков Владелец', DAY1), sources: [external('wikidata', 'ru_label', 'Анна Викиданные')]}],
  'owner: newest observation': [{id: 'person:actor/c2', dimension: owner('Анна Старая', DAY1)}, {id: 'person:director/c2', dimension: owner('Яна Новая', DAY2)}],
  'wikidata over tmdb translation': [{id: 'person:actor/c3', sources: [external('tmdb', 'ru_translation', 'Анна Перевод'), external('wikidata', 'ru_label', 'Яна Метка')]}],
  'tmdb translation over tmdb aka': [{id: 'person:actor/c4', sources: [external('tmdb', 'aka', 'Анна Псевдоним')]}, {id: 'person:director/c4', sources: [external('tmdb', 'ru_translation', 'Яна Перевод')]}],
  'tmdb aka over ai': [{id: 'person:actor/c5', sources: [ai('Анна Машинная'), external('tmdb', 'aka', 'Яна Псевдоним')]}],
  'ai over dictionary bridge': [{id: 'person:actor/c6', dimension: {status: 'reviewed', authority: 'dictionary', source: 'dictionary', value: 'Анна Словарь'}, sources: [ai('Яна Машинная')]}],
  'provisional dictionary bridge': [{id: 'person:actor/c7', dimension: {status: 'provisional', source: 'dictionary', value: 'Яна Черновик'}, aliases: [alias('Anna Draft')]}],
  'unaccepted facts stay searchable': [{id: 'person:actor/d1', aliases: [alias('Ann Latin')], dimension: {status: 'reviewed', source: 'other', value: 'Анна Ничья'}, sources: [
    {source: 'wikidata', value: 'Анна Без Доказательства', provenance: russian('Анна Без Доказательства', {kind: 'ru_label'})},
    {source: 'tmdb', value: 'Анна Другое Значение', provenance: russian('иное', {kind: 'ru_translation', proof})},
    ai('Анна Непроверенная', {validated: false})]}],
  'declared language: basis must be explicit': [{id: 'person:actor/d2', aliases: [alias('Ann Basis')], sources: [external('tmdb', 'aka', 'Анна Догадка', {languageBasis: 'guess'})]}],
  'declared language: must be Russian': [{id: 'person:actor/d3', aliases: [alias('Ann Ukr')], sources: [external('tmdb', 'aka', 'Ганна', {language: 'uk'})]}],
  'external value without Cyrillic': [{id: 'person:actor/d4', aliases: [alias('Ann Base')], sources: [external('wikidata', 'ru_label', 'Ann Latin Label')]}],
  'external proof needs a response digest and a key': [{id: 'person:actor/d5', aliases: [alias('Ann Proof')], sources: [external('tmdb', 'aka', 'Анна Без Дайджеста', {proof: {key: 'k'}}), external('wikidata', 'ru_label', 'Анна Без Ключа', {proof: {responseDigest: 'd'}})]}],
  'ai scope inside the Person': [{id: 'person:actor/e1', aliases: [alias('Ann Scope')], sources: [ai('Анна Внутри', {scope: ['person:actor/e1']})]}],
  'ai scope outside the Person': [{id: 'person:actor/e2', aliases: [alias('Ann Span')], sources: [ai('Анна Снаружи', {scope: ['person:actor/e2', 'person:actor/zz']})]}],
  'fold': [{id: 'person:actor/f1', dimension: owner('Фёдор Йовович-Мл.', DAY1), aliases: [alias('  Amélie  O’Brien, Jr. '), alias('ＦＵＬＬ Ｗｉｄｔｈ'), alias('ÅSA ЁЖ 2'), alias('봉준호')]}],
  'only name aliases are names': [{id: 'person:actor/f2', aliases: [alias('Ann Name'), alias('Ann Original Name', 'original', 'original_name'), alias('Ann Other Kind', 'credit', 'alias')]}],
  'unnamed': [{id: 'person:actor/f3', aliases: []}],
  'long name and many words': [{id: 'person:actor/g1', aliases: [alias('Я' + 'о'.repeat(150)), alias(Array.from({length: 30}, (_, i) => 'w' + i).join(' '), 'legacy')]}],
  'more names than the cap': [{id: 'person:actor/g2', aliases: Array.from({length: 70}, (_, i) => alias('Name ' + String(i).padStart(2, '0')))}],
  'owner name without Cyrillic is displayed': [{id: 'person:actor/h1', dimension: owner('John Owner', DAY1), sources: [external('wikidata', 'ru_label', 'Анна Метка')]}],
  'same rank and time: record id': [{id: 'person:director/h2', sources: [external('tmdb', 'ru_translation', 'Анна Поздняя')]}, {id: 'person:actor/h2', sources: [external('tmdb', 'ru_translation', 'Яна Ранняя')]}],
  'same rank, time and record: value': [{id: 'person:actor/h3', dimension: {status: 'provisional', source: 'tmdb', value: 'Яна Строка', provenance: russian('Яна Строка', {kind: 'ru_translation', proof})}, sources: [external('tmdb', 'ru_translation', 'Анна Строка')]}],
  'ai proof needs a model': [{id: 'person:actor/h4', aliases: [alias('Ann Model')], sources: [ai('Анна Без Модели', {model: ''})]}],
  'ai proof needs a prompt version': [{id: 'person:actor/h5', aliases: [alias('Ann Prompt')], sources: [ai('Анна Без Промпта', {promptVersion: ''})]}],
  'ai proof needs an input digest': [{id: 'person:actor/h6', aliases: [alias('Ann Digest')], sources: [ai('Анна Без Входа', {inputDigest: ''})]}],
  'ai proof is bound to the accepted value': [{id: 'person:actor/h7', aliases: [alias('Ann Accepted')], sources: [ai('Анна Подменённая', {acceptedValue: 'Анна Принятая'})]}],
  'bridge by dictionary authority alone': [{id: 'person:actor/h8', aliases: [alias('Ann Authority')], dimension: {status: 'reviewed', authority: 'dictionary', source: 'other', value: 'Анна Авторитет'}}],
  'bridge by dictionary source alone': [{id: 'person:actor/h9', aliases: [alias('Ann Source')], dimension: {status: 'reviewed', source: 'dictionary', value: 'Анна Источник'}}],
  'dimension status outside reviewed and provisional': [{id: 'person:actor/i1', aliases: [alias('Ann Status')], dimension: {status: 'rejected', source: 'dictionary', value: 'Анна Отклонённая'}}],
  'a rejected row is no name whatever its proof': [{id: 'person:actor/i3', aliases: [alias('Ann Rejected')], dimension: {status: 'rejected', source: 'tmdb', value: 'Анна Отвергнутая', provenance: russian('Анна Отвергнутая', {kind: 'ru_translation', proof})}}],
  'unverified facts rank after accepted ai': [{id: 'person:actor/i2', sources: [external('wikidata', 'ru_label', 'Мария Главная'), ai('Яна Машинная')]},
    {id: 'person:director/i2', sources: [ai('Анна Непроверенная', {validated: false})]}],
};

const file = world();
const statements = [];
for (const records of Object.values(CASES)) {
  const holder = records[0].id;
  for (const r of records) {
    statements.push(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(r.id)},${q(r.id.slice(7))},1,${q(AT)});`,
      `INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(r.id)},${q(holder)},'tmdb',${q(AT)},${q(AT)});`);
    for (const a of r.aliases || []) statements.push(`INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES (${q(r.id)},${q(holder)},${q(a.kind)},${q(a.value)},${q(a.source)},${q(a.type)},${q(AT)});`);
    const d = r.dimension;
    if (d) statements.push(`INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,provenance_json,updated_at) VALUES (${q(r.id)},'localization',${q(d.status)},${q(d.source)},${q(d.value)},${q(d.authority)},${d.provenance ? q(JSON.stringify(d.provenance)) : 'NULL'},${q(d.at || AT)});`);
    for (const s of r.sources || []) statements.push(`INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(r.id)},${q(s.source)},${q(s.value)},'v1',${q(JSON.stringify(s.provenance))},'r',${q(AT)},${q(AT)});`);
  }
}
exec(file, statements.join('\n'));

const ids = Object.values(CASES).map(records => records[0].id);
const stored = await readPersonSearchWorld(writeEnv(file).DB, ids);
const actual = Object.fromEntries(Object.entries(CASES).map(([name, records]) => {
  const {terms, sort} = buildPersonSearchRows(personSearchInputsOf(stored.imageOf(records[0].id)));
  return [name, createHash('sha256').update(JSON.stringify({terms, sort})).digest('hex').slice(0, 16)];
}));

// One entry per delivered builder version.
const GOLDEN = {
  1: {
    'original: type order': '04eee458611343bc',
    'original: credit before legacy and other': 'a8f5ddcb2e266e73',
    'original: legacy before other': '427c06a107ea3af7',
    'original: Russian TMDB spelling first': 'dc39d5758bdf056a',
    'original: Cyrillic of a non-TMDB record has no priority': 'ba45312b12d39972',
    'original: record id, then value': 'a47fdb5b92e387e4',
    'owner over wikidata': '35b9bdfc366a3126',
    'owner: newest observation': 'aad5729f3c2cc5ff',
    'wikidata over tmdb translation': '9e9ea2011ce7339b',
    'tmdb translation over tmdb aka': 'e5deac6bbdd09d55',
    'tmdb aka over ai': 'f080eb06aed9eb8c',
    'ai over dictionary bridge': '83a584cdb83893b6',
    'provisional dictionary bridge': 'd49d7568dbe370d5',
    'unaccepted facts stay searchable': '48fbf89695a85b34',
    'declared language: basis must be explicit': '925720ba5128288b',
    'declared language: must be Russian': '03ce4526a6b510ed',
    'external value without Cyrillic': '864c6ae92a3e096a',
    'external proof needs a response digest and a key': 'ec74644234ecf1de',
    'ai scope inside the Person': '7d64b8d98cdf0655',
    'ai scope outside the Person': 'a80586efe4310f58',
    'fold': '71497a3f0281e96d',
    'only name aliases are names': '82da8af5764b96a3',
    'unnamed': '78bf829a77887bfa',
    'long name and many words': '3a8a9aa35f67ab8d',
    'more names than the cap': 'd8b9db98c03928fd',
    'owner name without Cyrillic is displayed': '2a891510b6a82f19',
    'same rank and time: record id': 'ba7d04235a58db18',
    'same rank, time and record: value': '90f92bfea575a9b6',
    'ai proof needs a model': '88c96feadb2dfc68',
    'ai proof needs a prompt version': 'dd9d179ab92dee68',
    'ai proof needs an input digest': '1a0e51e2b5096663',
    'ai proof is bound to the accepted value': '63f5052fe582b6c4',
    'bridge by dictionary authority alone': '31a190bed5b49caa',
    'bridge by dictionary source alone': 'b6eaf897a524d150',
    'dimension status outside reviewed and provisional': '12a3c620dbea79ae',
    'unverified facts rank after accepted ai': '8e0d38e09b9cd9fa',
  },
  // AIR-980: a dictionary-era row is no display name any more (the three cases where it was one differ).
  2: {
    'original: type order': '04eee458611343bc',
    'original: credit before legacy and other': 'a8f5ddcb2e266e73',
    'original: legacy before other': '427c06a107ea3af7',
    'original: Russian TMDB spelling first': 'dc39d5758bdf056a',
    'original: Cyrillic of a non-TMDB record has no priority': 'ba45312b12d39972',
    'original: record id, then value': 'a47fdb5b92e387e4',
    'owner over wikidata': '35b9bdfc366a3126',
    'owner: newest observation': 'aad5729f3c2cc5ff',
    'wikidata over tmdb translation': '9e9ea2011ce7339b',
    'tmdb translation over tmdb aka': 'e5deac6bbdd09d55',
    'tmdb aka over ai': 'f080eb06aed9eb8c',
    'ai over dictionary bridge': '83a584cdb83893b6',
    'provisional dictionary bridge': 'e3bd3e44940ef213',
    'unaccepted facts stay searchable': '48fbf89695a85b34',
    'declared language: basis must be explicit': '925720ba5128288b',
    'declared language: must be Russian': '03ce4526a6b510ed',
    'external value without Cyrillic': '864c6ae92a3e096a',
    'external proof needs a response digest and a key': 'ec74644234ecf1de',
    'ai scope inside the Person': '7d64b8d98cdf0655',
    'ai scope outside the Person': 'a80586efe4310f58',
    'fold': '71497a3f0281e96d',
    'only name aliases are names': '82da8af5764b96a3',
    'unnamed': '78bf829a77887bfa',
    'long name and many words': '3a8a9aa35f67ab8d',
    'more names than the cap': 'd8b9db98c03928fd',
    'owner name without Cyrillic is displayed': '2a891510b6a82f19',
    'same rank and time: record id': 'ba7d04235a58db18',
    'same rank, time and record: value': '90f92bfea575a9b6',
    'ai proof needs a model': '88c96feadb2dfc68',
    'ai proof needs a prompt version': 'dd9d179ab92dee68',
    'ai proof needs an input digest': '1a0e51e2b5096663',
    'ai proof is bound to the accepted value': '63f5052fe582b6c4',
    'bridge by dictionary authority alone': 'b9931c116069e310',
    'bridge by dictionary source alone': '3e06afc77e9b6d6e',
    'dimension status outside reviewed and provisional': '12a3c620dbea79ae',
    'a rejected row is no name whatever its proof': 'e902ea52bf2ebf92',
    'unverified facts rank after accepted ai': '8e0d38e09b9cd9fa',
  },
};
assert.deepEqual(actual, GOLDEN[PERSON_SEARCH_BUILDER_VERSION], 'person_search_unit_rules_changed: a stored Person search unit would differ. Raise PERSON_SEARCH_BUILDER_VERSION, add its digests here and follow '
  + 'docs/runbooks/person-search-index-backfill.md "After a change of the unit rules". Current digests: ' + JSON.stringify(actual));
console.log('person-search-index-inputs-golden: ok');
