// AIR-982 S3 (ADR 0270 decision 3, slice S3): the READ-ONLY reconciler / backfill PLANNER of the derived Person search index. It mirrors the Film index reconciler of ADR 0243 (bounded,
// resumable, dry-run first, a parity report). It executes nothing: its only importer is the owner-only operator (src/person-search-index-operator.js), which runs on an explicit MCP call. It issues SELECT
// statements only and returns the statements a future, separately authorized execution would run; it never writes a unit, never writes the readiness marker and never opens a transaction.
// EXECUTION (schema apply, backfill run, marker open) is a production write that needs its own operation-specific owner GO (ADR 0270 decision 9); see docs/runbooks/person-search-index-backfill.md.
//
// What it computes. For every Person row, in `person.id` order, the EXPECTED unit is rebuilt from the AUTHORITY (the stored name image read through the CURRENT `person_record` membership,
// exactly as the S7 reader and the S2 writers read it, `readPersonSearchWorld`; never a legacy cache and never the stored index) and compared, as a whole, with the stored unit (term rows and
// sort row; a missing, stale or extra row is a difference). Independently of any other projection, so a Person with correct state but a missing or stale unit is planned:
//   exact        the stored unit equals the expected unit                                   -> no action
//   missing      a Person with members and no stored row                                    -> action `build`
//   stale        a Person with members and a stored unit that differs (missing/extra/changed rows) -> action `repair`
//   extra        a Person WITHOUT members (a retired merge source, a redirect source) that still holds rows -> action `delete` (such a Person must never be a result)
//   retired      a Person without members and without rows (correct: it holds no unit)       -> no action
//   unavailable  the unit cannot be planned (typed code, listed, never skipped silently)
// An unnamed Person with at least one member holds a unit (the `unnamed = 1` sort row), so it is `exact` or `missing`, never `retired`.
//
// Bounded and resumable: one call examines at most `limit` Persons (default 20, maximum 50) strictly after the `after` cursor and issues a fixed number of queries (reported as `d1Queries`);
// the cursor is the last examined Person id, so an interrupted run resumes from the last recorded cursor and a re-run over the same data is byte for byte the same plan. A second dimension,
// the stray walk (`planPersonSearchStrayPage`), keysets over the index tables' own `person_id` and finds rows whose Person no longer exists.
// Batches: the actions of a page are packed, in id order and never splitting a unit, into batches that stay inside the repository's whole-set reference (950 statements, 1 000 000 bytes). Those are
// PROJECT references, not provider limits (ADR 0243 precedent): a single unit that alone exceeds them forms its own batch flagged `overReference`; a unit that exceeds a PROVIDER limit (100 bound
// parameters, 100 000 SQL bytes, 2 000 000 bytes per string or row) is `unavailable` (`person_search_unit_unplannable`). The planned statements carry the S2 input fence, so a unit planned from a
// stale read rolls its whole batch back instead of being written.
// The readiness marker. `readPersonSearchMarker` reads it; nothing here writes it. `evaluatePersonSearchActivationGate` judges an aggregate of pages: only a parity report that is complete from the
// first key to the last, pin-stable, free of missing/stale/extra/unavailable/stray units and with the schema present and the Person authority canonical may justify opening the marker, and the
// opening itself is a separate explicit operation (the runbook), never a side effect of planning.
import {failed, many, one} from './film-person-authority.js';
import {buildPersonSearchRows} from './domain/person-search-index.js';
import {personSearchIndexSchemaState, personSearchInputsOf, planPersonSearchUnit, readPersonSearchWorld} from './person-search-index-writer.js';
import {fenced} from './canonical-mutations.js';

export const PERSON_SEARCH_RECONCILE_OPERATION = 'person_search_backfill_plan';
export const PERSON_SEARCH_EXAMINE_DEFAULT = 20;
export const PERSON_SEARCH_EXAMINE_MAX = 50;
// The repository's whole-set references (ADR 0243 precedent, docs/reference/domain/film-search.md), NOT provider limits.
export const PERSON_SEARCH_BATCH_STATEMENT_REFERENCE = 950;
export const PERSON_SEARCH_BATCH_BYTE_REFERENCE = 1000000;
export const PERSON_SEARCH_PROVIDER_LIMITS = Object.freeze({boundParameters: 100, sqlBytes: 100000, stringBytes: 2000000, rowBytes: 2000000});
export const PERSON_SEARCH_IDS_MAX = 200;

