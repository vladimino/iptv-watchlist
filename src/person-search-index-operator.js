// AIR-982 (ADR 0270 decisions 3 and 9): the owner-only operator that runs steps 2 to 5 of docs/runbooks/person-search-index-backfill.md on the S3 planner. One handler behind the owner-only MCP tool
// `person_search_index_operator`. INERT without a call: no cron, Workflow, Scheduled Task or route reaches it. It adds no planning rule and no unit SQL of its own: pages, verdicts, batches, the S2 input
// fence and the activation gate are those of src/person-search-index-reconciler.js. Answers carry counts and an opaque cursor, never a name, a term or a Person id.
//   status       read only. Schema state, marker, Person authority and the `expect` pins.
//   dry_run      read only. At most `pages` pages of at most `limit` Persons after `after`.
//   apply        confirmGo, requestId, the expect pins. Each planned batch is ONE D1 batch that asserts the authority generation and the schema version first; the page is then planned again as the readback,
//                and the cursor advances only over a page whose readback finds nothing left. A repeat of a settled page plans nothing.
//   parity       one full pass over the Persons and then the strays, continued over several calls. The position and the counts are held in a private R2 checkpoint written only here: the caller passes the
//                passId and never a cursor or a count, so no call can skip a range or supply a result. A pin that moves ends the pass.
//   open_marker  confirmGo, requestId, the expect pins and the passId of a complete clean pass, at most 60 minutes old, with the pins unchanged. The pins are asserted again inside the batch that opens.
// Rollback (manual, documented in the runbook): UPDATE person_search_state SET state='closed' WHERE id=1.
import {one} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {personSearchIndexSchemaState} from './person-search-index-writer.js';
import {aggregatePersonSearchParity, evaluatePersonSearchActivationGate, planPersonSearchBackfillPage, planPersonSearchStrayPage, readPersonSearchMarker, readPersonSearchPins} from './person-search-index-reconciler.js';

export const PERSON_SEARCH_OPERATOR_MODES = Object.freeze(['status', 'dry_run', 'apply', 'parity', 'open_marker']);
export const PERSON_SEARCH_OPERATOR_PAGES_MAX = 20;
export const PERSON_SEARCH_PASS_PREFIX = 'person-search-backfill/air-982/';
export const PERSON_SEARCH_PASS_MAX_AGE_MS = 60 * 60 * 1000;
const ARGS = Object.freeze({
  status: [],
  dry_run: ['after', 'limit', 'pages'],
  apply: ['after', 'limit', 'pages', 'confirmGo', 'requestId', 'expectedAuthorityGeneration', 'expectedSchemaVersion', 'acceptOverReference'],
  parity: ['passId', 'limit', 'pages'],
  open_marker: ['passId', 'confirmGo', 'requestId', 'expectedAuthorityGeneration', 'expectedSchemaVersion'],
});
const COUNTS = ['examined', 'exact', 'missing', 'stale', 'extra', 'retired', 'unavailable', 'indexedPartial'];
const DRY_COUNTS = [...COUNTS, 'missingRows', 'extraRows', 'sortDiffers', 'overReferenceBatches', 'd1Queries'];

