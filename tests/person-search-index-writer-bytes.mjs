// AIR-982 S2 (ADR 0270 decision 3, the S1 byte-budget risk): the COMPOSED fenced batch of a writer that maintains Person units: the input fence plus the unit replace of every rewritten Person.
// Provider limits (https://developers.cloudflare.com/d1/platform/limits/) are asserted per statement and per row: 100 bound parameters, 100 000 SQL bytes, 2 000 000 bytes per string or row. The 1 000 000-byte
// figure is the repository's whole-set PROJECT reference (ADR 0243 precedent), not a provider limit: it is REPORTED, with the id length that decides it, and no writer refuses an edit because of it. Offline: pure planning.
import assert from 'node:assert/strict';
import {measureStatements} from '../src/film-search-index-writer.js';
import {PersonSearchWorld, planPersonSearchUnit, planPersonSearchInputFence} from '../src/person-search-index-writer.js';
import {PERSON_SEARCH_MAX_NAMES, PERSON_SEARCH_REACHABLE_UNIT_ROWS} from '../src/domain/person-search-index.js';

const PROVIDER = {params: 100, sqlBytes: 100000, stringBytes: 2000000, rowBytes: 2000000};
const REFERENCE = {statements: 950, bytes: 1000000};
const assertSql = text => 'SELECT 1 WHERE ' + text;
const ID = 'person:h/' + 'a1b2c3d4e5f6'.repeat(2);
const ID_LONG = 'person:director/' + 's'.repeat(100);
const AT = '2026-12-21T00:00:00.000Z';
const word = (i, width) => Array.from({length: 120}, (_, j) => String.fromCodePoint(width === 4 ? 0x20000 + ((i * 211 + j * 13) % 40000) : width === 3 ? 0x4e00 + ((i * 211 + j * 13) % 20000) : 0x61 + ((i + j) % 26))).join('');
// A Person of `records` member records carrying `names` distinct name aliases (the builder keeps 64), in the widest characters.
const imageOf = (personId, {names = 70, records = 19, width = 3, idPrefix = ''} = {}) => {
  const recordIds = Array.from({length: records}, (_, i) => (i === 0 ? personId : 'person:tmdb_actor/' + (1000 + i)));
  const world = new PersonSearchWorld({
    members: recordIds.map(record_id => ({record_id, holder: personId})),
    dimensions: [{record_id: personId, status: 'reviewed', source: 'owner', authority: 'owner', value: word(0, width), provenance_json: '{"authority":"owner"}', observed_at: AT}],
    sources: [],
    aliases: Array.from({length: names}, (_, i) => ({record_id: recordIds[i % records], kind: 'name', value: word(i + 1, width), source: 'tmdb', type: 'credit', observed_at: AT})),
  });
  return world.imageOf(personId);
};
const asObjects = statements => statements.map(([sql, params]) => ({sql, params}));
const rows = [];
const measure = (label, images) => {
  const statements = images.flatMap(image => planPersonSearchUnit(image, assertSql).statements);
  const m = measureStatements(asObjects(statements));
  assert.ok(m.maxParams <= PROVIDER.params, label + ': at most 100 bound parameters per statement (' + m.maxParams + ')');
  assert.ok(m.maxSqlBytes <= PROVIDER.sqlBytes, label + ': every statement far below 100 000 SQL bytes (' + m.maxSqlBytes + ')');
  assert.ok(m.maxStringBytes <= PROVIDER.stringBytes && m.maxRowBytes <= PROVIDER.rowBytes, label + ': string and row limits');
  const out = {label, units: images.length, statements: m.statements, bytes: m.bytes, maxParams: m.maxParams, maxSqlBytes: m.maxSqlBytes, maxStringBytes: m.maxStringBytes, overProjectReference: m.bytes > REFERENCE.bytes || m.statements > REFERENCE.statements};
  rows.push(out);
  console.log('COMPOSED ' + JSON.stringify(out));
  return out;
};

// One writer touching one Person (enrichment, state, a record admission, a credit): the unit at the reachable maximum, with the input fence, for a minted and a legacy id.
for (const [name, id] of [['minted-32', ID], ['legacy-116', ID_LONG]]) {
  for (const width of [3, 4]) {
    const image = imageOf(id, {width});
    const unit = planPersonSearchUnit(image, assertSql);
    assert.equal(unit.rows.terms.length + 1, PERSON_SEARCH_REACHABLE_UNIT_ROWS, name + ': a unit at the reachable maximum for wide characters');
    assert.equal(unit.rows.names.length, PERSON_SEARCH_MAX_NAMES);
    measure(`one-person-${name}-${width}byte`, [image]);
  }
}
// A split rewrites the Person that stays and up to SPLIT_GROUP_CAP (6) new Persons; the worst case is every one of the seven at the maximum.
measure('split-7-units-minted-32-3byte', Array.from({length: 7}, (_, i) => imageOf('person:h/' + String(i).repeat(24), {width: 3, records: 3, names: 70})));
measure('split-7-units-legacy-116-3byte', Array.from({length: 7}, (_, i) => imageOf('person:director/' + String(i).repeat(100), {width: 3, records: 3, names: 70})));
// A merge of MERGE_PERSON_CAP (19) Persons: ONE survivor unit and 18 removals (a retired Person holds no unit).
{
  const survivor = imageOf(ID_LONG, {width: 3, records: 19});
  const retired = Array.from({length: 18}, (_, i) => new PersonSearchWorld({}).imageOf('person:tmdb_actor/' + (9000 + i)));
  measure('merge-19-legacy-116-3byte', [survivor, ...retired]);
}
// The input fence alone is small: it carries the membership and the stored name rows once (not per term).
{
  const fence = planPersonSearchInputFence(imageOf(ID_LONG, {width: 3, records: 19}), assertSql);
  const m = measureStatements(asObjects(fence));
  assert.equal(fence.length, 4);
  assert.ok(m.bytes < 100000, 'the fence of the largest image stays under 100 000 bytes: ' + m.bytes);
  console.log('FENCE ' + JSON.stringify({statements: m.statements, bytes: m.bytes, maxStringBytes: m.maxStringBytes}));
}
// What is claimed: provider limits hold for EVERY composed batch above; the project reference is exceeded only by the legacy 116-character id at the reachable maximum, and by multi-unit batches.
const over = rows.filter(row => row.overProjectReference).map(row => row.label);
console.log('OVER-PROJECT-REFERENCE ' + JSON.stringify(over));
assert.ok(rows.find(row => row.label === 'one-person-minted-32-3byte').overProjectReference === false, 'a minted-id Person at the reachable maximum fits the project reference with the fence');
console.log('person-search-index-writer-bytes: ok');