const PINS_SQL = "SELECT (SELECT COUNT(*) FROM person) AS persons,(SELECT COUNT(*) FROM person_record) AS records,(SELECT COALESCE(SUM(revision),0) FROM canonical_revision WHERE kind='person') AS revisions,(SELECT mode FROM canonical_person_authority WHERE id=1) AS authority_mode,(SELECT generation FROM canonical_person_authority WHERE id=1) AS authority_generation";
const MARKER_SQL = 'SELECT state FROM person_search_state WHERE id=1';
const TERMS_SQL = 'SELECT person_id,kind,term,name_id,src_mask FROM person_search_term INDEXED BY person_search_term_by_person WHERE person_id IN (SELECT value FROM json_each(?)) ORDER BY person_id,kind,name_id,term';
const SORTS_SQL = 'SELECT person_id,sort_key,unnamed,indexed_partial FROM person_search_sort WHERE person_id IN (SELECT value FROM json_each(?))';

const termKey = row => [row.kind, row.term, Number(row.name_id ?? row.nameId), Number(row.src_mask ?? row.srcMask)].join('\u0000');
const sorted = list => [...list].sort();
const bump = (record, key) => { record[key] = (record[key] || 0) + 1; };
const cursorOf = value => (value === undefined || value === null ? '' : String(value));
const limitOf = limit => {
  if (limit === undefined) return PERSON_SEARCH_EXAMINE_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > PERSON_SEARCH_EXAMINE_MAX) throw failed('person_search_reconcile_invalid');
  return limit;
};

// Read only. The readiness marker of the derived family: 'absent' (no table or no row), 'closed' or 'open'. Nothing in this module writes it.
export async function readPersonSearchMarker(db) {
  try {
    const row = await one(db, MARKER_SQL);
    return row && (row.state === 'closed' || row.state === 'open') ? row.state : 'absent';
  } catch (error) {
    if (/no such table/i.test(String(error?.message))) return 'absent';
    throw error;
  }
}

// Read only. The pins that must be identical across the pages of one parity pass: the Person and record counts, the sum of the Person revisions (every canonical Person write bumps one), the Person
// authority mode and generation and the marker. A moved pin is not a failure of a page; it makes the aggregate unstable and fails the gate.
export async function readPersonSearchPins(db) {
  const row = await one(db, PINS_SQL);
  return {persons: Number(row?.persons ?? 0), records: Number(row?.records ?? 0), revisions: Number(row?.revisions ?? 0), authorityMode: row?.authority_mode ?? null, authorityGeneration: row?.authority_generation === null || row?.authority_generation === undefined ? null : Number(row.authority_generation), marker: await readPersonSearchMarker(db)};
}
const pinsEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// PURE. The exact comparison of one expected unit with the stored one: how many expected rows are missing, how many stored rows are extra, and whether the sort row differs.
export function diffPersonSearchUnit(want, storedTerms, storedSort) {
  const wanted = new Map(want.terms.map(row => [termKey(row), 0]));
  const have = new Map();
  for (const row of storedTerms) have.set(termKey(row), (have.get(termKey(row)) || 0) + 1);
  let missing = 0, extra = 0;
  for (const key of wanted.keys()) if (!have.has(key)) missing += 1;
  for (const [key, n] of have) if (!wanted.has(key)) extra += n; else if (n > 1) extra += n - 1;
  const sortDiffers = !storedSort || storedSort.sort_key !== want.sort.sortKey || Number(storedSort.unnamed) !== want.sort.unnamed || Number(storedSort.indexed_partial) !== want.sort.indexedPartial;
  return {missing, extra, sortDiffers, exact: !missing && !extra && !sortDiffers};
}

// PURE. Greedy packing of the planned actions into batches inside the whole-set references. Order is preserved, a unit is never split, an over-reference unit stands alone and is flagged.
export function packPersonSearchBatches(actions, {statementReference = PERSON_SEARCH_BATCH_STATEMENT_REFERENCE, byteReference = PERSON_SEARCH_BATCH_BYTE_REFERENCE} = {}) {
  const batches = [];
  let current = null;
  for (const action of actions) {
    const fits = current && current.statements + action.measure.statements <= statementReference && current.bytes + action.measure.bytes <= byteReference;
    if (!fits) {
      current = {personIds: [], actions: [], statements: 0, bytes: 0, maxStatementBytes: 0, maxBoundStringBytes: 0, maxRowBytes: 0, overReference: false, statementList: []};
      batches.push(current);
    }
    current.personIds.push(action.personId);
    current.actions.push(action.action);
    current.statements += action.measure.statements;
    current.bytes += action.measure.bytes;
    current.maxStatementBytes = Math.max(current.maxStatementBytes, action.measure.maxStatementBytes);
    current.maxBoundStringBytes = Math.max(current.maxBoundStringBytes, action.measure.maxStringBytes);
    current.maxRowBytes = Math.max(current.maxRowBytes, action.measure.maxRowBytes);
    if (action.statements) current.statementList.push(...action.statements);
  }
  for (const batch of batches) {
    batch.overReference = batch.statements > statementReference || batch.bytes > byteReference;
    if (!batch.statementList.length) delete batch.statementList;
  }
  return batches;
}

