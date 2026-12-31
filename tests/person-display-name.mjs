// ADR 0334 (AIR-1319): the stored derived Person name. Offline scratch SQLite over the real migration chain: no Worker, D1, R2 or Cloudflare access.
//   1. Migration 0126: version guard, additive, every trigger present after the WHOLE chain.
//   2. The triggers delete the row of the holder on a real input change and on nothing else.
//   3. A writer with the table absent adds no statement; with it, every writer leaves current rows (also covered by the two search index writer suites).
//   4. Readers: a current row and the live fallback answer the same; a read writes nothing.
//   5. The backfill and the comparison.
//   6. The rules version guards the derivation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';
import {PERSON_NAME_RULES_VERSION, PERSON_STORED_NAMES_SQL, many, readPersonNameRows} from '../src/film-person-authority.js';
import {personNameRowOf} from '../src/person-search-index-writer.js';
import {canonicalCreditName} from '../src/domain/canonical-person-read-model.js';
import {backfill as backfillRun, compare, parseArgs, CONFIRMATION, DEFAULT_PAUSE_MS, RETRY_DELAYS_MS, CURRENT_GENERATION_SQL, SHOW_PAGE, SHOW_PAGE_SQL, FILM_CHUNK, FILM_ACTORS_SQL, MISSING_OF_SQL, PERSONS_PAGE_SQL} from '../scripts/person-display-name.mjs';
import {assertStoredNames, nameReport} from './support/person-display-name-check.mjs';

const AT = '2026-12-05T10:00:00.000Z', AT2 = '2026-12-06T10:00:00.000Z';
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const before = migrated(125), chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-n' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const MIGRATION = fs.readFileSync('migrations/0126_person_display_name.sql', 'utf8');
const version = file => sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version;

// ---- 1. migration ----
const TRIGGERS = ['alias_delete', 'alias_insert', 'alias_update', 'dimension_delete', 'dimension_insert', 'dimension_update', 'member_delete', 'member_insert', 'member_update', 'source_delete', 'source_insert', 'source_update'].map(name => 'person_display_name_' + name);
{
  const triggers = sql(chain, "SELECT name FROM sqlite_master WHERE type='trigger' AND substr(name,1,20)='person_display_name_' ORDER BY name").map(row => row.name);
  assert.deepEqual(triggers, TRIGGERS, 'every trigger of 0126 exists after the whole migration chain: a later rebuild of an input table must recreate it and empty person_display_name (ADR 0334 decision 4)');
  const file = copyOf(before);
  const objects = () => sql(file, "SELECT type,name,sql FROM sqlite_master WHERE substr(name,1,19)<>'person_display_name' ORDER BY 1,2");
  const earlier = objects();
  exec(file, MIGRATION);
  assert.equal(version(file), 126);
  assert.deepEqual(objects(), earlier, 'no existing object is touched');
  assert.throws(() => exec(file, MIGRATION), /constraint failed/i, 'a second apply is refused');
  const early = copyOf(migrated(124));
  assert.throws(() => exec(early, MIGRATION), /constraint failed/i, 'version 124 is refused');
  assert.equal(sql(early, "SELECT COUNT(*) n FROM sqlite_master WHERE substr(name,1,19)='person_display_name'")[0].n, 0);
}

