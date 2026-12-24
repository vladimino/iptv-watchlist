// AIR-982 S1 (ADR 0270 decision 3): the pure Person search index builder. Offline, no storage.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import * as P from '../src/domain/person-search-index.js';
import {normalizeFilmSearchText} from '../src/domain/film-search.js';

const ID = 'person:x1';
const build = input => P.buildPersonSearchRows({personId: ID, ...input});
const rowsOf = r => r.terms.map(t => [t.kind, t.term, t.nameId, t.srcMask].join('|'));

// Constants are the ADR bounds.
assert.equal(P.PERSON_SEARCH_MAX_NAMES, 64);
assert.equal(P.PERSON_SEARCH_NAME_CHARS, 120);
assert.equal(P.PERSON_SEARCH_GRAM_CAP, 118);
assert.equal(P.PERSON_SEARCH_TOKEN_CAP, 20);
assert.equal(P.PERSON_SEARCH_UNIT_ROW_BOUND, 8897);
assert.equal(P.PERSON_SEARCH_REACHABLE_UNIT_ROWS, 7681);

// The fold is the Film fold (reused, not a fourth variant): same module, same results.
{
  const r = build({preferredName: 'Amélie Ё Poulain'});
  assert.equal(r.names[0].text, normalizeFilmSearchText('Amélie Ё Poulain'));
  assert.equal(r.names[0].text, 'amelie е poulain');
}
assert.equal(fs.readFileSync('src/domain/person-search-index.js', 'utf8').match(/^import .*$/gm).join('\n'), "import {normalizeFilmSearchText} from './film-search.js';", 'depends on the Film fold only');

// Name rows, grams without spaces, tokens, masks and ordinals in the fixed priority order.
{
  const r = build({preferredName: 'Ян Ли', originalName: 'Jan Lee', nameFacts: [{value: 'Ян Ли', tier: 'owner'}, {value: 'Yan Li', tier: 'external'}], aliases: [{recordId: 'person:r2', kind: 'name', value: 'JAN LEE', source: 'tmdb'}]});
  assert.deepEqual(r.names.map(n => [n.nameId, n.text, n.srcMask]), [[0, 'ян ли', 3], [1, 'jan lee', 12], [2, 'yan li', 2]]);
  assert.ok(r.terms.every(t => t.kind !== 'gram' || (t.term.length === 3 && !t.term.includes(' '))));
  assert.deepEqual(rowsOf(r).filter(x => x.startsWith('token|')), ['token|ян|0|3', 'token|ли|0|3', 'token|jan|1|12', 'token|lee|1|12', 'token|yan|2|2', 'token|li|2|2']);
  assert.deepEqual(r.sort, {personId: ID, sortKey: 'ян ли', unnamed: 0, indexedPartial: 0});
}

// Determinism: any permutation of the inputs gives byte-identical rows.
{
  const facts = [{value: 'Dd', tier: 'ai'}, {value: 'Aa', tier: 'owner'}, {value: 'Cc', tier: 'owner'}, {value: 'Bb', tier: 'historical_bridge'}, {value: 'Zz', tier: 'unverified'}];
  const aliases = [['r2', 'name', 'Q', 'b'], ['r1', 'name', 'Q', 'z'], ['r1', 'name', 'P', 'a'], ['r1', 'name', 'Q', 'a']].map(([recordId, kind, value, source]) => ({recordId, kind, value, source}));
  const base = JSON.stringify(build({preferredName: 'Pp', originalName: 'Oo', nameFacts: facts, aliases}));
  for (let i = 0; i < 20; i += 1) {
    const f = [...facts].sort(() => Math.random() - 0.5), a = [...aliases].sort(() => Math.random() - 0.5);
    assert.equal(JSON.stringify(build({preferredName: 'Pp', originalName: 'Oo', nameFacts: f, aliases: a})), base);
  }
  const r = JSON.parse(base);
  assert.deepEqual(r.names.map(n => n.text), ['pp', 'oo', 'aa', 'cc', 'dd', 'bb', 'zz', 'p', 'q']);
  assert.deepEqual(r.names.map(n => n.srcMask), [1, 4, 2, 2, 2, 2, 2, 8, 8]);
}