const encoder = new TextEncoder();
const bytes = text => encoder.encode(text).length;
const valueBytes = value => (typeof value === 'string' ? bytes(value) : value === null || value === undefined ? 0 : 8);
// PURE. What a statement list costs against the provider limits, measured like the Film measurement (`measureStatements`, which this module does not import: the Film index is not read from here):
// statement count, encoded bytes (SQL text plus bound values), the largest statement, the largest bound string and the largest encoded row (all columns of one row).
export function measurePersonSearchStatements(statements) {
  let total = 0, maxStatement = 0, maxString = 0, maxRow = 0;
  for (const {sql, params} of statements) {
    const sqlSize = bytes(sql);
    let bound = 0;
    for (const value of params) {
      bound += bytes(value === null || value === undefined ? 'null' : String(value)) + 2;
      if (typeof value === 'string') maxString = Math.max(maxString, bytes(value));
    }
    total += sqlSize + bound;
    maxStatement = Math.max(maxStatement, sqlSize + bound);
    const width = sql.includes('(kind, term, person_id') ? 5 : sql.includes('(person_id, sort_key') ? 4 : params.length || 1;
    for (let start = 0; start < params.length; start += width) maxRow = Math.max(maxRow, params.slice(start, start + width).reduce((sum, value) => sum + valueBytes(value), 0));
  }
  return {statements: statements.length, bytes: total, maxStatementBytes: maxStatement, maxStringBytes: maxString, maxRowBytes: maxRow};
}
const asObjects = statements => statements.map(([sql, params]) => ({sql, params}));