// ---- a small world over a template ----
const LA = 'person:actor/clint-eastwood', TA = 'person:tmdb_actor/190', TB = 'person:tmdb_actor/191', TC = 'person:tmdb_actor/192';
const IDS = [LA, TA, TB, TC];
const source = id => (id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd');
const envOf = (file, hook) => ({DB: d1Standin(file, hook)});
const rev = (file, id) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r);
const write = (file, id, aliases, hook) => Store.writeRecordEvidence(envOf(file, hook), {at: AT, personId: id, expectedRevision: rev(file, id), records: [{recordId: id, source: source(id), externalIds: [{scheme: source(id) === 'tmdb' ? 'tmdb_person' : 'letterboxd_person', value: id.split('/')[1], trusted: true, source: source(id), obtained: 'credit', observedAt: AT}], aliases: aliases.map(([value, type = 'credit']) => ({value, source: source(id), type, observedAt: AT})), credits: [{filmId: 'film:tmdb:1', role: 'actor', source: source(id), sourceOrdinal: IDS.indexOf(id), observedAt: AT}]}]});
const world = template => {
  const file = copyOf(template);
  exec(file, `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
    INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');
    INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${IDS.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  return file;
};
const seed = async file => {
  await write(file, LA, [['Клинт Иствуд'], ['Clint Eastwood', 'original']]);
  await write(file, TA, [['Morgan Freeman', 'original'], ['Морган Фриман']]);
  await write(file, TB, [['No Russian Name', 'original']]);
  await write(file, TC, [['Первый Вариант'], ['Второй Вариант']]);
};
const rows = file => new Set(sql(file, 'SELECT person_id FROM person_display_name').map(row => row.person_id));

// ---- 2. triggers ----
{
  const file = world(chain);
  await seed(file);
  assertStoredNames(file, 'seed');
  const loc = `INSERT INTO person_dimension (person_id,dimension,status,source,authority,value,provenance_json,attempts,next_action,updated_at) VALUES ('${TA}','localization','provisional','wikidata','wikidata','Фриман','{}',0,'keep','${AT}')`;
  const moved = (text, gone, label) => {
    const copy = copyOf(file);
    exec(copy, text);
    assert.deepEqual(IDS.filter(id => !rows(copy).has(id)), gone, label);
  };
  moved(loc, [TA], 'a new localization row');
  moved(`INSERT INTO person_dimension (person_id,dimension,status,attempts,next_action,updated_at) VALUES ('${TA}','identity','resolved',0,'keep','${AT}')`, [], 'an identity dimension is no name input');
  moved(`INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,observed_at,request_id,updated_at) VALUES ('${TB}','wikidata','Имя','wd:1','{}','${AT}','r','${AT}')`, [TB], 'a new localization source');
  moved(`INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('${TB}','${TB}','name','Другое','tmdb','credit','${AT}')`, [TB], 'a new name alias');
  exec(file, loc.replace("'wikidata','wikidata'", "'wikidata','wikidata'"));
  exec(file, `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,observed_at,request_id,updated_at) VALUES ('${TA}','wikidata','Фриман','wd:1','{}','${AT}','r','${AT}')`);
  exec(file, `INSERT INTO person_display_name (person_id,name_status,conflicts_json,rules_version) VALUES ('${TA}','missing','[]',1)`);
  moved(`UPDATE person_dimension SET value=value,status=status,updated_at=updated_at WHERE person_id='${TA}'`, [], 'a no-op localization update');
  moved(`UPDATE person_dimension SET attempts=attempts+1 WHERE person_id='${TA}'`, [], 'a column the change test does not read');
  moved(`UPDATE person_dimension SET value='Иное' WHERE person_id='${TA}'`, [TA], 'a changed localization value');
  moved(`UPDATE person_localization_source SET value=value,request_id='other',updated_at='${AT2}' WHERE person_id='${TA}'`, [], 'a refreshed source with equal inputs');
  moved(`UPDATE person_localization_source SET observed_at='${AT2}' WHERE person_id='${TA}'`, [TA], 'a changed observation of a source');
  moved(`UPDATE person_record SET updated_at='${AT2}'`, [], 'a record refresh');
  moved(`UPDATE person_record SET person_id='${LA}' WHERE record_id='${TB}'`, [LA, TB], 'a membership move deletes both holders');
}

// ---- 3. inert while the table is absent, and every write keeps rows current ----
{
  const absent = world(before), seen = [];
  await write(absent, TA, [['Morgan Freeman', 'original']], {onBatch: async list => seen.push(...list.map(item => item.text))});
  assert.ok(seen.length && !seen.some(text => /person_display_name/.test(text)), 'no statement names the absent table');
  const file = world(chain), batches = [];
  await seed(file);
  // an exact replay and an older refresh: whatever the writer does, the rows stay current
  const hook = {onBatch: async list => batches.push(...list.map(item => item.text))};
  await write(file, TA, [['Morgan Freeman', 'original'], ['Морган Фриман']], hook);
  assertStoredNames(file, 'replay');
  // a write that changes no name still rewrites a lost or outdated row (an exact replay loads nothing and cannot fire a trigger)
  exec(file, 'DELETE FROM person_display_name');
  await write(file, TA, [['Morgan Freeman', 'original'], ['Zed Latin Alias']]);
  assert.ok(rows(file).has(TA), 'a write without a name change leaves a current row');
  exec(file, 'UPDATE person_display_name SET rules_version=rules_version+1');
  await write(file, TA, [['Morgan Freeman', 'original'], ['Zed Latin Alias Two']]);
  assert.equal(sql(file, `SELECT rules_version v FROM person_display_name WHERE person_id='${TA}'`)[0].v, PERSON_NAME_RULES_VERSION, 'an outdated row is replaced');
}

// ---- 4. readers ----
{
  const file = world(chain);
  await seed(file);
  const db = d1Standin(file), run = (text, params) => many(db, text, params);
  const names = async () => (await readPersonNameRows(run, IDS)).map(row => canonicalCreditName(row, 'ru'));
  const stored = await names();
  const writes = sql(file, 'SELECT COUNT(*) n FROM person_display_name')[0].n;
  exec(file, `DELETE FROM person_display_name WHERE person_id='${TA}'; UPDATE person_display_name SET rules_version=rules_version+1 WHERE person_id='${TB}'`);
  assert.deepEqual(await names(), stored, 'a stored row, a missing row and an outdated row answer the same');
  assert.equal(sql(file, 'SELECT COUNT(*) n FROM person_display_name')[0].n, writes - 1, 'a read writes nothing');
  assert.equal(stored[0].name, 'Clint Eastwood', 'no name fact: the original name');
}

// ---- 5. backfill and comparison ----
{
  const file = world(chain);
  await seed(file);
  exec(file, 'DELETE FROM person_display_name');
  const db = d1Standin(file);
  const writeBatch = statements => db.batch(statements.map(([text, params]) => db.prepare(text).bind(...params)));
  const backfill = (target, write, options = {}) => backfillRun(target, write, {pause: 0, ...options});
  const dry = await backfill(db, () => assert.fail('a dry run writes nothing'), {page: 3});
  assert.deepEqual([dry.selected, dry.written, rows(file).size], [4, 0, 0]);
  const limited = await backfill(db, writeBatch, {apply: true, limit: 2});
  assert.deepEqual([limited.written, rows(file).size, limited.complete], [2, 2, false]);
  const rest = await backfill(db, writeBatch, {apply: true, page: 1});
  assert.deepEqual([rest.written, rows(file).size, rest.complete], [2, 4, true]);
  assertStoredNames(file, 'backfill');
  assert.deepEqual(await compare(db, {page: 3, pause: 0}), {persons: 4, equal: 4, missing: 0, different: 0, differences: [], cursor: TC, complete: true});
  exec(file, `UPDATE person_display_name SET preferred_name='Чужое' WHERE person_id='${TA}'; DELETE FROM person_display_name WHERE person_id='${TB}'`);
  const report = await compare(db, {pause: 0});
  assert.deepEqual([report.equal, report.missing, report.different, report.differences], [2, 1, 1, [TA]]);
  // a writer that lands between the backfill's read and its write refuses the whole page, which is read again
  exec(file, 'DELETE FROM person_display_name');
  let raced = false;
  const racing = async statements => {
    if (!raced) { raced = true; exec(file, `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('${TB}','${TB}','name','Гонка','tmdb','credit','${AT}')`); }
    return writeBatch(statements);
  };
  const retried = await backfill(db, racing, {apply: true});
  assert.deepEqual([retried.written, retried.refused], [4, 0]);
  assertStoredNames(file, 'after a race');
  // a page above the adapter's batch limit is halved; one Person above it is reported and the run goes on
  exec(file, 'DELETE FROM person_display_name');
  const limit = max => statements => { if (statements.length > max) throw Object.assign(new Error('too large'), {kind: 'batch_too_large'}); return writeBatch(statements); };
  const sizes = [];
  await backfill(db, statements => { sizes.push(statements.length); return writeBatch(statements); }, {apply: true});
  exec(file, 'DELETE FROM person_display_name');
  const halved = await backfill(db, limit(Math.max(...sizes) - 1), {apply: true});
  assert.deepEqual([halved.written, halved.oversized, halved.complete], [4, [], true]);
  exec(file, 'DELETE FROM person_display_name');
  const none = await backfill(db, limit(0), {apply: true});
  assert.deepEqual([none.written, none.oversized.length, none.complete], [0, 4, false]);
  await assert.rejects(backfill(d1Standin(before), writeBatch), /person_display_name_absent/);
  assert.throws(() => parseArgs(['backfill', '--apply']), /confirm/);
  assert.equal(parseArgs(['backfill', '--apply', '--confirm', CONFIRMATION]).options.apply, true);
  assert.equal(parseArgs(['backfill']).options.apply, false);
}

// ---- 5b. the selection: bounded indexed pieces, the current generation's actors first ----
{
  const file = world(chain);
  await seed(file);
  exec(file, 'DELETE FROM person_display_name');
  const db = d1Standin(file);
  const writeBatch = statements => db.batch(statements.map(([text, params]) => db.prepare(text).bind(...params)));
  const plan = async (text, params) => (await many(db, 'EXPLAIN QUERY PLAN ' + text, params)).map(row => row.detail).join('\n');
  const plans = {
    generation: await plan(CURRENT_GENERATION_SQL, []),
    shows: await plan(SHOW_PAGE_SQL, ['run', 0, 0, SHOW_PAGE]),
    actors: await plan(FILM_ACTORS_SQL, ['["film"]']),
    persons: await plan(PERSONS_PAGE_SQL, ['', 100]),
    missing: await plan(MISSING_OF_SQL, ['["person"]']),
  };
  assert.match(plans.shows, /SEARCH s USING INDEX published_epg_show_by_generation \(programme_run_id=\? AND start_ms>\?\)/);
  assert.match(plans.actors, /SEARCH c USING .*INDEX .*\(film_id=\? AND /);
  for (const [name, detail] of Object.entries(plans)) {
    assert.doesNotMatch(detail, /SCAN (published_epg|s\b|c\b|r\b|n\b|person)/, name + ': ' + detail);
    if (name !== 'missing') assert.doesNotMatch(detail, /TEMP B-TREE FOR ORDER BY/, name);
  }

  // Films of the current generation over more than one show page and one film chunk; an older generation is not read.
  const actor = (await many(db, "SELECT c.film_id AS film, r.person_id AS id FROM film_person_credit_record c JOIN person_record r ON r.record_id=c.record_id WHERE c.role='actor' ORDER BY r.person_id DESC LIMIT 1", []))[0];
  assert.ok(actor, 'the seed has an actor credit');
  const show = (run, film, n) => `INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,canonical_film_id) VALUES ('${run}','f${n}','ch1',${Math.floor(n / 3)},'${film}');`;
  const filler = Array.from({length: SHOW_PAGE + 2 * FILM_CHUNK}, (_, n) => show('current', 'film:none' + String(n % (2 * FILM_CHUNK)).padStart(4, '0'), n)).join('\n');
  exec(file, `PRAGMA foreign_keys=OFF;
