// ADR 0334 decisions 9 and 10 (AIR-1319): the backfill of person_display_name and its one comparison with the live derivation. NOT RUN.
// `backfill` is a dry run (reads only) unless --apply --confirm apply-person-display-name-backfill. `compare` only reads.
// Never run by a deploy or a schedule; a production run is a separate owner operation approval (docs/runbooks/person-display-name.md).
// The backfill writes only the name row, under the writer seam's own input fence, for every Person with a member record and without a current row, programme actors first.
// A repeat resumes by itself: a Person with a current row is not written again. A page a concurrent writer moves is read once more and otherwise left for the next run.
// The selection is read in bounded, indexed pieces with a pause between them (one statement over every published row overloaded D1, 31 December 2026):
// the current published generation in pages of show rows, its actors a few Films at a time, then every member record in Person pages.
//   node scripts/person-display-name.mjs backfill [--limit <persons>] [--page <persons>] [--pause <ms>]
//   node scripts/person-display-name.mjs backfill --apply --confirm apply-person-display-name-backfill
//   node scripts/person-display-name.mjs compare [--limit <persons>] [--after <personId>] [--pause <ms>]
// Credentials: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN (the existing D1 operator variables).
import {pathToFileURL} from 'node:url';
import {createD1Adapter, renderSql} from './d1-adapter.mjs';
import {PRODUCTION_DATABASE_ID, PRODUCTION_DATABASE_NAME, productionTarget} from './published-epg-production.mjs';
import {CANONICAL_CAST_FACTS_SQL, PERSON_NAME_RULES_VERSION, PERSON_NAME_ROWS_SQL, canonicalCastFacts, many, personNameTablePresent} from '../src/film-person-authority.js';
import {canonicalCreditName} from '../src/domain/canonical-person-read-model.js';
import {declaredLanguage} from '../src/localization-resolution.js';
import {planPersonNameWrite, planPersonSearchInputFence, readPersonSearchWorld} from '../src/person-search-index-writer.js';
import {fenced} from '../src/canonical-mutations.js';

export const CONFIRMATION = 'apply-person-display-name-backfill';
export const DEFAULT_PAGE = 100;
export const MAX_PAGE = 500;
export const MAX_STATEMENT_BYTES = 90000;
export const SHOW_PAGE = 1000;
export const FILM_CHUNK = 50;
export const DEFAULT_PAUSE_MS = 250;
const MISSING = person => 'NOT EXISTS (SELECT 1 FROM person_display_name n WHERE n.person_id=' + person + ' AND n.rules_version=' + PERSON_NAME_RULES_VERSION + ')';
export const CURRENT_GENERATION_SQL = 'SELECT programme_run_id AS run FROM published_epg_authority WHERE id=1 AND programme_run_id IS NOT NULL';
export const SHOW_PAGE_SQL = 'SELECT s.canonical_film_id AS film, s.start_ms AS start, s.rowid AS at FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE s.programme_run_id=? AND (s.start_ms, s.rowid)>(?, ?) ORDER BY s.start_ms, s.rowid LIMIT ?';
export const FILM_ACTORS_SQL = "SELECT DISTINCT r.person_id AS id FROM json_each(?) f CROSS JOIN film_person_credit_record c ON c.film_id=f.value AND c.role='actor' CROSS JOIN person_record r ON r.record_id=c.record_id WHERE " + MISSING('r.person_id');
export const MISSING_OF_SQL = 'SELECT j.value AS id FROM json_each(?) j WHERE ' + MISSING('j.value') + ' ORDER BY j.value';
export const PERSONS_PAGE_SQL = 'SELECT DISTINCT person_id AS id FROM person_record WHERE person_id>? ORDER BY person_id LIMIT ?';

const bytes = ([sql, params]) => new TextEncoder().encode(renderSql(sql, params)).length;