const reply = (status, body) => ({status, body});
const refuse = (status, mode, reason, extra = {}) => reply(status, {ok: false, mode, reason, ...extra});
const zero = keys => Object.fromEntries(keys.map(key => [key, 0]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The cursor is a Person id, which can spell a name: it leaves the Worker encoded.
export function encodePersonSearchBackfillCursor(id) {
  return id ? btoa(String.fromCharCode(...new TextEncoder().encode(id))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : '';
}
function decodeCursor(value) {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || value.length > 800 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const id = new TextDecoder('utf-8', {fatal: true}).decode(Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
    return id.startsWith('person:') ? id : null;
  } catch { return null; }
}

async function readContext(db) {
  const schemaState = await personSearchIndexSchemaState(db);
  const authority = await one(db, 'SELECT mode,generation FROM canonical_person_authority WHERE id=1');
  const schema = await one(db, 'SELECT version FROM schema_contract WHERE id=1');
  return {schemaState, marker: await readPersonSearchMarker(db), authorityMode: authority?.mode ?? null, authorityGeneration: authority ? Number(authority.generation) : null, schemaVersion: schema ? Number(schema.version) : null};
}
const expectOf = context => (context.authorityGeneration === null || context.schemaVersion === null ? null : {expectedAuthorityGeneration: context.authorityGeneration, expectedSchemaVersion: context.schemaVersion});

// The refusal every index-touching mode shares: an absent or partial schema is typed and nothing is examined.
function schemaRefusal(context) {
  if (context.schemaState === 'absent') return 'index_schema_absent';
  if (context.schemaState !== 'present') return 'index_schema_inconsistent';
  return null;
}
function writeRefusal(context, args) {
  if (args.confirmGo !== true) return 'confirm_required';
  if (typeof args.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(args.requestId)) return 'invalid_request_id';
  if (!Number.isInteger(args.expectedAuthorityGeneration) || !Number.isInteger(args.expectedSchemaVersion)) return 'expect_pins_required';
  const schema = schemaRefusal(context);
  if (schema) return schema;
  if (context.authorityMode !== 'canonical') return 'person_authority_not_canonical';
  if (context.authorityGeneration !== args.expectedAuthorityGeneration) return 'authority_generation_moved';
  if (context.schemaVersion !== args.expectedSchemaVersion) return 'schema_version_moved';
  return null;
}
// The two assertions that head every write batch of this operator: a generation or schema that moved after the pins were read rolls the whole batch back.
const pinStatements = (db, args) => [
  db.prepare(fenced.assertSql("EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND mode='canonical' AND generation=?)")).bind(args.expectedAuthorityGeneration),
  db.prepare(fenced.assertSql('EXISTS (SELECT 1 FROM schema_contract WHERE id=1 AND version=?)')).bind(args.expectedSchemaVersion),
];
const log = (fields) => { try { console.log(JSON.stringify({event: 'person_search_index_operator', ...fields})); } catch { /* logging never changes an outcome */ } };

function addPage(totals, page) {
  for (const key of DRY_COUNTS) totals.counts[key] += page[key];
  for (const [code, n] of Object.entries(page.unavailableByCode)) {
    const safe = /^[a-z0-9_]{1,80}$/.test(code) ? code : 'person_search_unit_unbuildable';
    totals.unavailableByCode[safe] = (totals.unavailableByCode[safe] || 0) + n;
  }
  for (const batch of page.batches) { totals.batches.count += 1; totals.batches.statements += batch.statements; totals.batches.bytes += batch.bytes; }
}
const emptyTotals = () => ({counts: zero(DRY_COUNTS), unavailableByCode: {}, batches: {count: 0, statements: 0, bytes: 0}});

async function dryRun(db, context, {after, limit, pages}) {
  const totals = emptyTotals();
  let cursor = after, reachedEnd = false, stable = true, pins = null, done = 0;
  while (done < pages && !reachedEnd) {
    const page = await planPersonSearchBackfillPage(db, {after: cursor, limit});
    pins ??= page.pins.start;
    stable &&= page.pinsStable && same(page.pins.start, pins);
    addPage(totals, page);
    cursor = page.cursor;
    reachedEnd = page.reachedEnd;
    done += 1;
  }
  return reply(200, {ok: true, mode: 'dry_run', sideEffects: 'none', pages: done, fromStart: after === '', next: reachedEnd ? null : encodePersonSearchBackfillCursor(cursor), reachedEnd, pinsStable: stable, ...totals, marker: context.marker, expect: expectOf(context)});
}

async function apply(db, context, args, {after, limit, pages, planPage}) {
  const totals = emptyTotals();
  let cursor = after, reachedEnd = false, done = 0, settled = 0, stopped = null;
  while (done < pages && !reachedEnd && !stopped) {
    const page = await planPage(db, {after: cursor, limit, withStatements: true});
    if (page.unavailable) stopped = 'unavailable_units';
    else if (page.overReferenceBatches && args.acceptOverReference !== true) stopped = 'over_reference_batch';
    addPage(totals, page);
    if (stopped) break;
    let pageSettled = 0;
    for (const batch of page.batches) {
      try {
        await db.batch([...pinStatements(db, args), ...batch.statementList.map(item => db.prepare(item.sql).bind(...item.params))]);
        pageSettled += 1;
      } catch {
        // A fence rollback, a refusal of the database or a lost answer: not told apart here. The cursor stays before this page, and the next call plans it from what is stored.
        stopped = 'batch_refused_or_unconfirmed';
        break;
      }
    }
    settled += pageSettled;
    if (stopped) break;
    const readback = await planPage(db, {after: cursor, limit});
    totals.counts.d1Queries += readback.d1Queries;
    if (readback.actions.length || readback.unavailable) { stopped = 'readback_differs'; break; }
    cursor = readback.cursor;
    reachedEnd = readback.reachedEnd;
    done += 1;
  }
  const body = {mode: 'apply', requestId: args.requestId, pages: done, settledBatches: settled, next: reachedEnd ? null : encodePersonSearchBackfillCursor(cursor), reachedEnd, ...totals};
  log({mode: 'apply', requestId: args.requestId, outcome: stopped || 'settled', settledBatches: settled, pages: done});
  return stopped ? reply(409, {ok: false, reason: stopped, ...body}) : reply(200, {ok: true, ...body});
}

const passKey = passId => PERSON_SEARCH_PASS_PREFIX + passId + '.json';
async function readPass(env, passId) {
  const object = await env.BUCKET.get(passKey(passId));
  return object ? {pass: await object.json(), etag: object.etag} : null;
}
const validPassId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const unitCount = async db => Number((await one(db, 'SELECT COUNT(*) AS n FROM person_search_sort')).n);

// The gate of the S3 planner over the checkpoint: each dimension is one walk that started at the first key, because only this operator advances it, always from the position it holds.
export function personSearchPassVerdict(pass) {
  const walk = {startedAfter: '', pins: {start: pass.pins, end: pass.pins}, pinsStable: pass.pinsStable, schemaState: 'present', failure: null};
  return evaluatePersonSearchActivationGate(aggregatePersonSearchParity({
    pages: [{...walk, ...pass.persons.counts, cursor: pass.persons.cursor, reachedEnd: pass.persons.reachedEnd}],
    strayPages: [{startedAfter: '', cursor: pass.strays.cursor, reachedEnd: pass.strays.reachedEnd, strays: pass.strays.count}],
  }));
}
const passView = (passId, pass) => ({passId, complete: pass.persons.reachedEnd && pass.strays.reachedEnd, pinsStable: pass.pinsStable, counts: {...pass.persons.counts, strays: pass.strays.count}, completedAt: pass.completedAt});

async function parity(env, db, context, args, {limit, pages, now}) {
  if (!env.BUCKET) return refuse(503, 'parity', 'storage_unavailable');
  let passId = args.passId, pass, etag = null;
  if (passId === undefined) {
    passId = crypto.randomUUID();
    pass = {version: 1, pins: await readPersonSearchPins(db), pinsStable: true, persons: {cursor: '', reachedEnd: false, counts: zero(COUNTS)}, strays: {cursor: '', reachedEnd: false, count: 0}, units: await unitCount(db), completedAt: null};
  } else {
    if (!validPassId(passId)) return refuse(400, 'parity', 'invalid_pass_id');
    const stored = await readPass(env, passId);
    if (!stored) return refuse(404, 'parity', 'pass_unknown');
    ({pass, etag} = stored);
  }
  let done = 0, d1Queries = 0;
  const pinned = async () => same(await readPersonSearchPins(db), pass.pins);
  while (done < pages && pass.pinsStable && !(pass.persons.reachedEnd && pass.strays.reachedEnd)) {
    if (!pass.persons.reachedEnd) {
      const page = await planPersonSearchBackfillPage(db, {after: pass.persons.cursor, limit});
      d1Queries += page.d1Queries;
      pass.pinsStable = page.pinsStable && same(page.pins.start, pass.pins);
      if (!pass.pinsStable) break;
      for (const key of COUNTS) pass.persons.counts[key] += page[key];
      pass.persons.cursor = page.cursor;
      pass.persons.reachedEnd = page.reachedEnd;
    } else {
      const page = await planPersonSearchStrayPage(db, {after: pass.strays.cursor, limit});
      pass.pinsStable = await pinned();
      if (!pass.pinsStable) break;
      pass.strays.count += page.strays;
      pass.strays.cursor = page.cursor;
      pass.strays.reachedEnd = page.reachedEnd;
    }
    done += 1;
  }
  if (pass.pinsStable && pass.persons.reachedEnd && pass.strays.reachedEnd && !pass.completedAt) {
    // The number of sort rows is a pin of the pass too: derived rows removed or added while it ran (no Person write does that without moving a pin) end it.
    pass.pinsStable = await unitCount(db) === pass.units;
    if (pass.pinsStable) pass.completedAt = new Date(now()).toISOString();
  }
  const saved = await env.BUCKET.put(passKey(passId), JSON.stringify(pass), {httpMetadata: {contentType: 'application/json'}, onlyIf: etag ? {etagMatches: etag} : {etagDoesNotMatch: '*'}});
  if (!saved) return refuse(409, 'parity', 'pass_changed_concurrently', {passId});
  const view = {...passView(passId, pass), pages: done, d1Queries};
  if (!pass.pinsStable) return refuse(409, 'parity', 'pins_moved', view);
  return reply(200, {ok: true, mode: 'parity', ...view, gate: view.complete ? personSearchPassVerdict(pass) : null, expect: expectOf(context)});
}

async function openMarker(env, db, context, args, {now}) {
  const mode = 'open_marker';
  if (!validPassId(args.passId)) return refuse(400, mode, 'invalid_pass_id', {writes: 0});
  if (context.marker === 'open') return reply(200, {ok: true, mode, marker: 'open', already: true, writes: 0});
  if (context.marker !== 'closed') return refuse(409, mode, 'marker_absent', {writes: 0});
  if (!env.BUCKET) return refuse(503, mode, 'storage_unavailable', {writes: 0});
  const stored = await readPass(env, args.passId);
  if (!stored) return refuse(404, mode, 'pass_unknown', {writes: 0});
  const {pass} = stored;
  const verdict = personSearchPassVerdict(pass);
  if (!verdict.ok || !pass.completedAt) return refuse(409, mode, 'gate_refused', {gate: verdict.reasons, writes: 0});
  if (!(now() - Date.parse(pass.completedAt) <= PERSON_SEARCH_PASS_MAX_AGE_MS)) return refuse(409, mode, 'pass_expired', {writes: 0});
  if (!same(await readPersonSearchPins(db), pass.pins) || await unitCount(db) !== pass.units) return refuse(409, mode, 'pins_moved_since_pass', {writes: 0});
  try {
    await db.batch([
      ...pinStatements(db, args),
      db.prepare(fenced.assertSql("(SELECT COUNT(*) FROM person)=? AND (SELECT COUNT(*) FROM person_record)=? AND (SELECT COALESCE(SUM(revision),0) FROM canonical_revision WHERE kind='person')=? AND (SELECT COUNT(*) FROM person_search_sort)=?"))
        .bind(pass.pins.persons, pass.pins.records, pass.pins.revisions, pass.units),
      db.prepare("UPDATE person_search_state SET state='open' WHERE id=1 AND state='closed'").bind(),
    ]);
  } catch {
    return refuse(409, mode, 'batch_refused_or_unconfirmed', {writes: null, marker: await readPersonSearchMarker(db).catch(() => 'unread')});
  }
  const marker = await readPersonSearchMarker(db);
  log({mode, requestId: args.requestId, outcome: marker});
  return marker === 'open' ? reply(200, {ok: true, mode, marker, writes: 1}) : refuse(409, mode, 'readback_unproven', {writes: null, marker});
}

// `now` and `planPage` are the clock and the S3 planner; the Worker passes neither, a test substitutes them.
export function personSearchIndexOperator({now = () => Date.now(), planPage = planPersonSearchBackfillPage} = {}) {
  return async function handle(env, args = {}) {
    const mode = args.mode === undefined ? 'status' : args.mode;
    if (!PERSON_SEARCH_OPERATOR_MODES.includes(mode)) return refuse(400, mode, 'invalid_mode');
    const foreign = Object.keys(args).filter(key => key !== 'mode' && !ARGS[mode].includes(key));
    if (foreign.length) return refuse(400, mode, 'argument_not_used_by_mode', {arguments: foreign});
    const limit = args.limit === undefined ? 50 : args.limit;
    const pages = args.pages === undefined ? 1 : args.pages;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return refuse(400, mode, 'invalid_limit');
    if (!Number.isInteger(pages) || pages < 1 || pages > PERSON_SEARCH_OPERATOR_PAGES_MAX) return refuse(400, mode, 'invalid_pages');
    const after = decodeCursor(args.after);
    if (after === null) return refuse(400, mode, 'invalid_cursor');
    const db = env.DB;
    if (!db) return refuse(503, mode, 'database_unavailable');
    let context;
    try { context = await readContext(db); } catch { return refuse(503, mode, 'authority_unreadable'); }
    if (mode === 'status') return reply(200, {ok: true, mode, sideEffects: 'none', ...context, expect: expectOf(context)});
    if (mode === 'apply' || mode === 'open_marker') {
      const refused = writeRefusal(context, args);
      if (refused) return refuse(refused === 'confirm_required' || refused.startsWith('invalid') || refused === 'expect_pins_required' ? 400 : 409, mode, refused, {writes: 0});
    } else {
      const refused = schemaRefusal(context);
      if (refused) return refuse(409, mode, refused);
    }
    if (mode === 'dry_run') return dryRun(db, context, {after, limit, pages});
    if (mode === 'apply') return apply(db, context, args, {after, limit, pages, planPage});
    if (mode === 'parity') return parity(env, db, context, args, {limit, pages, now});
    return openMarker(env, db, context, args, {now});
  };
}
