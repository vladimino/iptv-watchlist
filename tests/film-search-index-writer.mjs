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
const M = args => Seam.mergedNameStatements({assertSql: fenced.assertSql, ...args});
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
  assert.deepEqual([first.state, first.policy], ['exact', Seam.ACTIVE_FILM_TITLE_POLICY]);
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
  const merged = M({from: 'film:gone', to: 'film:keep', at: T, originalTitle: 'Gone Original', displayTitle: 'Ушедший', ownerCandidates: [{value: 'Вариант А', sourceKey: 'tmdb_1'}, 'Вариант Б', 'Вариант А', '  ']});
  const facts = merged.statements.filter(st => /^INSERT INTO film_alias/.test(st.sql));
  assert.deepEqual(facts.map(s => s.params.slice(0, 3)), [
    ['film:keep', 'merged_title', 'Gone Original'], ['film:keep', 'merged_title', 'Ушедший'], ['film:keep', 'merged_owner_candidate', 'Вариант А'], ['film:keep', 'merged_owner_candidate', 'Вариант Б'], ['film:keep', 'merged_owner_candidate', 'Вариант А'],
  ], 'one statement per contribution; blank values give no fact; no candidate is elected');
  assert.equal(merged.aliases.length, 4, 'four distinct alias rows are touched and each is guarded');
  assert.equal(merged.statements.length, facts.length + 4);
  assert.deepEqual(JSON.parse(facts[1].params[3]), [{source: 'merge', fromFilmId: 'film:gone', at: T, names: ['display_title']}], 'provenance names the source Film, time and which name');
  assert.equal(JSON.parse(facts[2].params[3])[0].sourceKey, 'tmdb_1');
  await apply(db, merged.statements);
  await apply(db, merged.statements);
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
  assert.throws(() => M({from: 'x', to: 'film:keep', at: T}), /film_search_index_merge_from/);
  assert.throws(() => M({from: 'film:gone', to: 'film:keep', at: ''}), /film_search_index_merge_at/);
  assert.throws(() => Seam.mergedNameStatements({from: 'film:gone', to: 'film:keep', at: T}), /film_search_index_merge_assert_sql/, 'the whole-row guard cannot be forgotten');
}

// ---- Merge provenance is lossless on equal values, appended textually: no stored byte is re-serialized. ----------------------------------------
{
  const {file, db} = world();
  film(file, 'film:keep', 'Survivor');
  const stored = (kind, value) => sql(file, `SELECT provenance_json AS p, LENGTH(CAST(provenance_json AS BLOB)) AS n FROM film_alias WHERE film_id='film:keep' AND kind='${kind}' AND value='${value.replace(/'/g, "''")}'`)[0];
  const prov = () => JSON.parse(stored('merged_title', 'Same').p);
  // Same text as original and display title of ONE source Film: one alias, one contribution, both names.
  const first = M({from: 'film:g1', to: 'film:keep', at: T, originalTitle: 'Same', displayTitle: 'Same'});
  assert.equal(first.statements.length, 2, 'one upsert and its guard');
  await apply(db, first.statements);
  assert.deepEqual(prov(), [{source: 'merge', fromFilmId: 'film:g1', at: T, names: ['original_title', 'display_title']}]);
  // The same name from a second source Film keeps the earlier evidence and adds its own.
  const second = M({from: 'film:g2', to: 'film:keep', at: '2026-12-06T00:00:00.000Z', displayTitle: 'Same'});
  await apply(db, second.statements);
  assert.deepEqual(prov().map(c => [c.fromFilmId, c.names]), [['film:g1', ['original_title', 'display_title']], ['film:g2', ['display_title']]]);
  // Exact replay is idempotent; the searchable alias stays ONE row (one search name).
  const before = stored('merged_title', 'Same').p;
  await apply(db, first.statements); await apply(db, second.statements);
  assert.equal(stored('merged_title', 'Same').p, before, 'replay changes no byte');
  assert.equal(sql(file, "SELECT COUNT(*) AS n FROM film_alias WHERE film_id='film:keep' AND value='Same'")[0].n, 1);
  // Legacy provenance (an object, plain text, NULL) is kept verbatim as the first element, never destroyed.
  sql(file, "INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ('film:keep','merged_title','Obj','{\"old\":1}'),('film:keep','merged_title','Txt','not json'),('film:keep','merged_title','Nul',NULL),('film:keep','merged_title','Bool','true'),('film:keep','merged_title','Esc','{\"x\":\"\\\\u0078\",\"n\":1.0}')");
  for (const name of ['Obj', 'Txt', 'Nul', 'Bool', 'Esc']) await apply(db, M({from: 'film:g3', to: 'film:keep', at: T, displayTitle: name}).statements);
  const read = name => JSON.parse(stored('merged_title', name).p);
  assert.deepEqual(read('Obj').map(c => c.old ?? c.fromFilmId), [1, 'film:g3']);
  assert.deepEqual(read('Txt').map(c => c.legacy_text ?? c.fromFilmId), ['not json', 'film:g3']);
  assert.deepEqual(read('Nul').map(c => c.fromFilmId), ['film:g3']);
  assert.equal(read('Bool')[0], true, 'a legacy scalar JSON boolean is preserved as the boolean, not 1');
  assert.ok(stored('merged_title', 'Esc').p.startsWith('[{"x":"\\\\u0078","n":1.0},{'), 'escapes and number spelling of a legacy object survive byte for byte');
  // Equal owner-candidate values with DIFFERENT source keys are distinct contributions; no winner is elected.
  const cands = M({from: 'film:g4', to: 'film:keep', at: T, ownerCandidates: [{value: 'Кандидат', sourceKey: 'a'}, {value: 'Кандидат', sourceKey: 'b'}, {value: 'Кандидат', sourceKey: 'a'}]});
  assert.equal(cands.aliases.length, 1, 'one alias row');
  assert.equal(cands.statements.filter(st => /^INSERT INTO film_alias/.test(st.sql)).length, 2, 'two source keys = two contributions, the repeated key collapses');
  await apply(db, cands.statements); await apply(db, cands.statements);
  const owner = JSON.parse(stored('merged_owner_candidate', 'Кандидат').p);
  assert.deepEqual(owner.map(c => c.sourceKey).sort(), ['a', 'b']);
}

