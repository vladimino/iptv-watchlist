// ADR 0334 decisions 9 and 10 (AIR-1319): the backfill of person_display_name and its one comparison with the live derivation. NOT RUN.
// `backfill` is a dry run (reads only) unless --apply --confirm apply-person-display-name-backfill. `compare` only reads.
// Never run by a deploy or a schedule; a production run is a separate owner operation approval (docs/runbooks/person-display-name.md).
// The backfill writes only the name row, under the writer seam's own input fence, for every Person with a member record and without a current row, programme actors first.
// A repeat resumes by itself: a Person with a current row is not written again. A page a concurrent writer moves is read once more and otherwise left for the next run.
// The selection is read in bounded, indexed pieces with a pause between them (one statement over every published row overloaded D1, 31 December 2026):
// the current published generation in pages of show rows, its actors a few Films at a time, then every member record in Person pages.
// D1 is shared with user page reads and refuses a request when overloaded: a refused read is repeated after a growing wait (RETRY_DELAYS_MS), and so is a write
// that D1 refused as a statement, which wrote nothing. A write with an unknown outcome (HTTP 429 included) is never repeated and stops the run. Progress goes to stderr.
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
export const DEFAULT_PAUSE_MS = 1000;
export const RETRY_DELAYS_MS = [15000, 30000, 60000, 120000, 240000];
export const PROGRESS_EVERY = 10;
const MISSING = person => 'NOT EXISTS (SELECT 1 FROM person_display_name n WHERE n.person_id=' + person + ' AND n.rules_version=' + PERSON_NAME_RULES_VERSION + ')';
export const CURRENT_GENERATION_SQL = 'SELECT programme_run_id AS run FROM published_epg_authority WHERE id=1 AND programme_run_id IS NOT NULL';
export const SHOW_PAGE_SQL = 'SELECT s.canonical_film_id AS film, s.start_ms AS start, s.rowid AS at FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE s.programme_run_id=? AND (s.start_ms, s.rowid)>(?, ?) ORDER BY s.start_ms, s.rowid LIMIT ?';
export const FILM_ACTORS_SQL = "SELECT DISTINCT r.person_id AS id FROM json_each(?) f CROSS JOIN film_person_credit_record c ON c.film_id=f.value AND c.role='actor' CROSS JOIN person_record r ON r.record_id=c.record_id WHERE " + MISSING('r.person_id');
export const MISSING_OF_SQL = 'SELECT j.value AS id FROM json_each(?) j WHERE ' + MISSING('j.value') + ' ORDER BY j.value';
export const PERSONS_PAGE_SQL = 'SELECT DISTINCT person_id AS id FROM person_record WHERE person_id>? ORDER BY person_id LIMIT ?';

const bytes = ([sql, params]) => new TextEncoder().encode(renderSql(sql, params)).length;

const overloaded = error => error?.details?.status === 429 || /overloaded|too many requests|queued for too long/i.test(String(error?.message ?? ''));
// Only a refused statement is known to have written nothing (the adapter books a transient status on a write as write_uncertain).
const nothingWritten = error => !error?.kind || error.kind === 'statement';

async function backOff(error, attempt, {sleep, log}, what) {
  const delay = RETRY_DELAYS_MS[attempt];
  log(what + ' refused by an overloaded D1; retry ' + (attempt + 1) + ' of ' + RETRY_DELAYS_MS.length + ' in ' + delay / 1000 + ' s');
  await sleep(delay);
}

// A read changes nothing, so an overload refusal of it is always safe to repeat.
export async function gently(read, run) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await read(); } catch (error) {
      if (!overloaded(error) || attempt >= RETRY_DELAYS_MS.length) throw error;
      await backOff(error, attempt, run, 'read');
    }
  }
}