// Junk inputs are ignored; an id is required.
assert.throws(() => P.buildPersonSearchRows({personId: 'film:1'}), /person_search_index_person_id/);
assert.throws(() => P.buildPersonSearchRows({}), /person_search_index_person_id/);
{
  const r = build({preferredName: 7, originalName: '   ', nameFacts: [null, {value: 3}, {value: '!!'}], aliases: [undefined, {value: null}]});
  assert.deepEqual(r.names, []);
  assert.deepEqual(r.terms, []);
  assert.deepEqual(r.sort, {personId: ID, sortKey: '', unnamed: 1, indexedPartial: 0});
}
// Sort key: preferred, else original; an alias alone is searchable and is not a sort name.
assert.equal(build({originalName: 'Zed'}).sort.sortKey, 'zed');
assert.deepEqual(build({aliases: [{recordId: 'r', kind: 'name', value: 'Solo', source: 's'}]}).sort, {personId: ID, sortKey: '', unnamed: 1, indexedPartial: 0});
assert.equal(build({aliases: [{recordId: 'r', kind: 'name', value: 'Solo', source: 's'}]}).terms.length > 0, true);

// Names over 120 normalized code points are cut for term generation; one long word is the per-name maximum: 1 + 118 + 1 rows.
{
  const word = 'я'.repeat(300);
  const r = build({preferredName: word});
  assert.equal(r.names[0].text.length, 300, 'the name keeps its full normalized text');
  assert.equal(r.terms.filter(t => t.kind === 'name')[0].term.length, 120);
  assert.equal(r.terms.length, 1 + 1 + 1, 'a run of one letter has one distinct trigram');
  const varied = Array.from({length: 200}, (_, i) => String.fromCodePoint(0x4e00 + (i * 7) % 200)).join('');
  const v = build({preferredName: varied});
  assert.equal(v.terms.filter(t => t.kind === 'gram').length, P.PERSON_SEARCH_GRAM_CAP);
  assert.equal(v.terms.length, 1 + 118 + 1);
  assert.equal(v.sort.sortKey.length, 120, 'the sort key is bounded as well');
  const spaced = build({preferredName: 'аб '.repeat(60) + 'вгд'});
  assert.ok(!spaced.terms.find(t => t.kind === 'name').term.endsWith(' '));
}
// Astral code points count as one character each.
{
  const r = build({preferredName: '𠀀𠀁𠀂𠀃'});
  assert.deepEqual(r.terms.filter(t => t.kind === 'gram').map(t => t.term), ['𠀀𠀁𠀂', '𠀁𠀂𠀃']);
}
// Token cap: the first 20 distinct words.
{
  const words = Array.from({length: 25}, (_, i) => String.fromCharCode(97 + i)).join(' ');
  const t = build({preferredName: words}).terms.filter(x => x.kind === 'token');
  assert.deepEqual(t.map(x => x.term), words.split(' ').slice(0, 20));
  assert.deepEqual(build({preferredName: 'ab ab ab cd'}).terms.filter(x => x.kind === 'token').map(x => x.term), ['ab', 'cd']);
}

// The 64-name cap: names beyond it are not indexed and the Person is partial; a repeat of an indexed name only widens the mask.
{
  const aliases = Array.from({length: 100}, (_, i) => ({recordId: 'r' + String(i).padStart(3, '0'), kind: 'name', value: 'Имя номер ' + i, source: 's'}));
  const r = build({preferredName: 'Главное', aliases: [...aliases, {recordId: 'r999', kind: 'name', value: 'ГЛАВНОЕ', source: 's'}]});
  assert.equal(r.names.length, 64);
  assert.equal(r.names[63].nameId, 63);
  assert.equal(r.sort.indexedPartial, 1);
  assert.equal(r.names[0].srcMask, 1 | 8, 'a late repeat of the preferred name still widens its mask');
  assert.deepEqual(r.names.slice(1).map(n => n.text), aliases.slice(0, 63).map(a => normalizeFilmSearchText(a.value)), 'the first aliases in (record, kind, value, source) order are kept');
  const exact = build({preferredName: 'Главное', aliases: aliases.slice(0, 63)});
  assert.equal(exact.names.length, 64);
  assert.equal(exact.sort.indexedPartial, 0, 'exactly 64 names is complete');
  assert.ok(r.terms.every(t => t.nameId <= 63));
}