// ---- The whole alias row is measured by the DATABASE inside the batch: the reviewer's escaped-JSON counterexample and others. ----------------------
{
  const size = (file) => Number(sql(file, "SELECT LENGTH(CAST(provenance_json AS BLOB)) AS n FROM film_alias WHERE film_id='film:keep' AND value='Edge'")[0].n);
  const put = (db, value, provenance) => db.prepare('INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES (?,?,?,?)').bind('film:keep', 'merged_title', value, provenance).run();
  const attempt = async (provenance, args = {}) => {
    const {file, db} = world();
    film(file, 'film:keep', 'Survivor');
    await put(db, 'Edge', provenance);
    const before = size(file);
    let failed = false;
    try { await apply(db, M({from: 'film:source', to: 'film:keep', at: '2026-12-05T00:00:00.000Z', originalTitle: 'Edge', ...args}).statements); } catch { failed = true; }
    return {failed, before, after: size(file)};
  };
  // Escapes stay spelled out in the stored JSON (six bytes each); a JS parse/stringify model would count one. Initial payload 1 999 960 bytes; the append crosses 2 000 000.
  const escaped = '[{"legacy":"' + '\\u0078'.repeat(333320) + '"}]';
  assert.ok(Buffer.byteLength(escaped) > 1999900 && Buffer.byteLength(escaped) < 2000000, 'the stored payload is just under the row limit, as in the review (about 1 999 9xx bytes, six bytes per escape)');
  const over = await attempt(escaped);
  assert.equal(over.failed, true, 'the escaped counterexample is refused inside the transaction');
  assert.equal(over.after, over.before, 'and nothing is written');
  // The same alias with room to spare is merged; the measured row stays under the limit and grew by the textual append only.
  const fits = await attempt('[{"legacy":"' + '\\u0078'.repeat(1000) + '"}]');
  assert.equal(fits.failed, false);
  assert.ok(fits.after > fits.before && fits.after < Index.D1_MAX_ROW_BYTES);
  // Replay is TOP-LEVEL membership, never a substring: a stored text that merely CONTAINS the contribution is not a replay.
  {
    const c = JSON.stringify(JSON.parse(M({from: 'film:source', to: 'film:keep', at: '2026-12-05T00:00:00.000Z', originalTitle: 'Edge'}).statements[0].params[4]));
    const run = async stored => {
      const w = world();
      film(w.file, 'film:keep', 'Survivor');
      await put(w.db, 'Edge', stored);
      await apply(w.db, M({from: 'film:source', to: 'film:keep', at: '2026-12-05T00:00:00.000Z', originalTitle: 'Edge'}).statements);
      return sql(w.file, "SELECT provenance_json AS p FROM film_alias WHERE film_id='film:keep' AND value='Edge'")[0].p;
    };
    const invalid = JSON.parse(await run('legacy log: ' + c));
    assert.deepEqual([invalid[0], invalid[1].fromFilmId], [{legacy_text: 'legacy log: ' + c}, 'film:source'], 'an invalid legacy text containing the contribution is converted and the contribution appended');
    const nested = JSON.parse(await run('[{"history":' + c + '}]'));
    assert.deepEqual([nested.length, nested[0].history !== undefined, nested[1].fromFilmId], [2, true, 'film:source'], 'a contribution nested inside another element does not suppress the top-level one');
    assert.equal(await run('[ ' + c + ' ]'), '[ ' + c + ' ]', 'the exact top-level replay is a no-op and the stored text is untouched');
    assert.equal(await run(c), c, 'a stored legacy object that is the contribution is the replay');
    assert.deepEqual(JSON.parse(await run('{"old":1}')).map(item => item.old ?? item.fromFilmId), [1, 'film:source'], 'a different legacy object is kept and the contribution appended');
  }
  // Two source keys on the same alias, each alone fitting, together over the row limit: the guarded batch refuses the cumulative row and writes nothing.
  {
    const key = letter => letter.repeat(150);
    const batchOf = keys => M({from: 'film:source', to: 'film:keep', at: '2026-12-05T00:00:00.000Z', ownerCandidates: keys.map(letter => ({value: 'Edge', sourceKey: key(letter)}))}).statements;
    const c1 = Buffer.byteLength(JSON.parse(JSON.stringify(batchOf(['a'])[0].params[4])));
    const base = Buffer.byteLength('film:keep') + Buffer.byteLength('merged_owner_candidate') + Buffer.byteLength('Edge');
    const k = 2000000 - base - c1 - 1 - 10 - Buffer.byteLength('[{"f":""}]');
    const stored = '[{"f":"' + 'y'.repeat(k) + '"}]';
    const prepare = async () => { const w = world(); film(w.file, 'film:keep', 'Survivor'); await w.db.prepare('INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES (?,?,?,?)').bind('film:keep', 'merged_owner_candidate', 'Edge', stored).run(); return w; };
    const length = file => Number(sql(file, "SELECT LENGTH(CAST(provenance_json AS BLOB)) AS n FROM film_alias WHERE film_id='film:keep' AND value='Edge'")[0].n);
    const one = await prepare();
    await apply(one.db, batchOf(['a']));
    assert.ok(length(one.file) + base <= 2000000, 'one source key fits');
    const both = await prepare();
    const start = length(both.file);
    await assert.rejects(apply(both.db, batchOf(['a', 'b'])), 'together the cumulative row is over the limit');
    assert.equal(length(both.file), start, 'and nothing is written');
  }
  // Exact replay of a stored contribution adds no byte even at the boundary; a new contribution there is refused and rolled back.
  const {file, db} = world();
  film(file, 'film:keep', 'Survivor');
  const one = M({from: 'film:source', to: 'film:keep', at: T, originalTitle: 'Edge'});
  const contribution = JSON.parse(one.statements[0].params[3])[0];
  const filler = 2000000 - Buffer.byteLength('film:keep') - Buffer.byteLength('merged_title') - Buffer.byteLength('Edge') - Buffer.byteLength(JSON.stringify([contribution])) - Buffer.byteLength(',{"f":""}');
  await put(db, 'Edge', JSON.stringify([{f: 'y'.repeat(filler)}, contribution]));
  const settled = size(file);
  assert.ok(settled + Buffer.byteLength('film:keep') + Buffer.byteLength('merged_title') + Buffer.byteLength('Edge') <= 2000000, 'the stored row is exactly at the boundary');
  await apply(db, one.statements);
  assert.equal(size(file), settled, 'replay near the boundary is accepted and changes no byte');
  await assert.rejects(apply(db, M({from: 'film:source', to: 'film:keep', at: '2026-12-06T00:00:00.000Z', originalTitle: 'Edge'}).statements), 'a new contribution at the boundary is refused');
  assert.equal(size(file), settled, 'and rolls back');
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
  assert.throws(() => M({from: 'film:a', to: 'film:b', at: T, displayTitle: 'я'.repeat(1100000)}), /film_search_index_row_too_large/);
  // The ROW is what the provider limits: every field fits below 2 000 000 bytes, the combined row does not (checked on the contribution alone at plan time).
  const ok = 'a'.repeat(1000000), over = 'a'.repeat(1000100);
  const aliasRow = M({from: 'film:a', to: 'film:b', at: T, originalTitle: ok}).statements[0];
  assert.equal(Seam.measureStatements([aliasRow]).maxRowBytes < limits.row, true, 'alias row below the limit');
  assert.ok(Seam.measureStatements([aliasRow]).maxRowBytes > 1000000);
  assert.throws(() => M({from: 'film:a', to: 'film:b', at: T, originalTitle: 'b'.repeat(1999950)}), /film_search_index_row_too_large/, 'value + provenance + keys exceed the row though value < 2 MB');
  assert.throws(() => M({from: 'film:a', to: 'film:b', at: T, ownerCandidates: [{value: over, sourceKey: over}]}), /film_search_index_row_too_large/, 'each field fits, the combined alias row does not');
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
  // AIR-808 S3.2b: the ONE importer is the fenced index unit planner, which only the canonical Film writers (mutateFilm, writeFilmFacts) call; the remaining writer families follow in S3.3 to S3.6.
  // AIR-876 S3b: the bounded localization reconciler is the second importer — it reads the gate/schema state of the seam for its index-only outcome and parity report, and plans units only through the fenced unit planner.
  // AIR-877 S4: the backfill operator is the third importer — it reads the same gate/schema state for its dark-contract checks before any new effect, and plans nothing itself.
  assert.deepEqual(importers.sort(), ['src/canonical-person-owner-preview.js', 'src/film-localization-reconciler.js', 'src/film-search-index-unit.js'], 'only the fenced index unit planner, the S3b reconciler and the S6a owner preview (its pure measureStatements, to enforce the unit bound before a write) import the seam');
  assert.equal((fs.readFileSync('build.mjs', 'utf8').match(/film-search-index-writer/g) || []).length, 1, 'the Worker bundle scopes the seam once, in front of the canonical writers');
}
console.log('film-search-index-writer: ok');