// One page: the input fence of every Person and the one row write, in one atomic batch. A page whose statement is too large is halved.
async function writePage(db, write, ids, report, run, retry = true, attempt = 0) {
  const world = await gently(() => readPersonSearchWorld(db, ids), run);
  const images = ids.filter(id => world.membersOf(id).length).map(id => world.imageOf(id));
  if (!images.length) return;
  const statements = [...images.flatMap(image => planPersonSearchInputFence(image, fenced.assertSql)), planPersonNameWrite(images)];
  // A page above the statement or batch bound is halved; the adapter refuses such a batch before it sends it.
  const split = async () => {
    if (images.length === 1) { report.oversized.push(images[0].personId); return; }
    const half = Math.ceil(ids.length / 2);
    await writePage(db, write, ids.slice(0, half), report, run);
    await writePage(db, write, ids.slice(half), report, run);
  };
  if (statements.some(statement => bytes(statement) > MAX_STATEMENT_BYTES)) return split();
  try { await write(statements); } catch (error) {
    if (error?.kind === 'batch_too_large') return split();
    // Any failure that does not prove nothing was written has an unknown outcome and stops the run.
    if (!nothingWritten(error)) throw error;
    // The page is read again, so the repeated write carries a fresh fence.
    if (overloaded(error)) {
      if (attempt >= RETRY_DELAYS_MS.length) throw error;
      await backOff(error, attempt, run, 'write');
      return writePage(db, write, ids, report, run, retry, attempt + 1);
    }
    if (retry) return writePage(db, write, ids, report, run, false, attempt);
    report.refused += images.length;
    return;
  }
  report.written += images.length;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// The member records with an actor credit in a Film of the current published generation and without a current row, in Person order.
async function programmeActors(read, log) {
  const run = (await read(CURRENT_GENERATION_SQL, []))[0]?.run;
  if (!run) return [];
  const films = new Set();
  let cursor = [Number.MIN_SAFE_INTEGER, 0];
  for (let piece = 1; ; piece += 1) {
    const shows = await read(SHOW_PAGE_SQL, [run, ...cursor, SHOW_PAGE]);
    for (const show of shows) if (show.film !== null) films.add(show.film);
    if (piece % PROGRESS_EVERY === 0 || shows.length < SHOW_PAGE) log('show pages ' + piece + ', films ' + films.size);
    if (shows.length < SHOW_PAGE) break;
    cursor = [shows.at(-1).start, shows.at(-1).at];
  }
  const ids = [...films].sort(), actors = new Set();
  for (let at = 0; at < ids.length; at += FILM_CHUNK) {
    for (const row of await read(FILM_ACTORS_SQL, [JSON.stringify(ids.slice(at, at + FILM_CHUNK))])) actors.add(row.id);
    const done = Math.min(at + FILM_CHUNK, ids.length);
    if ((at / FILM_CHUNK + 1) % PROGRESS_EVERY === 0 || done === ids.length) log('actors of films ' + done + ' of ' + ids.length + ', without a current row ' + actors.size);
  }
  return [...actors].sort();
}

// `db` answers many(); `write(statements)` runs [sql, params] pairs in one atomic batch.
export async function backfill(db, write, {apply = false, limit = Infinity, page = DEFAULT_PAGE, pause = DEFAULT_PAUSE_MS, sleep = wait, log = () => {}} = {}) {
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) throw new Error('page_invalid');
  const run = {sleep, log};
  if (!await gently(() => personNameTablePresent(db), run)) throw new Error('person_display_name_absent');
  const report = {apply, selected: 0, programmeActors: 0, written: 0, refused: 0, oversized: [], complete: false};
  const take = async ids => {
    const chosen = ids.slice(0, Math.max(0, limit - report.selected));
    report.selected += chosen.length;
    if (apply && chosen.length) { await sleep(pause); await writePage(db, write, chosen, report, run); }
    return chosen.length;
  };
  const read = async (sql, params) => { await sleep(pause); return gently(() => many(db, sql, params), run); };
  const actors = await programmeActors(read, log);
  const progress = () => log('selected ' + report.selected + ', written ' + report.written + ', refused ' + report.refused + ', oversized ' + report.oversized.length);
  for (let at = 0; at < actors.length && report.selected < limit; at += page) {
    report.programmeActors += await take(actors.slice(at, at + page));
    if ((at / page + 1) % PROGRESS_EVERY === 0 || at + page >= actors.length) progress();
  }
  const first = new Set(actors);
  let after = '';
  for (let piece = 1; report.selected < limit; piece += 1) {
    const persons = (await read(PERSONS_PAGE_SQL, [after, page])).map(row => row.id);
    if (!persons.length) { report.complete = apply && !report.refused && !report.oversized.length; break; }
    after = persons.at(-1);
    const ids = (await read(MISSING_OF_SQL, [JSON.stringify(persons)])).map(row => row.id);
    await take(apply ? ids : ids.filter(id => !first.has(id)));
    if (piece % PROGRESS_EVERY === 0) progress();
  }
  progress();
  return report;
}