// The unit never exceeds the contract bound or the reachable maximum, whatever the shape of the names.
{
  const shapes = [
    i => String.fromCodePoint(0x4e00 + i * 3, 0x4e00 + i * 3 + 1, 0x4e00 + i * 3 + 2).repeat(40),
    i => Array.from({length: 120}, (_, j) => String.fromCodePoint(0x4e00 + ((i * 131 + j * 17) % 3000))).join(''),
    i => Array.from({length: 40}, (_, j) => 'ab' + String.fromCodePoint(0x4e00 + i + j)).join(' '),
    i => Array.from({length: 30}, (_, j) => String.fromCodePoint(0x4e00 + i * 30 + j)).join(' '),
  ];
  for (const shape of shapes) {
    const r = build({preferredName: shape(0), aliases: Array.from({length: 80}, (_, i) => ({recordId: 'r' + i, kind: 'name', value: shape(i + 1), source: 's'}))});
    assert.ok(r.terms.length + 1 <= P.PERSON_SEARCH_REACHABLE_UNIT_ROWS, `${r.terms.length + 1} rows <= ${P.PERSON_SEARCH_REACHABLE_UNIT_ROWS}`);
    for (const n of r.names) assert.ok(r.terms.filter(t => t.nameId === n.nameId).length <= 120);
  }
}

// The unit plan: delete, delete, sort insert, 20-row term inserts; limits are typed refusals, nothing is truncated.
{
  const r = build({preferredName: 'Ян Ли', aliases: [{recordId: 'r', kind: 'name', value: 'Jan Lee', source: 's'}]});
  const plan = P.planPersonSearchReplace(r);
  assert.deepEqual(plan.slice(0, 3).map(s => s.sql), ['DELETE FROM person_search_term WHERE person_id = ?', 'DELETE FROM person_search_sort WHERE person_id = ?', 'INSERT INTO person_search_sort (person_id, sort_key, unnamed, indexed_partial) VALUES (?, ?, ?, ?)']);
  assert.deepEqual(plan[2].params, [ID, 'ян ли', 0, 0]);
  assert.ok(plan.every(s => s.params.length <= 100 && s.sql.split('?').length - 1 === s.params.length));
  assert.equal(plan.slice(3).reduce((n, s) => n + s.params.length / 5, 0), r.terms.length);
  assert.deepEqual(plan.slice(3).flatMap(s => s.params).filter((_, i) => i % 5 === 2).filter(x => x !== ID), []);
  const empty = P.planPersonSearchReplace(build({}));
  assert.equal(empty.length, 3, 'an unnamed Person is a sort row alone');
  assert.deepEqual(empty[2].params, [ID, '', 1, 0]);
  assert.throws(() => P.planPersonSearchReplace({personId: 'person:' + 'x'.repeat(2000001), terms: [], sort: {sortKey: '', unnamed: 1, indexedPartial: 0}}), /person_search_index_row_too_large/);
}
// The stored rows are a contract: a parity pass pins PERSON_SEARCH_BUILDER_VERSION, so any change of this output needs a new version and its digest here.
{
  const golden = build({preferredName: 'Фёдор Бондарчук-Мл.', originalName: 'Fedor Bondarchuk Jr.', nameFacts: [{value: 'Фёдор Сергеевич Бондарчук', tier: 'owner'}, {value: 'Fiodor Bondartchouk', tier: 'ai'}],
    aliases: [{recordId: 'r2', kind: 'alias', value: '봉준호', source: 'tmdb'}, {recordId: 'r1', kind: 'alias', value: 'Ян ' + 'о'.repeat(130), source: 'letterboxd'}]});
  const DIGESTS = {1: 'ca20f64c68380e9849984d83c856bf59b8fd6f62fdf77fa59ff9a3874672b34f', 2: 'ca20f64c68380e9849984d83c856bf59b8fd6f62fdf77fa59ff9a3874672b34f'};
  assert.equal(createHash('sha256').update(JSON.stringify(golden)).digest('hex'), DIGESTS[P.PERSON_SEARCH_BUILDER_VERSION]);
}
console.log('person-search-index-builder: ok');