// Read only. ONE bounded page of the backfill plan: at most `limit` Persons after `after`, planned (never executed). `withStatements` adds the exact statements of every batch (for the future
// execution step and for the tests that apply them to a scratch database); the default dry run reports counts, bytes and ids only, never a name or a term. `assertSql` is the fence builder of the
// writers (the canonical fenced assert by default).
// `globalPins` reads the whole-table pins before and after the page, for a caller that aggregates pages itself (aggregatePersonSearchParity). They count every Person, record and Person revision, so the
// operator never asks for them: a page without them costs rows in proportion to the page, not to the catalog.
// `range` ({from, to}: from inclusive, to exclusive) replaces the `after` cursor for the operator's parity walk, which pins each range by its own fingerprint: no global pins are read then.
export async function planPersonSearchBackfillPage(db, {after, limit, range = null, withStatements = false, globalPins = false, assertSql = fenced.assertSql} = {}) {
  const size = limitOf(limit);
  const startCursor = cursorOf(after);
  const out = {operation: PERSON_SEARCH_RECONCILE_OPERATION, dryRun: true, wrote: 0, schemaState: 'unread', marker: 'unread', fromStart: startCursor === '', startedAfter: startCursor, cursor: startCursor, reachedEnd: false, failure: null,
    examined: 0, exact: 0, missing: 0, stale: 0, extra: 0, retired: 0, retiredWithoutRedirect: 0, unavailable: 0, indexedPartial: 0, missingRows: 0, extraRows: 0, sortDiffers: 0,
    ids: {missing: [], stale: [], extra: [], unavailable: []}, idsTruncated: false, unavailableByCode: {}, actions: [], batches: [], overReferenceBatches: 0, d1Queries: 0, pins: {start: null, end: null}, pinsStable: null};
  const q = {n: 0};
  const raw = db;
  db = {prepare: sql => { q.n += 1; return raw.prepare(sql); }};
  const read = (sql, params) => many(db, sql, params);
  const push = (list, id) => { if (out.ids[list].length < PERSON_SEARCH_IDS_MAX) out.ids[list].push(id); else out.idsTruncated = true; };
  out.schemaState = await personSearchIndexSchemaState(db);
  if (out.schemaState === 'inconsistent') throw failed('person_search_index_schema_inconsistent');
  if (globalPins) out.pins.start = await readPersonSearchPins(db);
  out.marker = globalPins ? out.pins.start.marker : range ? 'unread' : await readPersonSearchMarker(db);
  if (out.schemaState !== 'present') {
    // A genuinely absent schema: nothing to plan, nothing examined, never a claim of zero differences.
    out.d1Queries = q.n;
    out.pins.end = out.pins.start;
    out.pinsStable = globalPins ? true : null;
    return out;
  }
  const columns = 'SELECT id, EXISTS (SELECT 1 FROM person_redirect r WHERE r.from_id=person.id) AS redirected FROM person WHERE ';
  const page = range ? await read(columns + 'id>=? AND id<? ORDER BY id LIMIT ?', [range.from, range.to, size]) : await read(columns + 'id>? ORDER BY id LIMIT ?', [startCursor, size + 1]);
  const redirected = new Set(page.filter(row => Number(row.redirected) === 1).map(row => row.id));
  const ids = page.slice(0, size).map(row => row.id);
  out.reachedEnd = page.length <= size;
  if (ids.length) {
    const list = JSON.stringify(ids);
    const [world, terms, sorts] = await Promise.all([readPersonSearchWorld(db, ids), read(TERMS_SQL, [list]), read(SORTS_SQL, [list])]);
    const termsOf = new Map(), sortOf = new Map();
    for (const row of terms) { if (!termsOf.has(row.person_id)) termsOf.set(row.person_id, []); termsOf.get(row.person_id).push(row); }
    for (const row of sorts) sortOf.set(row.person_id, row);
    const planned = [];
    for (const id of ids) {
      out.examined += 1;
      out.cursor = id;
      const image = world.imageOf(id), have = termsOf.get(id) || [], sort = sortOf.get(id) || null;
      // A Person without a record and without a redirect was never admitted (not a merge source): it would be unsearchable behind a clean report, so it is counted and blocks the gate.
      if (!image.members.length && !redirected.has(id)) out.retiredWithoutRedirect += 1;
      if (!image.members.length) {
        if (!have.length && !sort) { out.retired += 1; continue; }
        out.extra += 1;
        push('extra', id);
        out.extraRows += have.length;
        planned.push({personId: id, action: 'delete', image, rows: {missing: 0, extra: have.length, sort: 0}});
        continue;
      }
      let want;
      try { want = buildPersonSearchRows(personSearchInputsOf(image)); } catch (error) {
        out.unavailable += 1; bump(out.unavailableByCode, error?.code || error?.message || 'person_search_unit_unbuildable'); push('unavailable', id); continue;
      }
      if (want.sort.indexedPartial) out.indexedPartial += 1;
      const diff = diffPersonSearchUnit(want, have, sort);
      if (diff.exact) { out.exact += 1; continue; }
      out.missingRows += diff.missing; out.extraRows += diff.extra; if (diff.sortDiffers) out.sortDiffers += 1;
      const missing = !have.length && !sort;
      out[missing ? 'missing' : 'stale'] += 1;
      push(missing ? 'missing' : 'stale', id);
      planned.push({personId: id, action: missing ? 'build' : 'repair', image, rows: {missing: diff.missing, extra: diff.extra, sort: diff.sortDiffers ? 1 : 0}});
    }
    for (const item of planned) {
      let statements;
      try { statements = planPersonSearchUnit(item.image, assertSql).statements; } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        const code = 'person_search_unit_unplannable';
        out.unavailable += 1; bump(out.unavailableByCode, code); push('unavailable', item.personId);
        // an unplannable unit is reported once, as unavailable: it leaves the repair counts it was provisionally given
        out[item.action === 'delete' ? 'extra' : item.action === 'build' ? 'missing' : 'stale'] -= 1;
        out.missingRows -= item.rows.missing; out.extraRows -= item.rows.extra; out.sortDiffers -= item.rows.sort;
        continue;
      }
      const measure = measurePersonSearchStatements(asObjects(statements));
      out.actions.push({personId: item.personId, action: item.action, ...(withStatements ? {statements: asObjects(statements)} : {}), measure});
    }
    out.batches = packPersonSearchBatches(out.actions);
    out.overReferenceBatches = out.batches.filter(batch => batch.overReference).length;
    if (!withStatements) out.actions = out.actions.map(({statements, ...rest}) => rest);
  }
  if (globalPins) {
    out.pins.end = await readPersonSearchPins(db);
    out.pinsStable = pinsEqual(out.pins.start, out.pins.end);
  }
  out.d1Queries = q.n;
  return out;
}