INSERT OR REPLACE INTO published_epg_authority (id,mode,cutover,programme_run_id,generation,watchlist_generation) VALUES (1,'d1','open','current',1,1);
${filler}
${show('current', actor.film, SHOW_PAGE * 2)}`);
  const order = [];
  const capture = statements => { order.push(...statements.at(-1)[1]); return writeBatch(statements); };
  const pauses = [];
  const first = await backfillRun(db, capture, {apply: true, limit: 1, pause: 7, sleep: async ms => { pauses.push(ms); }});
  assert.deepEqual([first.programmeActors, first.written], [1, 1]);
  const cast = (await many(db, "SELECT r.person_id AS id FROM film_person_credit_record c JOIN person_record r ON r.record_id=c.record_id WHERE c.role='actor' AND c.film_id=?", [actor.film])).map(row => row.id).sort();
  assert.deepEqual([...rows(file).keys()], [cast[0]], 'the programme actor is written first');
  assert.ok(pauses.length >= 6 && pauses.every(ms => ms === 7), 'a pause before every piece');
  exec(file, "DELETE FROM person_display_name; UPDATE published_epg_show SET programme_run_id='older' WHERE canonical_film_id='" + actor.film + "'");
  const older = await backfillRun(db, writeBatch, {apply: true, pause: 0});
  assert.deepEqual([older.programmeActors, older.written, older.complete], [0, 4, true]);
  assert.equal(parseArgs(['backfill', '--pause', '0']).options.pause, 0);
  assert.throws(() => parseArgs(['backfill', '--page', '0']), /usage/);
}

// ---- 5c. an overloaded D1: bounded waits for reads and for refused writes only ----
{
  const file = world(chain);
  await seed(file);
  exec(file, 'DELETE FROM person_display_name');
  const db = d1Standin(file);
  const writeBatch = statements => db.batch(statements.map(([text, params]) => db.prepare(text).bind(...params)));
  const refusal = (kind, status) => Object.assign(new Error('D1 DB is overloaded. Requests queued for too long.'), {kind, details: {status}});
  // a binding whose next `left` reads of a statement matching `like` are refused
  const flaky = (like, left, error = () => refusal('request', 429)) => ({prepare: text => {
    const statement = db.prepare(text);
    if (!like.test(text)) return statement;
    const bind = statement.bind.bind(statement);
    statement.bind = (...params) => { const bound = bind(...params), all = bound.all.bind(bound); bound.all = async () => { if (left-- > 0) throw error(); return all(); }; return bound; };
    return statement;
  }});
  const waits = [], lines = [];
  const options = {apply: true, pause: 0, sleep: async ms => { if (ms) waits.push(ms); }, log: line => lines.push(line)};
  const PERSONS = /SELECT DISTINCT person_id AS id FROM person_record/;
  const read = await backfillRun(flaky(PERSONS, 2), writeBatch, options);
  assert.deepEqual([read.written, read.complete, waits], [4, true, RETRY_DELAYS_MS.slice(0, 2)]);
  assert.ok(lines.some(line => /read refused .* retry 1 of/.test(line)) && lines.some(line => /selected 4, written 4/.test(line)), 'progress lines');
  exec(file, 'DELETE FROM person_display_name');
  waits.length = 0;
  await assert.rejects(backfillRun(flaky(PERSONS, Infinity), writeBatch, options), /overloaded/);
  assert.deepEqual(waits, RETRY_DELAYS_MS, 'the retries are bounded');
  await assert.rejects(backfillRun(flaky(PERSONS, 1, () => new Error('no such table')), writeBatch, options), /no such table/);
  // a refused statement wrote nothing: it is repeated after a wait and is not booked as a concurrent writer
  waits.length = 0;
  let refusals = 3;
  const written = await backfillRun(db, async statements => { if (refusals-- > 0) throw refusal('statement', 400); return writeBatch(statements); }, options);
  assert.deepEqual([written.written, written.refused, waits], [4, 0, RETRY_DELAYS_MS.slice(0, 3)]);
  exec(file, 'DELETE FROM person_display_name');
  waits.length = 0;
  await assert.rejects(backfillRun(db, async () => { throw refusal('statement', 400); }, options), /overloaded/);
  assert.deepEqual(waits, RETRY_DELAYS_MS);
  // an unknown outcome stops the run at once, overloaded or not
  waits.length = 0;
  let attempts = 0;
  await assert.rejects(backfillRun(db, async () => { attempts += 1; throw refusal('write_uncertain', 429); }, options), {kind: 'write_uncertain'});
  assert.deepEqual([attempts, waits], [1, []]);
  // the comparison only reads, and waits the same way
  await backfillRun(db, writeBatch, options);
  const compared = await compare(flaky(PERSONS, 1), {...options, apply: undefined});
  assert.deepEqual([compared.equal, waits], [4, RETRY_DELAYS_MS.slice(0, 1)]);
  assert.ok(DEFAULT_PAUSE_MS >= 1000, 'the default pause leaves D1 to page reads');
}

// ---- 6. rules version ----
{
  const fact = (value, over = {}) => ({value, source: 'tmdb', authority: 'tmdb', status: 'provisional', recordId: TA, ...over});
  const image = (facts, aliases) => ({personId: TA, members: [{record_id: TA}], dimensions: [], sources: facts.map(row => ({record_id: TA, source: row.source, value: row.value, source_version: '1', provenance_json: row.provenance ?? '{}', observed_at: AT})), aliases: aliases.map(([value, type]) => ({record_id: TA, kind: 'name', value, source: 'tmdb', type}))});
  const cases = [
    image([], []), image([], [['Original Name', 'original'], ['Русское Имя', 'credit']]), image([fact('Из Источника', {source: 'wikidata'})], [['Original', 'original']]),
    image([fact('Один', {source: 'wikidata'}), fact('Два', {source: 'tmdb'})], [['Zed', 'credit'], ['Abe', 'credit']]),
    {...image([], [['Original', 'original']]), dimensions: [{person_id: TA, dimension: 'localization', status: 'reviewed', source: 'owner', authority: 'owner', value: 'Владелец', provenance_json: '{"authority":"owner"}', updated_at: AT}]},
  ];
  const digest = createHash('sha256').update(JSON.stringify(cases.map(item => personNameRowOf(item)))).digest('hex').slice(0, 16);
  assert.deepEqual([PERSON_NAME_RULES_VERSION, digest], [1, GOLDEN()], 'the derivation changed: raise PERSON_NAME_RULES_VERSION and record the new digest here (ADR 0334 decision 8)');
}
function GOLDEN() { return 'a780db8e73e5616b'; }
console.log('person-display-name: ok');
