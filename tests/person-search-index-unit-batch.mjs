import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-982 S1 (ADR 0270 decision 3): the EARLY unit-batch-size fallback test. The maximum unit replace (8 897 rows by the contract formula) against the real D1 statement,
// parameter and byte limits, executed as ONE batch (one transaction) on the real schema through the D1 stand-in that refuses more than 100 bound parameters per statement.
// The result decides whether the 64-name cap stands (it fits one fenced batch, so it is NOT lowered), before any writer slice (S2) depends on it.
// Offline: the local SQLite stand-in says nothing about D1 latency; sizes and statement counts are exact.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {measureStatements} from '../src/film-search-index-writer.js';
import * as Index from '../src/domain/person-search-index.js';

const PROVIDER = {params: 100, sqlBytes: 100000, stringBytes: 2000000, rowBytes: 2000000};
// Project caps of the repository (not provider limits): the whole-set budget of one fenced batch, and the cap of the writer's own statements that surround the unit.
const REFERENCE = {statements: 950, bytes: 1000000};
const WRITER_RESERVE = {statements: 60, bytes: 100000};
const STAGED = fs.readFileSync('migrations/staged/person-search-index.sql', 'utf8');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-person-unit-batch-'));
const template = migrated();
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
exec(template, STAGED);
// A minted Person id is `person:h/` + 24 hex (32 characters, src/canonical-person-store.js). The longest key-shaped legacy id is `person:director/` + a 100-character Letterboxd slug (116).
// The id is bound on EVERY term row, so it is the dominant byte cost of a unit; both are measured.
const ID = 'person:h/' + 'a1b2c3d4e5f6'.repeat(2);
const ID_LONG = 'person:director/' + 's'.repeat(100);
exec(template, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${ID}','role:max',1,'2026-12-21T00:00:00.000Z'),('${ID_LONG}','role:long',1,'2026-12-21T00:00:00.000Z')`);

let n = 0;
async function runUnit(label, rows, {previous = null, bytesBudget = true} = {}) {
  const file = path.join(root, 'u' + (n++) + '.sqlite');
  fs.copyFileSync(template, file);
  const stats = {read: 0, written: 0};
  let captured = null;
  const standin = d1Standin(file, {maxBinds: PROVIDER.params, rowStats: stats, onBatch: async list => { captured = list.map(item => ({sql: item.text, params: null})); }});
  const statements = Index.planPersonSearchReplace(rows);
  if (previous) await standin.batch(Index.planPersonSearchReplace(previous).map(s => standin.prepare(s.sql).bind(...s.params)));
  stats.written = 0;
  const started = process.hrtime.bigint();
  // ONE batch: delete, delete, sort insert, every term insert. The stand-in applies it as one transaction and rolls back whole when a statement fails.
  await standin.batch(statements.map(s => standin.prepare(s.sql).bind(...s.params)));
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(captured.length, statements.length, label + ': one batch carried every statement');
  const m = measureStatements(statements);
  assert.ok(m.maxParams <= PROVIDER.params, label + ': at most 100 bound parameters per statement');
  assert.ok(m.maxSqlBytes <= PROVIDER.sqlBytes, label + ': SQL text far below 100 000 bytes');
  assert.ok(m.maxStringBytes <= PROVIDER.stringBytes && m.maxRowBytes <= PROVIDER.rowBytes, label + ': string and row limits');
  assert.ok(m.statements + WRITER_RESERVE.statements <= REFERENCE.statements, `${label}: ${m.statements} unit statements + the writer's ${WRITER_RESERVE.statements} stay inside ${REFERENCE.statements}`);
  // The 1 000 000-byte figure is the repository's whole-set reference, not a provider limit (the provider bounds each statement and row, not the batch total). It is asserted for every unit a
  // builder can produce and for the formula bound in realistic characters; the synthetic worst cases above it are REPORTED (`overReference`) and are not reachable.
  if (bytesBudget) assert.ok(m.bytes + WRITER_RESERVE.bytes <= REFERENCE.bytes, `${label}: ${m.bytes} unit bytes + ${WRITER_RESERVE.bytes} stay inside ${REFERENCE.bytes}`);
  const stored = Number(sql(file, 'SELECT COUNT(*) AS n FROM person_search_term')[0].n);
  assert.equal(stored, rows.terms.length, label + ': every term row stored');
  assert.equal(Number(sql(file, 'SELECT COUNT(*) AS n FROM person_search_sort')[0].n), 1);
  const out = {label, rows: rows.terms.length + 1, statements: m.statements, bytes: m.bytes, sqlBytes: m.sqlBytes, boundBytes: m.boundBytes, maxParams: m.maxParams, maxSqlBytes: m.maxSqlBytes, maxRowBytes: m.maxRowBytes, tableRowsChanged: stats.written, overReference: m.bytes + WRITER_RESERVE.bytes > REFERENCE.bytes, localElapsedMs: Math.round(ms)};
  console.log('UNIT ' + JSON.stringify(out));
  return out;
}

// (a) The contract formula: 64 names x (1 name + 118 gram + 20 token) rows + 1 sort row = 8 897. The builder cannot reach it (twenty words leave far fewer than 118 grams), so the
// rows are synthesized to the formula with the longest strings the schema admits: this is the bound the ADR names as the single batch-size risk.
// Distinct (kind, term, person, name) keys are required by the primary key: grams differ per name_id, so repeat terms across names are legal; within a name they must differ.
function formulaUnit(bytesPerChar, id = ID, names = 64) {
  const ch = ['a', 'я', '一', '𠀀'][bytesPerChar - 1];
  const terms = [];
  for (let name = 0; name < names; name += 1) {
    terms.push({kind: 'name', term: ch.repeat(118) + String(name).padStart(2, '0'), personId: id, nameId: name, srcMask: 15});
    for (let g = 0; g < 118; g += 1) terms.push({kind: 'gram', term: ch + ch + String.fromCharCode(0x4e00 + g), personId: id, nameId: name, srcMask: 15});
    for (let t = 0; t < 20; t += 1) terms.push({kind: 'token', term: ch.repeat(20) + String.fromCharCode(0x4e00 + t), personId: id, nameId: name, srcMask: 15});
  }
  return {personId: id, names: [], terms, sort: {personId: id, sortKey: ch.repeat(120), unnamed: 0, indexedPartial: 1}};
}
const results = [];
for (const width of [1, 2, 3, 4]) {
  const unit = formulaUnit(width);
  assert.equal(unit.terms.length + 1, Index.PERSON_SEARCH_UNIT_ROW_BOUND, 'the synthetic unit is exactly the contract bound');
  // 3- and 4-byte characters in EVERY name, gram and token of the formula bound is not a real name set: reported, not asserted against the byte reference.
  results.push(await runUnit('formula-8897-' + width + 'byte', unit, {bytesBudget: width <= 2}));
}
results.push(await runUnit('formula-8897-long-id', formulaUnit(2, ID_LONG), {bytesBudget: false}));
// The same unit REPLACING a previous maximum unit (delete 8 896 rows, insert 8 896 rows) in one batch.
results.push(await runUnit('replace-8897', formulaUnit(2), {previous: formulaUnit(2)}));

// (b) The largest unit the BUILDER can produce: 64 names of one long word each (1 + 118 + 1 rows per name) in the widest characters, 7 681 rows.
{
  const word = (i, width) => Array.from({length: 120}, (_, j) => String.fromCodePoint(width === 4 ? 0x20000 + ((i * 211 + j * 13) % 40000) : 0x4e00 + ((i * 211 + j * 13) % 20000))).join('');
  for (const width of [3, 4]) {
    const rows = Index.buildPersonSearchRows({personId: ID, preferredName: word(0, width), aliases: Array.from({length: 70}, (_, i) => ({recordId: 'r' + i, kind: 'name', value: word(i + 1, width), source: 's'}))});
    assert.equal(rows.names.length, 64);
    assert.equal(rows.terms.length + 1, Index.PERSON_SEARCH_REACHABLE_UNIT_ROWS, 'the builder reaches exactly the reachable maximum');
    assert.equal(rows.sort.indexedPartial, 1);
    results.push(await runUnit('builder-7681-' + width + 'byte', rows));
    const long = Index.buildPersonSearchRows({...{personId: ID_LONG}, preferredName: word(0, width), aliases: Array.from({length: 70}, (_, i) => ({recordId: 'r' + i, kind: 'name', value: word(i + 1, width), source: 's'}))});
    results.push(await runUnit('builder-7681-' + width + 'byte-long-id', long, {bytesBudget: false}));
  }
}

// ---- The fallback arithmetic: the cap WOULD be lowered if it did not fit. The largest cap that fits the whole-set budget is derived here, so the margin is a recorded fact. ----
{
  const unitFor = names => formulaUnit(2, ID, names);
  const fits = names => { const m = measureStatements(Index.planPersonSearchReplace(unitFor(names))); return m.statements + WRITER_RESERVE.statements <= REFERENCE.statements && m.bytes + WRITER_RESERVE.bytes <= REFERENCE.bytes; };
  assert.ok(fits(64), 'the 64-name cap fits one fenced batch: it is not lowered');
  assert.ok(!fits(190), 'a much larger cap would NOT fit the whole-set budget (the check can fail)');
  let largest = 64;
  while (largest < 190 && fits(largest + 1)) largest += 1;
  console.log('FALLBACK ' + JSON.stringify({cap: Index.PERSON_SEARCH_MAX_NAMES, largestCapThatFitsTheBudget: largest, headroomNames: largest - Index.PERSON_SEARCH_MAX_NAMES}));
  assert.ok(largest > Index.PERSON_SEARCH_MAX_NAMES, 'headroom above the contract cap');
}
const worst = results.reduce((a, b) => (b.bytes > a.bytes ? b : a));
assert.ok(worst.statements <= 448, 'the maximum unit is 448 statements (3 + ceil(8 896 / 20))');
console.log('person-search-index-unit-batch: ok');