const answers = async (db, ids, run) => {
  const list = JSON.stringify(ids);
  const read = sql => gently(() => many(db, sql, [list]), run);
  const stored = new Map((await read(PERSON_NAME_ROWS_SQL)).map(row => [row.person_id, canonicalCreditName(row, declaredLanguage)]));
  const live = new Map(canonicalCastFacts(await read(CANONICAL_CAST_FACTS_SQL)).map(row => [row.person_id, canonicalCreditName({...row, name: null}, declaredLanguage)]));
  return ids.map(id => ({id, state: !stored.has(id) ? 'missing' : JSON.stringify(stored.get(id)) === JSON.stringify(live.get(id)) ? 'equal' : 'different'}));
};

// Reads only. A difference is read once more, because a writer may have moved the Person between the two reads.
export async function compare(db, {limit = Infinity, after = '', page = DEFAULT_PAGE, pause = DEFAULT_PAUSE_MS, sleep = wait, log = () => {}} = {}) {
  const run = {sleep, log};
  if (!await gently(() => personNameTablePresent(db), run)) throw new Error('person_display_name_absent');
  const report = {persons: 0, equal: 0, missing: 0, different: 0, differences: [], cursor: after, complete: false};
  for (let piece = 1; report.persons < limit; piece += 1) {
    await sleep(pause);
    const ids = (await gently(() => many(db, PERSONS_PAGE_SQL, [report.cursor, Math.min(page, limit - report.persons)]), run)).map(row => row.id);
    if (!ids.length) { report.complete = true; break; }
    let found = await answers(db, ids, run);
    const doubted = found.filter(item => item.state === 'different').map(item => item.id);
    if (doubted.length) {
      const again = new Map((await answers(db, doubted, run)).map(item => [item.id, item]));
      found = found.map(item => again.get(item.id) ?? item);
    }
    for (const item of found) {
      report[item.state] += 1;
      if (item.state === 'different' && report.differences.length < 20) report.differences.push(item.id);
    }
    report.persons += ids.length;
    report.cursor = ids.at(-1);
    // The cursor is what --after takes, so a stopped comparison can be continued.
    if (piece % PROGRESS_EVERY === 0) log('compared ' + report.persons + ', different ' + report.different + ', missing ' + report.missing + ', cursor ' + report.cursor);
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
  const run = {sleep: wait, log: line => console.error(new Date().toISOString() + ' ' + line)};
  Object.assign(options, run);
  const described = await gently(() => adapter.describe(), run);
  if (described.uuid !== PRODUCTION_DATABASE_ID || described.name !== PRODUCTION_DATABASE_NAME) throw new Error('target_identity_mismatch');
  const write = statements => adapter.executeRendered(statements.map(([sql, params]) => renderSql(sql, params) + ';'));
  console.log(JSON.stringify(command === 'compare' ? await compare(adapter, options) : await backfill(adapter, write, options), null, 1));
}