// One page: the input fence of every Person and the one row write, in one atomic batch. A page whose statement is too large is halved.
async function writePage(db, write, ids, report, retry = true) {
  const world = await readPersonSearchWorld(db, ids);
  const images = ids.filter(id => world.membersOf(id).length).map(id => world.imageOf(id));
  if (!images.length) return;
  const statements = [...images.flatMap(image => planPersonSearchInputFence(image, fenced.assertSql)), planPersonNameWrite(images)];
  // A page above the statement or batch bound is halved; the adapter refuses such a batch before it sends it.
  const split = async () => {
    if (images.length === 1) { report.oversized.push(images[0].personId); return; }
    const half = Math.ceil(ids.length / 2);
    await writePage(db, write, ids.slice(0, half), report);
    await writePage(db, write, ids.slice(half), report);
  };
  if (statements.some(statement => bytes(statement) > MAX_STATEMENT_BYTES)) return split();
  try { await write(statements); } catch (error) {
    if (error?.kind === 'batch_too_large') return split();
    // Only a refused statement is known to have written nothing; any other failure has an unknown outcome and stops the run.
    if (error?.kind && error.kind !== 'statement') throw error;
    if (retry) return writePage(db, write, ids, report, false);
    report.refused += images.length;
    return;
  }
  report.written += images.length;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// The member records with an actor credit in a Film of the current published generation and without a current row, in Person order.
async function programmeActors(read) {
  const run = (await read(CURRENT_GENERATION_SQL, []))[0]?.run;
  if (!run) return [];
  const films = new Set();
  let cursor = [Number.MIN_SAFE_INTEGER, 0];
  for (;;) {
    const shows = await read(SHOW_PAGE_SQL, [run, ...cursor, SHOW_PAGE]);
    for (const show of shows) if (show.film !== null) films.add(show.film);
    if (shows.length < SHOW_PAGE) break;
    cursor = [shows.at(-1).start, shows.at(-1).at];
  }
  const ids = [...films].sort(), actors = new Set();
  for (let at = 0; at < ids.length; at += FILM_CHUNK) {
    for (const row of await read(FILM_ACTORS_SQL, [JSON.stringify(ids.slice(at, at + FILM_CHUNK))])) actors.add(row.id);
  }
  return [...actors].sort();
}

// `db` answers many(); `write(statements)` runs [sql, params] pairs in one atomic batch.
export async function backfill(db, write, {apply = false, limit = Infinity, page = DEFAULT_PAGE, pause = DEFAULT_PAUSE_MS, sleep = wait} = {}) {
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) throw new Error('page_invalid');
  if (!await personNameTablePresent(db)) throw new Error('person_display_name_absent');
  const report = {apply, selected: 0, programmeActors: 0, written: 0, refused: 0, oversized: [], complete: false};
  const take = async ids => {
    const chosen = ids.slice(0, Math.max(0, limit - report.selected));
    report.selected += chosen.length;
    if (apply && chosen.length) { await sleep(pause); await writePage(db, write, chosen, report); }
    return chosen.length;
  };
  const read = async (sql, params) => { await sleep(pause); return many(db, sql, params); };
  const actors = await programmeActors(read);
  for (let at = 0; at < actors.length && report.selected < limit; at += page) report.programmeActors += await take(actors.slice(at, at + page));
  const first = new Set(actors);
  let after = '';
  while (report.selected < limit) {
    const persons = (await read(PERSONS_PAGE_SQL, [after, page])).map(row => row.id);
    if (!persons.length) { report.complete = apply && !report.refused && !report.oversized.length; break; }
    after = persons.at(-1);
    const ids = (await read(MISSING_OF_SQL, [JSON.stringify(persons)])).map(row => row.id);
    await take(apply ? ids : ids.filter(id => !first.has(id)));
  }
  return report;
}

const answers = async (db, ids) => {
  const list = JSON.stringify(ids);
  const stored = new Map((await many(db, PERSON_NAME_ROWS_SQL, [list])).map(row => [row.person_id, canonicalCreditName(row, declaredLanguage)]));
  const live = new Map(canonicalCastFacts(await many(db, CANONICAL_CAST_FACTS_SQL, [list])).map(row => [row.person_id, canonicalCreditName({...row, name: null}, declaredLanguage)]));
  return ids.map(id => ({id, state: !stored.has(id) ? 'missing' : JSON.stringify(stored.get(id)) === JSON.stringify(live.get(id)) ? 'equal' : 'different'}));
};

// Reads only. A difference is read once more, because a writer may have moved the Person between the two reads.
export async function compare(db, {limit = Infinity, after = '', page = DEFAULT_PAGE, pause = DEFAULT_PAUSE_MS, sleep = wait} = {}) {
  if (!await personNameTablePresent(db)) throw new Error('person_display_name_absent');
  const report = {persons: 0, equal: 0, missing: 0, different: 0, differences: [], cursor: after, complete: false};
  while (report.persons < limit) {
    await sleep(pause);
    const ids = (await many(db, PERSONS_PAGE_SQL, [report.cursor, Math.min(page, limit - report.persons)])).map(row => row.id);
    if (!ids.length) { report.complete = true; break; }
    let found = await answers(db, ids);
    const doubted = found.filter(item => item.state === 'different').map(item => item.id);
    if (doubted.length) {
      const again = new Map((await answers(db, doubted)).map(item => [item.id, item]));
      found = found.map(item => again.get(item.id) ?? item);
    }
    for (const item of found) {
      report[item.state] += 1;
      if (item.state === 'different' && report.differences.length < 20) report.differences.push(item.id);
    }
    report.persons += ids.length;
    report.cursor = ids.at(-1);
  }
  return report;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'backfill' && command !== 'compare') throw new Error('usage');
  const out = {command, options: command === 'backfill' ? {apply: false} : {}};
  let confirm = null;
  for (let at = 0; at < rest.length; at += 1) {
    const flag = rest[at], value = rest[at + 1];
    if (command === 'backfill' && flag === '--apply') { out.options.apply = true; continue; }
    if (!value) throw new Error('usage');
    at += 1;
    if (command === 'backfill' && flag === '--confirm') confirm = value;
    else if (command === 'compare' && flag === '--after') out.options.after = value;
    else if (flag === '--limit' || flag === '--page' || flag === '--pause') {
      const number = Number(value);
      if (!Number.isInteger(number) || number < (flag === '--pause' ? 0 : 1)) throw new Error('usage');
      out.options[flag.slice(2)] = number;
    } else throw new Error('usage');
  }
  if (out.options.apply && confirm !== CONFIRMATION) throw new Error('confirm');
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {command, options} = parseArgs(process.argv.slice(2));
  const adapter = createD1Adapter({target: productionTarget(process.env), databaseId: PRODUCTION_DATABASE_ID, retries: 0});
  const described = await adapter.describe();
  if (described.uuid !== PRODUCTION_DATABASE_ID || described.name !== PRODUCTION_DATABASE_NAME) throw new Error('target_identity_mismatch');
  const write = statements => adapter.executeRendered(statements.map(([sql, params]) => renderSql(sql, params) + ';'));
  console.log(JSON.stringify(command === 'compare' ? await compare(adapter, options) : await backfill(adapter, write, options), null, 1));
}
