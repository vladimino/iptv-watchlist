import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-966: an ordinary Film writer skips the derived search-index unit when the stored term rows and sort row are already the exact planned image.
// Offline on the real migration chain. Serving, ranking, authority and rollout are out of scope.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm, mergeFilms} from '../src/canonical-mutations.js';
import {writeFilmFacts} from '../src/canonical-film-writers.js';
import {filmSearchIndexReadback, planFilmIndexUnit, readFilmSearchStoredUnit} from '../src/film-search-index-writer.js';
import {filmSearchUnitExact, planFilmSearchKeepConditions, planFilmSearchReplace} from '../src/domain/film-search-index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-film-index-skip-'));
const chain = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr); };
const rows = (file, text) => { const r = sqliteSync(['-json', '-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const o = r.stdout.trim(); return o ? JSON.parse(o) : []; };
const T = '2026-12-19T10:00:00.000Z';
const ID = 'film:tmdb:603';
const OTHER = 'film:tmdb:604';

const template = path.join(root, 'tpl.sqlite');
sqlite(template, chain.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
sqlite(template, "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
sqlite(template, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/keanu','actor/keanu',1,'${T}')`);

let n = 0;
function fresh(options = {}) {
  const file = path.join(root, 'w-' + (n++) + '.sqlite');
  fs.copyFileSync(template, file);
  const batches = [];
  const env = {DB: d1Standin(file, {...options, onBatch: async statements => { batches.push(statements.map(item => item.text ?? item.sql)); if (options.onBatch) await options.onBatch(statements); }})};
  return {file, env, batches};
}
const unitRows = (file, id = ID) => ({
  terms: rows(file, `SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id='${id}' ORDER BY kind,term,name_id`),
  sort: rows(file, `SELECT sort_key,unnamed FROM film_search_sort WHERE film_id='${id}'`),
});
const indexWrites = batch => batch.filter(text => /^(DELETE FROM film_search_|INSERT INTO film_search_)/.test(text));
const indexKeeps = batch => batch.filter(text => /film_person_cas/.test(text) && /film_search_(term|sort)/.test(text));
const seed = (env, extra = {}) => mutateFilm(env, {id: ID, expectedRevision: 0, at: T, film: {contractVersion: 1, originalTitle: extra.originalTitle || 'The Matrix', externalIds: [{scheme: 'tmdb', value: '603', trusted: true}], aliases: extra.aliases || [{value: 'Матрица'}, {value: 'Neo'}]}});
const exact = async (env, input, id = ID) => (await filmSearchIndexReadback(env.DB, {filmId: id, ...input})).state;
const revision = (file, id = ID) => Number(rows(file, `SELECT revision FROM canonical_revision WHERE kind='film' AND id='${id}'`)[0]?.revision ?? 0);

{
  const expected = planFilmIndexUnit({filmId: ID, originalTitle: 'The Matrix', aliases: ['Матрица', 'Neo']}).rows;
  const stored = {terms: expected.terms, sort: expected.sort};
  assert.equal(filmSearchUnitExact(stored, expected), true);
  assert.equal(filmSearchUnitExact({terms: expected.terms, sort: null}, expected), false, 'a missing sort row is not exact');
  assert.equal(filmSearchUnitExact({terms: expected.terms.slice(1), sort: expected.sort}, expected), false, 'a missing term is not exact');
  const keep = planFilmSearchKeepConditions(expected);
  assert.equal(keep[0].sql.includes('COUNT(*)'), true);
  assert.equal(keep.at(-1).sql.includes('film_search_sort'), true);
  assert.equal(planFilmSearchReplace(expected).some(item => /^DELETE FROM film_search_term/.test(item.sql)), true, 'replace remains the change primitive');
}

// Fresh index: the first write still replaces, because nothing is stored yet.
{
  const {file, env, batches} = fresh();
  await seed(env);
  assert.equal(indexWrites(batches[0]).some(text => /INSERT INTO film_search_term/.test(text)), true, 'fresh index writes term rows');
  assert.equal(indexWrites(batches[0]).some(text => /INSERT INTO film_search_sort/.test(text)), true, 'fresh index writes the sort row');
  assert.equal(await exact(env, {displayTitle: null, originalTitle: 'The Matrix', aliases: ['Матрица', 'Neo']}), 'exact');
  assert.equal(unitRows(file).terms.length > 0, true);
}

// Terms and sort: a metadata-only write leaves the derived unit unchanged and skips the rewrite.
{
  const {file, env, batches} = fresh();
  await seed(env);
  const before = unitRows(file);
  const done = await writeFilmFacts(env, {id: ID, expectedRevision: 1, at: T, requestId: 'meta-1', film: {contractVersion: 1}, metadata: {updatedAt: T, runtime: 136}, requireExisting: true});
  assert.equal(done.written, true);
  assert.deepEqual(unitRows(file), before, 'terms and sort stay the same rows');
  assert.equal(indexWrites(batches.at(-1)).length, 0, 'an unchanged unit writes no term or sort row');
  assert.equal(indexKeeps(batches.at(-1)).length >= 2, true, 'the same fenced batch asserts the stored image');
  assert.equal(await exact(env, {displayTitle: null, originalTitle: 'The Matrix', aliases: ['Матрица', 'Neo']}), 'exact');
}

// Credits-only mutateFilm: names unchanged, skip.
{
  const {file, env, batches} = fresh();
  await seed(env);
  const before = unitRows(file);
  await mutateFilm(env, {id: ID, expectedRevision: 1, at: T, film: {contractVersion: 1}, credits: {upsert: [{personId: 'person:actor/keanu', role: 'actor', ordinal: 0}]}});
  assert.deepEqual(unitRows(file), before);
  assert.equal(indexWrites(batches.at(-1)).length, 0, 'credits-only write skips the unchanged index unit');
  assert.equal(await exact(env, {displayTitle: null, originalTitle: 'The Matrix', aliases: ['Матрица', 'Neo']}), 'exact');
}

// Aliases: a new alias changes name_id ordinals, so the unit is replaced and the readback stays exact.
{
  const {file, env, batches} = fresh();
  await seed(env);
  await mutateFilm(env, {id: ID, expectedRevision: 1, at: T, film: {contractVersion: 1, aliases: [{value: 'Matrix'}]}});
  assert.equal(indexWrites(batches.at(-1)).some(text => /DELETE FROM film_search_term/.test(text)), true, 'a changed alias set still replaces the unit');
  assert.equal(await exact(env, {displayTitle: null, originalTitle: 'The Matrix', aliases: ['Матрица', 'Neo', 'Matrix']}), 'exact');
  assert.equal(unitRows(file).terms.some(row => row.term === 'matrix'), true);
}

// Redirects: retired ids on the survivor do not change the name unit; a later metadata write still skips.
{
  const {file, env, batches} = fresh();
  await seed(env);
  sqlite(file, `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:1000','${ID}','${T}')`);
  const before = unitRows(file);
  await writeFilmFacts(env, {id: ID, expectedRevision: 1, at: T, requestId: 'redir-1', film: {contractVersion: 1}, metadata: {updatedAt: T, runtime: 120}, requireExisting: true});
  assert.deepEqual(unitRows(file), before);
  assert.equal(indexWrites(batches.at(-1)).length, 0, 'a redirect ancestor does not force an unchanged rewrite');
  assert.equal(await exact(env, {displayTitle: null, originalTitle: 'The Matrix', aliases: ['Матрица', 'Neo']}), 'exact');
}

// Merge and delete: the retired Film loses its index rows; the survivor is exact after the names move.
{
  const {file, env, batches} = fresh();
  await seed(env);
  await mutateFilm(env, {id: OTHER, expectedRevision: 0, at: T, film: {contractVersion: 1, originalTitle: 'Another', externalIds: [{scheme: 'tmdb', value: '604', trusted: true}]}});
  const merged = await mergeFilms(env, {from: OTHER, to: ID, expected: {from: 1, to: 1}, at: T, evidence: {verified: true}});
  assert.equal(merged.merged, true);
  assert.equal(rows(file, `SELECT COUNT(*) c FROM film_search_term WHERE film_id='${OTHER}'`)[0].c, 0, 'the retired Film leaves no term row');
  assert.equal(rows(file, `SELECT COUNT(*) c FROM film_search_sort WHERE film_id='${OTHER}'`)[0].c, 0, 'the retired Film leaves no sort row');
  assert.equal(await exact(env, {displayTitle: null, originalTitle: 'The Matrix', aliases: ['Матрица', 'Neo', 'Another']}), 'exact');
  const mergeBatch = batches.at(-1);
  assert.equal(mergeBatch.some(text => /DELETE FROM film_search_term WHERE film_id = 'film:tmdb:604'/.test(text)), true, 'merge still deletes the retired unit');
}

// Stale index: a missing term is repaired by replacement, not skipped.
{
  const {file, env, batches} = fresh();
  await seed(env);
  sqlite(file, `DELETE FROM film_search_term WHERE film_id='${ID}' AND kind='name' AND name_id=0`);
  await writeFilmFacts(env, {id: ID, expectedRevision: 1, at: T, requestId: 'stale-1', film: {contractVersion: 1}, metadata: {updatedAt: T, runtime: 111}, requireExisting: true});
  assert.equal(indexWrites(batches.at(-1)).some(text => /INSERT INTO film_search_term/.test(text)), true, 'a stale unit is replaced');
  assert.equal(await exact(env, {displayTitle: null, originalTitle: 'The Matrix', aliases: ['Матрица', 'Neo']}), 'exact');
}

// Fenced batch: an index row that moves between plan and commit refuses the skip and writes nothing.
{
  const world = fresh();
  await seed(world.env);
  const before = {revision: revision(world.file), unit: unitRows(world.file), meta: rows(world.file, `SELECT runtime FROM film_metadata WHERE film_id='${ID}'`)};
  let moved = false;
  const racing = {DB: {...world.env.DB, prepare: world.env.DB.prepare.bind(world.env.DB), batch: async statements => {
    if (!moved && statements.some(item => /film_search_term/.test(item.text ?? item.sql ?? ''))) {
      moved = true;
      sqlite(world.file, `DELETE FROM film_search_term WHERE film_id='${ID}' AND kind='token' AND term='matrix' AND name_id=0`);
    }
    return world.env.DB.batch(statements);
  }, first: world.env.DB.first?.bind(world.env.DB), all: world.env.DB.all?.bind(world.env.DB)}};
  await assert.rejects(
    writeFilmFacts(racing, {id: ID, expectedRevision: 1, at: T, requestId: 'race-1', film: {contractVersion: 1}, metadata: {updatedAt: T, runtime: 150}, requireExisting: true}),
    error => ['film_person_precondition', 'film_person_revision_conflict', 'film_person_fence'].includes(error.code),
  );
  assert.equal(revision(world.file), before.revision, 'the Film revision did not move');
  assert.deepEqual(rows(world.file, `SELECT runtime FROM film_metadata WHERE film_id='${ID}'`), before.meta, 'metadata was not written');
}

// Failure/replay: an unchanged facts write is a noop before the index; a repeated metadata write with a new runtime still skips and stays exact.
{
  const {file, env, batches} = fresh();
  await seed(env);
  await writeFilmFacts(env, {id: ID, expectedRevision: 1, at: T, requestId: 'meta-a', film: {contractVersion: 1}, metadata: {updatedAt: T, runtime: 136}, requireExisting: true});
  const replay = await writeFilmFacts(env, {id: ID, expectedRevision: 2, at: T, requestId: 'meta-a', film: {contractVersion: 1}, metadata: {updatedAt: T, runtime: 136}, requireExisting: true});
  assert.equal(replay.written, false);
  assert.equal(replay.reason, 'unchanged');
  await writeFilmFacts(env, {id: ID, expectedRevision: 2, at: T, requestId: 'meta-b', film: {contractVersion: 1}, metadata: {updatedAt: T, runtime: 137}, requireExisting: true});
  assert.equal(indexWrites(batches.at(-1)).length, 0, 'replay-shaped later metadata write still skips');
  assert.equal(await exact(env, {displayTitle: null, originalTitle: 'The Matrix', aliases: ['Матрица', 'Neo']}), 'exact');
  const stored = await readFilmSearchStoredUnit(env.DB, ID);
  assert.equal(stored.sort.sortKey, 'the matrix');
}

fs.rmSync(root, {recursive: true, force: true});
console.log('film-search-index-skip: unchanged units are asserted and not rewritten; changed, missing, stale, merge and fresh units keep replace/delete; a moved image refuses the batch');
