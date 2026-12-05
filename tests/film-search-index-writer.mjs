// AIR-808 (ADR 0243 S3, first inert slice): the maintenance seam src/film-search-index-writer.js on the REAL migrations (scratch sqlite through the D1 stand-in, foreign keys on,
// a batch is one transaction). Absent/dark semantics, unit replace with exact readback, rollback with a real fence, removal before the Film delete, lossless merge names,
// rebuild from authority, and the provider limits on real-size fixtures. Nothing here reaches production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {fenced} from '../src/canonical-mutations.js';
import {PROJECTION_RESOLVER} from '../src/film-localization-projection.js';
import {AUTOMATIC_SOURCE_ORDER} from '../src/localization-sources.js';
import * as Policy from '../src/film-title-policy.js';
import * as Seam from '../src/film-search-index-writer.js';
import * as Index from '../src/domain/film-search-index.js';

const T = '2026-12-05T00:00:00.000Z';
let copies = 0;
const world = (version = 60) => {
  const base = migrated(version);
  const file = base.replace(/\.sqlite$/, '-w' + (copies++) + '.sqlite');
  fs.copyFileSync(base, file);
  return {file, db: d1Standin(file)};
};
const film = (file, id, original = null) => sql(file, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('${id}',1,${original === null ? 'NULL' : "'" + original.replace(/'/g, "''") + "'"},'${T}')`);
const apply = (db, statements) => db.batch(statements.map(({sql: text, params}) => db.prepare(text).bind(...params)));
const termRows = (file, id) => sql(file, `SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id='${id}' ORDER BY kind,term,name_id`);
const sortRow = (file, id) => sql(file, `SELECT sort_key,unnamed FROM film_search_sort WHERE film_id='${id}'`);

// ---- One title policy: the seam's identity is the projection writer's resolver identity, byte for byte. ----------------------------------------
// ONE source, not two literals: the seam, the projection receipts and the localization sources all take the same descriptor object (src/film-title-policy.js).
assert.equal(Seam.FILM_TITLE_POLICY, Policy.FILM_TITLE_POLICY, 'the seam re-exports the shared descriptor');
assert.equal(PROJECTION_RESOLVER, Policy.FILM_TITLE_POLICY, 'the projection receipt identity IS the shared descriptor');
assert.deepEqual(AUTOMATIC_SOURCE_ORDER, [...Policy.FILM_TITLE_POLICY.order], 'the localization source order derives from it');
assert.equal(Policy.filmTitlePolicyId(Policy.FILM_TITLE_POLICY), 'fixed_order/v1', 'any wire version string derives from the descriptor');
assert.equal(JSON.stringify(Policy.FILM_TITLE_POLICY), '{"version":1,"order":["letterboxd","tmdb","wikidata","epg","discovery"]}', 'the receipt shape and digest input are unchanged');
assert.equal('INDEX_STATEMENTS_OUTSIDE_WRITER_CAP' in Seam, false, 'no blanket budget bypass is asserted: each wiring slice justifies its complete fenced budget');

// ---- Schema absent keeps the current runtime: the seam reports it and a writer adds nothing. -------------------------------------------------
{
  const v59 = world(59);
  assert.equal(await Seam.filmSearchIndexPresent(v59.db), false, 'version 59: no derived tables');
  const v60 = world(60);
  assert.equal(await Seam.filmSearchIndexPresent(v60.db), true, 'version 60: both derived tables');
  const half = world(60);
  sql(half.file, 'DROP TABLE film_search_sort');
  assert.equal(await Seam.filmSearchIndexSchemaState(half.db), 'inconsistent');
  await assert.rejects(() => Seam.filmSearchIndexPresent(half.db), /film_search_index_schema_inconsistent/, 'a partial schema fails closed, it is not treated as absent');
  const none = world(60);
  sql(none.file, 'DROP TABLE film_search_sort; DROP TABLE film_search_term');
  assert.equal(await Seam.filmSearchIndexSchemaState(none.db), 'absent');
  assert.equal(await Seam.filmSearchIndexPresent(none.db), false, 'neither table: genuinely absent');
  const odd = world(60);
  sql(odd.file, 'ALTER TABLE film_search_sort ADD COLUMN extra TEXT');
  assert.equal(await Seam.filmSearchIndexSchemaState(odd.db), 'inconsistent', 'an unexpected column is structural inconsistency');
  assert.equal(await Seam.filmSearchIndexSchemaState(v59.db), 'absent');
  assert.equal(await Seam.filmSearchIndexSchemaState(v60.db), 'present');
}

// ---- Name inputs: stored read and the pending change, with the COALESCE semantics of the Film upsert. -----------------------------------------
{
  const {file, db} = world();
  film(file, 'film:a', 'Original A');
  sql(file, `INSERT INTO film_alias (film_id,kind,value) VALUES ('film:a','title','Alias One'),('film:a','letterboxd_short_code','abc12')`);
  const stored = await Seam.readFilmNameInputs(db, 'film:a');
  assert.deepEqual(stored, {exists: true, originalTitle: 'Original A', aliases: [{kind: 'letterboxd_short_code', value: 'abc12'}, {kind: 'title', value: 'Alias One'}]});
  assert.deepEqual(await Seam.readFilmNameInputs(db, 'film:none'), {exists: false, originalTitle: null, aliases: []});
  assert.deepEqual(Seam.nameInputsAfter(stored, {}), {originalTitle: 'Original A', aliases: ['abc12', 'Alias One']}, 'nothing pending changes nothing');
  assert.equal(Seam.nameInputsAfter(stored, {originalTitle: null}).originalTitle, 'Original A', 'a null original title keeps the stored one (COALESCE)');
  assert.equal(Seam.nameInputsAfter(stored, {originalTitle: ''}).originalTitle, 'Original A');
  assert.equal(Seam.nameInputsAfter(stored, {originalTitle: 'New'}).originalTitle, 'New');
  assert.deepEqual(Seam.nameInputsAfter(stored, {aliases: ['Two', {kind: 'title', value: 'Three'}]}).aliases, ['abc12', 'Alias One', 'Two', 'Three'], 'aliases are added, never removed by an upsert');
}

// ---- Unit replace as one batch on the real schema, exact readback, and every way a stored unit can differ. ----------------------------------------
{
  const {file, db} = world();
  film(file, 'film:m', 'The Matrix');
  const inputs = {filmId: 'film:m', displayTitle: 'Матрица', originalTitle: 'The Matrix', aliases: ['Matrix, The']};
  assert.equal((await Seam.filmSearchIndexReadback(db, inputs)).state, 'missing', 'no row yet');
  await apply(db, Seam.planFilmIndexUnit(inputs).statements);
  const first = await Seam.filmSearchIndexReadback(db, inputs);
  assert.deepEqual([first.state, first.policy], ['exact', Seam.FILM_TITLE_POLICY]);
  assert.deepEqual(sortRow(file, 'film:m'), [{sort_key: 'матрица', unnamed: 0}]);
  // The same authority gives the same rows whatever order the aliases come in, and replacing again changes nothing.
  const before = JSON.stringify([termRows(file, 'film:m'), sortRow(file, 'film:m')]);
  await apply(db, Seam.planFilmIndexUnit({...inputs, aliases: ['Matrix, The', 'Matrix, The']}).statements);
  assert.equal(JSON.stringify([termRows(file, 'film:m'), sortRow(file, 'film:m')]), before, 'replace is idempotent');
  // A new authoritative title replaces the whole unit: no old term survives.
  const renamed = {...inputs, displayTitle: 'Нео'};
  await apply(db, Seam.planFilmIndexUnit(renamed).statements);
  assert.equal((await Seam.filmSearchIndexReadback(db, renamed)).state, 'exact');
  assert.equal((await Seam.filmSearchIndexReadback(db, inputs)).state, 'stale', 'the old title is stale against the new unit');
  assert.ok(!termRows(file, 'film:m').some(row => row.term === 'матрица'), 'the replaced title leaves no term');
  // Drift: an extra row, a changed sort key and a deleted row are each detected.
  for (const [label, statement] of [
    ['extra term', "INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES ('token','zzz','film:m',9,4)"],
    ['changed sort', "UPDATE film_search_sort SET sort_key='другое' WHERE film_id='film:m'"],
    ['deleted term', "DELETE FROM film_search_term WHERE film_id='film:m' AND kind='name' AND name_id=0"],
  ]) {
    const copy = world();
    film(copy.file, 'film:m', 'The Matrix');
    await apply(copy.db, Seam.planFilmIndexUnit(renamed).statements);
    sql(copy.file, statement);
    assert.equal((await Seam.filmSearchIndexReadback(copy.db, renamed)).state, 'stale', label + ' is stale');
  }
  // A Film without any name still has its unit: one sort row, unnamed, no term.
  film(file, 'film:blank');
  await apply(db, Seam.planFilmIndexUnit({filmId: 'film:blank'}).statements);
  assert.deepEqual([sortRow(file, 'film:blank'), termRows(file, 'film:blank').length], [[{sort_key: '', unnamed: 1}], 0]);
  assert.equal((await Seam.filmSearchIndexReadback(db, {filmId: 'film:blank'})).state, 'exact');
}

// ---- The unit rides in the writer's fenced batch: a lost revision race or any failing statement rolls the term and sort rows back too. ----------
{
  const {file, db} = world();
  film(file, 'film:r', 'Race');
  sql(file, "INSERT INTO film_person_cas (id,ok) VALUES (1,1) ON CONFLICT(id) DO UPDATE SET ok=1");
  sql(file, "INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:r',3,'" + T + "')");
  const unit = Seam.planFilmIndexUnit({filmId: 'film:r', displayTitle: 'Гонка', originalTitle: 'Race'}).statements;
  await assert.rejects(apply(db, [[fenced.REVISION, ['film', 'film:r', 2]], ...unit.map(s => [s.sql, s.params])].map(([text, params]) => ({sql: text, params}))), /CHECK|constraint/i, 'a stale expected revision refuses the batch');
  assert.equal(termRows(file, 'film:r').length + sortRow(file, 'film:r').length, 0, 'the unit is rolled back with the refused write');
  await apply(db, [{sql: fenced.REVISION, params: ['film', 'film:r', 3]}, ...unit]);
  assert.ok(termRows(file, 'film:r').length > 0, 'with the proven revision the same batch commits the unit');
  // A failing statement AFTER a valid unit (here a duplicate Film primary key) also removes the unit.
  const second = world();
  film(second.file, 'film:r2', 'Race 2');
  await assert.rejects(apply(second.db, [...Seam.planFilmIndexUnit({filmId: 'film:r2', displayTitle: 'Гонка 2'}).statements, {sql: "INSERT INTO film (id,contract_version,updated_at) VALUES ('film:r2',1,'" + T + "')", params: []}]), /UNIQUE|constraint/i);
  assert.equal(termRows(second.file, 'film:r2').length + sortRow(second.file, 'film:r2').length, 0, 'no partial unit');
}

// ---- Removal before the Film delete (the source of a merge): the foreign keys refuse a delete while any row remains. ----------------------------
{
  const {file, db} = world();
  film(file, 'film:s', 'Source');
  await apply(db, Seam.planFilmIndexUnit({filmId: 'film:s', displayTitle: 'Источник', originalTitle: 'Source'}).statements);
  await assert.rejects(apply(db, [{sql: 'DELETE FROM film WHERE id=?', params: ['film:s']}]), /FOREIGN KEY|constraint/i, 'the delete is refused while the unit exists');
  const removal = Seam.planFilmIndexRemoval('film:s');
  assert.deepEqual(removal.map(s => s.sql.split(' ').slice(0, 3).join(' ')), ['DELETE FROM film_search_term', 'DELETE FROM film_search_sort']);
  await apply(db, [...removal, {sql: 'DELETE FROM film WHERE id=?', params: ['film:s']}]);
  assert.deepEqual([termRows(file, 'film:s').length, sortRow(file, 'film:s').length, sql(file, "SELECT COUNT(*) AS n FROM film WHERE id='film:s'")[0].n], [0, 0, 0]);
  assert.throws(() => Seam.planFilmIndexRemoval('x'), /film_search_index_film_id/);
}

// ---- Merge keeps the names: authoritative original and effective names become merged_title facts, owner candidates are kept without a winner. ----
{
  const {file, db} = world();
  film(file, 'film:keep', 'Survivor');
  film(file, 'film:gone', 'Gone Original');
  const facts = Seam.mergedNameStatements({from: 'film:gone', to: 'film:keep', at: T, originalTitle: 'Gone Original', displayTitle: 'Ушедший', ownerCandidates: [{value: 'Вариант А', sourceKey: 'tmdb_1'}, 'Вариант Б', 'Вариант А', '  ']});
  assert.deepEqual(facts.map(s => s.params.slice(0, 3)), [
    ['film:keep', 'merged_title', 'Gone Original'], ['film:keep', 'merged_title', 'Ушедший'], ['film:keep', 'merged_owner_candidate', 'Вариант А'], ['film:keep', 'merged_owner_candidate', 'Вариант Б'],
  ], 'one statement per alias; blank values give no fact; no candidate is elected');
  assert.equal(JSON.parse(facts[2].params[3]).length, 2, 'an equal value from another source key is another contribution of the same alias');
  assert.deepEqual(JSON.parse(facts[1].params[3]), [{source: 'merge', fromFilmId: 'film:gone', at: T, names: ['display_title']}], 'provenance names the source Film, time and which name');
  assert.equal(JSON.parse(facts[2].params[3])[0].sourceKey, 'tmdb_1');
  await apply(db, facts);
  await apply(db, facts);
  assert.equal(sql(file, "SELECT COUNT(*) AS n FROM film_alias WHERE film_id='film:keep'")[0].n, 4, 'idempotent');
  // The terms are derived from the alias facts like any other name; the source rows go; the survivor is rebuilt; a rebuild from authority is identical.
  const stored = await Seam.readFilmNameInputs(db, 'film:keep');
  const survivor = {filmId: 'film:keep', displayTitle: 'Выживший', originalTitle: stored.originalTitle, aliases: stored.aliases.map(a => a.value)};
  await apply(db, Seam.planFilmIndexUnit({filmId: 'film:gone', displayTitle: 'Ушедший', originalTitle: 'Gone Original'}).statements);
  await apply(db, [...Seam.planFilmIndexUnit(survivor).statements, ...Seam.planFilmIndexRemoval('film:gone'), {sql: 'DELETE FROM film WHERE id=?', params: ['film:gone']}]);
  const settled = JSON.stringify([termRows(file, 'film:keep'), sortRow(file, 'film:keep')]);
  for (const name of ['gone original', 'ушедший', 'вариант а', 'вариант б']) assert.ok(termRows(file, 'film:keep').some(row => row.kind === 'name' && row.term === name), 'the survivor is found by the merged name ' + name);
  await apply(db, Seam.planFilmIndexUnit(survivor).statements);
  assert.equal(JSON.stringify([termRows(file, 'film:keep'), sortRow(file, 'film:keep')]), settled, 'a rebuild from the authority reproduces the same rows');
  assert.equal((await Seam.filmSearchIndexReadback(db, survivor)).state, 'exact');
  assert.throws(() => Seam.mergedNameStatements({from: 'x', to: 'film:keep', at: T}), /film_search_index_merge_from/);
  assert.throws(() => Seam.mergedNameStatements({from: 'film:gone', to: 'film:keep', at: ''}), /film_search_index_merge_at/);
}

// ---- Merge provenance is lossless on equal values: contributions accumulate, are never discarded, a replay is exact. ------------------------------
{
  const {file, db} = world();
  film(file, 'film:keep', 'Survivor');
  const prov = () => JSON.parse(sql(file, "SELECT provenance_json AS p FROM film_alias WHERE film_id='film:keep' AND kind='merged_title' AND value='Same'")[0].p);
  // Same text as original and display title of ONE source Film: one alias, one contribution, both names.
  const first = Seam.mergedNameStatements({from: 'film:g1', to: 'film:keep', at: T, originalTitle: 'Same', displayTitle: 'Same'});
  assert.equal(first.length, 1);
  await apply(db, first);
  assert.deepEqual(prov(), [{source: 'merge', fromFilmId: 'film:g1', at: T, names: ['original_title', 'display_title']}]);
  // The same name from a second source Film and time keeps the earlier evidence and adds its own.
  const second = Seam.mergedNameStatements({from: 'film:g2', to: 'film:keep', at: '2026-12-06T00:00:00.000Z', displayTitle: 'Same'});
  await apply(db, second);
  assert.deepEqual(prov().map(c => [c.fromFilmId, c.names]), [['film:g1', ['original_title', 'display_title']], ['film:g2', ['display_title']]].sort());
  // Exact replay is idempotent; the searchable alias stays ONE row (one search name).
  await apply(db, first); await apply(db, second);
  assert.equal(prov().length, 2, 'replay adds nothing');
  assert.equal(sql(file, "SELECT COUNT(*) AS n FROM film_alias WHERE film_id='film:keep' AND value='Same'")[0].n, 1);
  // Legacy provenance (an object, plain text, NULL) is kept as the first element, never destroyed.
  sql(file, "INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ('film:keep','merged_title','Obj','{\"old\":1}'),('film:keep','merged_title','Txt','not json'),('film:keep','merged_title','Nul',NULL)");
  await apply(db, ['Obj', 'Txt', 'Nul'].flatMap(name => Seam.mergedNameStatements({from: 'film:g3', to: 'film:keep', at: T, displayTitle: name})));
  const read = name => JSON.parse(sql(file, `SELECT provenance_json AS p FROM film_alias WHERE film_id='film:keep' AND value='${name}'`)[0].p);
  assert.deepEqual(read('Obj').map(c => c.old ?? c.fromFilmId), [1, 'film:g3']);
  assert.deepEqual(read('Txt').map(c => c.legacy_text ?? c.fromFilmId), ['not json', 'film:g3']);
  assert.deepEqual(read('Nul').map(c => c.fromFilmId), ['film:g3']);
  // Equal owner-candidate values with DIFFERENT source keys are distinct contributions; no winner is elected.
  const cands = Seam.mergedNameStatements({from: 'film:g4', to: 'film:keep', at: T, ownerCandidates: [{value: 'Кандидат', sourceKey: 'a'}, {value: 'Кандидат', sourceKey: 'b'}, {value: 'Кандидат', sourceKey: 'a'}]});
  assert.equal(cands.length, 1, 'one alias, one statement');
  assert.equal(JSON.parse(cands[0].params[3]).length, 2, 'two source keys = two contributions, the repeated key collapses');
  await apply(db, cands); await apply(db, cands);
  const owner = JSON.parse(sql(file, "SELECT provenance_json AS p FROM film_alias WHERE film_id='film:keep' AND kind='merged_owner_candidate'")[0].p);
  assert.deepEqual(owner.map(c => c.sourceKey).sort(), ['a', 'b']);
}

// ---- The preflight model equals what the upsert actually stores (bytes), legacy text, escapes and non-ASCII included. -----------------------------
{
  const {file, db} = world();
  film(file, 'film:keep', 'Survivor');
  sql(file, `INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ('film:keep','merged_title','Юникод','he said "hi" \\ ünï')`);
  const statements = Seam.mergedNameStatements({from: 'film:g1', to: 'film:keep', at: T, originalTitle: 'Юникод', displayTitle: 'Юникод', existing: await Seam.readAliasProvenance(db, 'film:keep')});
  await apply(db, statements);
  const stored = sql(file, "SELECT provenance_json AS p, LENGTH(CAST(provenance_json AS BLOB)) AS n FROM film_alias WHERE film_id='film:keep' AND value='Юникод'")[0];
  const model = [{legacy_text: 'he said "hi" \\ ünï'}, ...JSON.parse(statements[0].params[3])];
  assert.equal(stored.p, JSON.stringify(model), 'the stored provenance is exactly the modelled serialization');
  assert.equal(Number(stored.n), Buffer.byteLength(JSON.stringify(model)));
}

// ---- Provider limits on real-size fixtures (official D1 limits page): 100 binds, SQL bytes, the ACTUAL encoded row, aggregate batch bytes and statements. ----
{
  const limits = {binds: Index.D1_MAX_BOUND_PARAMETERS, sql: Index.D1_MAX_STATEMENT_BYTES, row: Index.D1_MAX_ROW_BYTES};
  assert.deepEqual(limits, {binds: 100, sql: 100000, row: 2000000});
  // 20 term rows per insert: 100 binds / 5 columns (not 19).
  const probe = Seam.planFilmIndexUnit({filmId: 'film:p', displayTitle: 'abcdefghijklmnopqrstuvwxyz '.repeat(2).trim() + ' the quick brown fox'});
  assert.equal(probe.statements[3].params.length, 100, 'a full term insert binds exactly 100 parameters = 20 rows');
  assert.equal(probe.statements[3].sql.split('(?, ?, ?, ?, ?)').length - 1, 20);
  // Heavy Film: thousands of rows, still within every per-statement limit; the ENCODED size of every statement is measured, not only one string.
  const long = 'длинное название '.repeat(11).trim();
  const heavy = Seam.planFilmIndexUnit({filmId: 'film:heavy', displayTitle: long, originalTitle: long.slice(0, 190), aliases: Array.from({length: 120}, (_, i) => `псевдоним номер ${i} ${'слово '.repeat(8)}`)});
  const m = Seam.measureStatements(heavy.statements);
  assert.ok(heavy.rows.terms.length > 2000);
  assert.ok(m.maxParams <= 100 && m.maxStatementBytes < limits.sql && m.maxStringBytes < limits.row, JSON.stringify(m));
  assert.equal(m.statements, 3 + Math.ceil(heavy.rows.terms.length / 20), 'statement count follows the rows; it is NOT capped by the writer (the batch is one D1 query)');
  const wide = Seam.measureStatements(Seam.planFilmIndexUnit({filmId: 'film:wide', displayTitle: 'я'.repeat(45000), aliases: ['ю'.repeat(45000)]}).statements);
  assert.ok(wide.maxStringBytes >= 90000 && wide.maxStringBytes < limits.row, 'a 90 000 byte name is planned: ' + JSON.stringify(wide));
  // Real-size aggregate: 100 affected Films with typical titles (the owner-write shape), measured in statements and encoded bytes.
  const aggregate = [];
  for (let i = 0; i < 100; i += 1) aggregate.push(...Seam.planFilmIndexUnit({filmId: 'film:agg' + i, displayTitle: 'Название фильма номер ' + i, originalTitle: 'Original Film Title ' + i, aliases: ['Alt ' + i]}).statements);
  const total = Seam.measureStatements(aggregate);
  assert.ok(total.maxStatementBytes < limits.sql && total.maxParams <= 100);
  console.log('film-search-index-writer: 100 typical Films = ' + total.statements + ' statements, ' + total.bytes + ' encoded bytes; heavy Film = ' + m.statements + ' statements, ' + m.bytes + ' bytes');
  // Typed refusal above the documented string size, never a truncation and never a new cap.
  assert.throws(() => Seam.planFilmIndexUnit({filmId: 'film:h', displayTitle: 'я'.repeat(1100000)}), /film_search_index_row_too_large/);
  assert.throws(() => Seam.mergedNameStatements({from: 'film:a', to: 'film:b', at: T, displayTitle: 'я'.repeat(1100000)}), /film_search_index_row_too_large/);
  // The ROW is what the provider limits: every field fits below 2 000 000 bytes, the combined row does not.
  const ok = 'a'.repeat(1000000), over = 'a'.repeat(1000100);
  const aliasRow = Seam.mergedNameStatements({from: 'film:a', to: 'film:b', at: T, originalTitle: ok});
  assert.equal(Seam.measureStatements(aliasRow).maxRowBytes < limits.row, true, 'alias row below the limit');
  assert.ok(Seam.measureStatements(aliasRow).maxRowBytes > 1000000);
  assert.throws(() => Seam.mergedNameStatements({from: 'film:a', to: 'film:b', at: T, originalTitle: 'b'.repeat(1999950), ownerCandidates: []}), /film_search_index_row_too_large/, 'value + provenance + keys exceed the row though value < 2 MB');
  assert.throws(() => Seam.mergedNameStatements({from: 'film:a', to: 'film:b', at: T, ownerCandidates: [{value: over, sourceKey: over}]}), /film_search_index_row_too_large/, 'each field fits, the combined alias row does not');
  // The complete FINAL provenance is checked: stored elements (legacy conversion included) plus every new contribution, exact duplicates once.
  const base = {from: 'film:source', to: 'film:keep', at: '2026-12-05T00:00:00.000Z'};
  const legacy = JSON.stringify([{legacy: 'x'.repeat(1999600)}]);
  const two = [{value: 'same', sourceKey: 'a'.repeat(150)}, {value: 'same', sourceKey: 'b'.repeat(150)}];
  assert.throws(() => Seam.mergedNameStatements({...base, ownerCandidates: two, existing: [{kind: 'merged_owner_candidate', value: 'same', provenanceJson: legacy}]}), /film_search_index_row_too_large/,
    'each of two contributions fits alone on the stored provenance, together the final row does not');
  assert.doesNotThrow(() => Seam.mergedNameStatements({...base, ownerCandidates: [two[0]], existing: [{kind: 'merged_owner_candidate', value: 'same', provenanceJson: legacy}]}));
  assert.throws(() => Seam.mergedNameStatements({...base, originalTitle: 'Small', existing: [{kind: 'merged_title', value: 'Small', provenanceJson: JSON.stringify([{legacy: 'x'.repeat(1999950)}])}]}), /film_search_index_row_too_large/);
  assert.doesNotThrow(() => Seam.mergedNameStatements({...base, originalTitle: 'Small', existing: [{kind: 'merged_title', value: 'Small', provenanceJson: JSON.stringify([{legacy: 'x'.repeat(1000)}])}]}));
  // Exact replay near the boundary does not fail: the contribution already stored adds nothing to the final row.
  const [first] = Seam.mergedNameStatements({...base, originalTitle: 'Edge'});
  const contribution = JSON.parse(first.params[3])[0];
  const fill = 2000000 - Buffer.byteLength('film:keep') - Buffer.byteLength('merged_title') - Buffer.byteLength('Edge') - Buffer.byteLength(JSON.stringify([contribution])) - Buffer.byteLength(',{"f":""}');
  const nearly = JSON.stringify([{f: 'y'.repeat(fill)}, contribution]);
  assert.equal(Buffer.byteLength('film:keep') + Buffer.byteLength('merged_title') + Buffer.byteLength('Edge') + Buffer.byteLength(nearly) <= 2000000, true);
  assert.doesNotThrow(() => Seam.mergedNameStatements({...base, originalTitle: 'Edge', existing: [{kind: 'merged_title', value: 'Edge', provenanceJson: nearly}]}), 'replay of a stored contribution adds nothing');
  assert.throws(() => Seam.mergedNameStatements({...base, at: '2026-12-06T00:00:00.000Z', originalTitle: 'Edge', existing: [{kind: 'merged_title', value: 'Edge', provenanceJson: nearly}]}), /film_search_index_row_too_large/, 'a new contribution at the boundary is refused');
  // Escaped legacy text: JSON escaping of the wrapped text is measured (every quote becomes two bytes).
  assert.throws(() => Seam.mergedNameStatements({...base, originalTitle: 'Esc', existing: [{kind: 'merged_title', value: 'Esc', provenanceJson: '"'.repeat(1000000) + ' not json'}]}), /film_search_index_row_too_large/, 'wrapped invalid text doubles in size once escaped');
  assert.doesNotThrow(() => Seam.mergedNameStatements({...base, originalTitle: 'Esc', existing: [{kind: 'merged_title', value: 'Esc', provenanceJson: 'a'.repeat(1000000) + ' not json'}]}));
  // Sort row: sort_key + film_id; a key just below 2 MB plus the other columns overflows.
  assert.throws(() => Seam.planFilmIndexUnit({filmId: 'film:sortrow', displayTitle: 'x'.repeat(1999990)}), /film_search_index_row_too_large/, 'sort row: key fits alone, the row does not');
  // Term row: a single token near the limit plus kind, film id and name id.
  assert.throws(() => Seam.planFilmIndexUnit({filmId: 'film:termrow', displayTitle: 'x'.repeat(1999995)}), /film_search_index_row_too_large/);
  // SQL text bytes and bound (request) bytes are reported apart.
  const split = Seam.measureStatements(probe.statements);
  assert.equal(split.bytes, split.sqlBytes + split.boundBytes);
  assert.ok(split.maxSqlBytes < limits.sql && split.maxRowBytes < 1000);
}

// ---- Inert delivery: the only importer of the builder is the seam, and nothing imports the seam or serves it. ---------------------------------
{
  const importers = [];
  const walk = path => fs.readdirSync(path, {withFileTypes: true}).forEach(entry => {
    const file = path + '/' + entry.name;
    if (entry.isDirectory()) return walk(file);
    if (/\.(m?js|html)$/.test(entry.name) && /film-search-index-writer/.test(fs.readFileSync(file, 'utf8')) && file !== 'src/film-search-index-writer.js') importers.push(file);
  });
  for (const dir of ['src', 'public']) walk(dir);
  assert.deepEqual(importers, [], 'no runtime path imports the seam yet (the writers do in the next slices)');
  assert.equal(/film-search-index-writer/.test(fs.readFileSync('build.mjs', 'utf8')), false, 'the Worker bundle does not include the seam yet');
}
console.log('film-search-index-writer: ok');