// Read only. The stray dimension: keyset pages over the index tables' own `person_id` key for rows whose Person row no longer exists (unreachable from the Person walk). `strayAfter` is the cursor.
export async function planPersonSearchStrayPage(db, {after, limit} = {}) {
  const size = limitOf(limit);
  const startCursor = cursorOf(after);
  const state = await personSearchIndexSchemaState(db);
  if (state === 'inconsistent') throw failed('person_search_index_schema_inconsistent');
  const out = {operation: PERSON_SEARCH_RECONCILE_OPERATION + '_stray', dryRun: true, wrote: 0, schemaState: state, fromStart: startCursor === '', startedAfter: startCursor, cursor: startCursor, reachedEnd: false, examined: 0, strays: 0, ids: [], idsTruncated: false};
  if (state !== 'present') return out;
  const rows = await many(db, 'SELECT person_id FROM (SELECT person_id FROM person_search_sort UNION SELECT person_id FROM person_search_term INDEXED BY person_search_term_by_person) WHERE person_id>? ORDER BY person_id LIMIT ?', [startCursor, size + 1]);
  const ids = rows.slice(0, size).map(row => row.person_id);
  out.reachedEnd = rows.length <= size;
  if (ids.length) {
    const present = new Set((await many(db, 'SELECT id FROM person WHERE id IN (SELECT value FROM json_each(?))', [JSON.stringify(ids)])).map(row => row.id));
    for (const id of ids) if (!present.has(id)) { out.strays += 1; if (out.ids.length < PERSON_SEARCH_IDS_MAX) out.ids.push(id); else out.idsTruncated = true; }
    out.examined = ids.length;
    out.cursor = ids.at(-1);
  }
  return out;
}

// PURE. The aggregate of a full pass: the Person pages and the stray pages, in the order walked. Complete only when each dimension starts at the first key, is CONTIGUOUS (each page starts where the
// previous ended), reaches its end and every page and the whole pass saw identical pins.
export function aggregatePersonSearchParity({pages = [], strayPages = []} = {}) {
  const walk = list => {
    let at = '', contiguous = list.length > 0;
    for (const page of list) { if (page.startedAfter !== at) contiguous = false; at = page.cursor; }
    return {complete: contiguous && list[0].startedAfter === '' && list.at(-1).reachedEnd === true, contiguous};
  };
  const sum = key => pages.reduce((n, page) => n + page[key], 0);
  const persons = pages.length ? walk(pages) : {complete: false, contiguous: false};
  const strays = strayPages.length ? walk(strayPages) : {complete: false, contiguous: false};
  const pins = pages.flatMap(page => [page.pins.start, page.pins.end]);
  const pinsStable = pins.length > 0 && pins.every(pin => pin) && pins.every(pin => pinsEqual(pin, pins[0])) && pages.every(page => page.pinsStable);
  return {
    schemaState: pages.length && pages.every(page => page.schemaState === 'present') ? 'present' : pages[0]?.schemaState ?? 'unread',
    personsComplete: persons.complete, straysComplete: strays.complete, pinsStable, pins: pins[0] ?? null,
    examined: sum('examined'), exact: sum('exact'), missing: sum('missing'), stale: sum('stale'), extra: sum('extra'), retired: sum('retired'), retiredWithoutRedirect: sum('retiredWithoutRedirect'), unavailable: sum('unavailable'), indexedPartial: sum('indexedPartial'),
    strays: strayPages.reduce((n, page) => n + page.strays, 0), failures: pages.filter(page => page.failure).length,
  };
}

// PURE. The activation gate (ADR 0270 decision 3: "a report with a skipped range fails the activation gate"). It reports every reason that blocks; `ok` is true only with none. It never opens the
// marker: opening is the explicit, owner-authorized operation of the runbook.
export function evaluatePersonSearchActivationGate(aggregate) {
  const reasons = [];
  if (!aggregate || aggregate.schemaState !== 'present') reasons.push('schema_not_present');
  if (!aggregate?.personsComplete) reasons.push('person_walk_incomplete');
  if (!aggregate?.straysComplete) reasons.push('stray_walk_incomplete');
  if (!aggregate?.pinsStable) reasons.push('pins_moved');
  if (aggregate?.pins?.authorityMode !== 'canonical') reasons.push('person_authority_not_canonical');
  for (const key of ['missing', 'stale', 'extra', 'unavailable', 'retiredWithoutRedirect', 'strays', 'failures']) if (aggregate?.[key]) reasons.push(key);
  return {ok: reasons.length === 0, reasons};
}
