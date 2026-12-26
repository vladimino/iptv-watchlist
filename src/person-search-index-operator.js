// AIR-982 (ADR 0270 decisions 3 and 9): the owner-only operator that runs steps 2 to 5 of docs/runbooks/person-search-index-backfill.md on the S3 planner. One handler behind the owner-only MCP tool
// `person_search_index_operator`. Without an owner `start` call it is INERT: no Workflow, Scheduled Task or route reaches it. After `start` the existing two-minute cron advances the parity pass, and only the
// parity pass (AIR-980; `advancePersonSearchAutorun` below). It adds no planning rule and no unit SQL of its own. Answers carry counts and a cursor, never
// a name or a term; the cursor is a base64url-encoded Person id (encoded, not encrypted).
//   status       read only. Schema state, marker, Person and Film authority and the `expect` pins.
//   dry_run      read only. At most `pages` pages of at most `limit` Persons after `after`. `pinsStable` is about the hard pins (below) during the call, not about data writers.
//   apply        confirmGo, requestId (a log correlation id only), the expect pins. Each planned batch is ONE D1 batch that asserts the Film/Person gate, the Person authority generation and the schema
//                version first; the page is planned again as the readback. ADR 0270 decision 3 asks for an intent, receipt and pre-image; the owner accepted their absence here (amendment 2026-12-22).
//   parity       one pass over all Persons, continued over calls, held in a private R2 checkpoint written only here. Persons are cut into id ranges; BEFORE a range is read, its fingerprint is stored (Person
//                count, record count, sum of the Person revisions, sum of the member records' revisions). Writers may run: at the end every fingerprint is recomputed in one query, only moved ranges are walked
//                again and their counts REPLACED, until none moved. Only a change of a hard pin (authority, Film/Person gate, the schema the verdicts depend on, builder version, marker) ends the pass.
//                A schema version newer than the deployed Worker knows does not: nothing is examined until that Worker is deployed (`schema_ahead_of_worker`).
//                The schema pin is not the global version (src/person-search-schema-pin.js): an unrelated migration leaves the pass running.
//   open_marker  confirmGo, requestId, the expect pins and the passId of a complete clean pass at most 60 minutes old. It settles again (at most 20 walks), then ONE batch asserts the hard pins (the schema by its definitions), the global
//                count and revision sums of that last fingerprint read and the structure of the index, and opens.
//   start        confirmGo, requestId, the expect pins and optionally the passId of a pass to adopt. Records in a private R2 object that the cron may advance the parity pass. Writes nothing else.
//   stop         ends that. A portion already running finishes and saves its part of the pass.
// Why the fingerprints are enough (the member records' sum is needed): every writer of a name input or membership bumps, in its own batch, the revision of the holder Person or of one of its member records (some bump only the record), and it
// keeps the unit of the holder exact in that same batch (S2).
// Cost: a page of dry_run, apply or parity reads rows in proportion to the page. Whole-table reads are only the settle (fingerprints and strays), the opening batch and the one Person count that starts a pass.
// Rollback (manual, one batch, in the runbook): close the marker and delete both derived tables.
import {many, one} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {personSearchIndexSchemaState} from './person-search-index-writer.js';
import {PERSON_SEARCH_BUILDER_VERSION} from './domain/person-search-index.js';
import {evaluatePersonSearchActivationGate, planPersonSearchBackfillPage, readPersonSearchMarker} from './person-search-index-reconciler.js';
import {personSearchFormerDigest, personSearchSchemaAssertion, personSearchSchemaMoveIsUnrelated, readPersonSearchSchemaPin} from './person-search-schema-pin.js';
import {PERSON_SEARCH_MIGRATIONS} from './person-search-migrations.js';

export const PERSON_SEARCH_OPERATOR_MODES = Object.freeze(['status', 'dry_run', 'apply', 'parity', 'open_marker', 'start', 'stop']);
export const PERSON_SEARCH_OPERATOR_PAGES_MAX = 20;
export const PERSON_SEARCH_PASS_PREFIX = 'person-search-backfill/air-982/';
export const PERSON_SEARCH_PASS_MAX_AGE_MS = 60 * 60 * 1000;
// A parity `limit` must keep the pass within this many ranges: the settle query binds them as one JSON value (D1 allows 2 MB, about 34 000 ranges).
export const PERSON_SEARCH_PASS_RANGES_MAX = 10000;
export const PERSON_SEARCH_OPEN_WALKS_MAX = 20;
// A settle reads the whole catalog. A parity call does at most this many (the second one confirms what it walked again); what still moves waits for the next call.
const PARITY_SETTLES_MAX = 2;
const OPEN_ATTEMPTS = 3;
// The self-running pass (AIR-980). One portion per cron firing; the lease covers the longest possible cron invocation, so a portion never overlaps another.
const AUTORUN_KEY = PERSON_SEARCH_PASS_PREFIX + 'autorun.json';
export const PERSON_SEARCH_AUTORUN = Object.freeze({limit: 50, pages: 5, leaseMs: 15 * 60 * 1000, backoffMs: 5 * 60 * 1000, overloadsMax: 6, schemaWaitsMax: 24, unfinishedMax: 3, movedPortionsMax: 40, stalledPortionsMax: 40});
// 15:30 to 17:30 UTC is left to the EPG run.
const PAUSE_FROM = 15 * 60 + 30, PAUSE_TO = 17 * 60 + 30;
const DEFECTS = ['missing', 'stale', 'extra', 'unavailable', 'retiredWithoutRedirect', 'strays'];
// Above every text in binary order: the end of the last range.
const END = '\u{10FFFF}';
// The form of the schema digest a pass stores (src/person-search-schema-pin.js). A stored pass without it has the digest over every object on a pinned table, or none.
const SCHEMA_PIN_FORM = 2;
const ARGS = Object.freeze({
  status: [],
  dry_run: ['after', 'limit', 'pages'],
  apply: ['after', 'limit', 'pages', 'confirmGo', 'requestId', 'expectedAuthorityGeneration', 'expectedSchemaVersion', 'acceptOverReference'],
  parity: ['passId', 'limit', 'pages'],
  open_marker: ['passId', 'confirmGo', 'requestId', 'expectedAuthorityGeneration', 'expectedSchemaVersion'],
  start: ['passId', 'confirmGo', 'requestId', 'expectedAuthorityGeneration', 'expectedSchemaVersion'],
  stop: [],
});
const COUNTS = ['examined', 'exact', 'missing', 'stale', 'extra', 'retired', 'unavailable', 'indexedPartial', 'retiredWithoutRedirect'];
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
  const film = await one(db, 'SELECT mode,cutover,generation FROM film_person_authority WHERE id=1');
  const schema = await one(db, 'SELECT version FROM schema_contract WHERE id=1');
  return {schemaState, schemaPin: await readPersonSearchSchemaPin(db), marker: await readPersonSearchMarker(db), authorityMode: authority?.mode ?? null, authorityGeneration: authority ? Number(authority.generation) : null,
    filmPersonMode: film ? film.mode + '/' + film.cutover : null, filmPersonGeneration: film ? Number(film.generation) : null, schemaVersion: schema ? Number(schema.version) : null};
}
const expectOf = context => (context.authorityGeneration === null || context.schemaVersion === null ? null : {expectedAuthorityGeneration: context.authorityGeneration, expectedSchemaVersion: context.schemaVersion});
// The pins that end a pass. Writers moving data do not: the range fingerprints cover them.
const hardPins = context => ({authorityMode: context.authorityMode, authorityGeneration: context.authorityGeneration, filmPersonMode: context.filmPersonMode, filmPersonGeneration: context.filmPersonGeneration, schemaVersion: context.schemaVersion, schemaDigest: context.schemaPin.digest, schemaPinForm: SCHEMA_PIN_FORM, builderVersion: PERSON_SEARCH_BUILDER_VERSION, marker: context.marker});
// Whether verdicts reached under `from` still stand under `context`. The schema version may move forward over unrelated migrations. A checkpoint written before the digest existed has only the
// version, and is judged by the migration files alone. One with a digest of the earlier form (no `schemaPinForm`) is verified against the live schema as that form read it.
async function pinsHold(from, context, migrations) {
  const legacy = from.schemaDigest === undefined;
  const rest = ({schemaVersion, schemaDigest, schemaPinForm, ...pins}) => pins;
  if (!same(rest(hardPins(context)), rest(from))) return false;
  const move = {from: from.schemaVersion, to: context.schemaVersion};
  if (!personSearchSchemaMoveIsUnrelated({...move, names: context.schemaPin.names, migrations, strict: legacy})) return false;
  if (legacy) return true;
  if (from.schemaPinForm === SCHEMA_PIN_FORM) return from.schemaDigest === context.schemaPin.digest;
  return from.schemaPinForm === undefined && (await personSearchFormerDigest({...move, digest: from.schemaDigest, pin: context.schemaPin, migrations})).holds;
}
// A migration applied before the Worker of its commit is deployed: this Worker cannot say what the newer versions write. When nothing else moved (the other pins, the live definitions, and every newer
// migration this Worker does know), that is no verdict about the pass: it waits for the deploy, and the Worker that knows the version judges the move.
function schemaAhead(from, context, migrations) {
  const known = Math.max(0, ...Object.keys(migrations).map(Number));
  if (!(context.schemaVersion > known)) return false;
  const rest = ({schemaVersion, schemaDigest, schemaPinForm, ...pins}) => pins;
  if (!same(rest(hardPins(context)), rest(from))) return false;
  if (from.schemaPinForm === SCHEMA_PIN_FORM && from.schemaDigest !== context.schemaPin.digest) return false;
  return personSearchSchemaMoveIsUnrelated({from: from.schemaVersion, to: Math.max(known, from.schemaVersion), names: context.schemaPin.names, migrations, strict: from.schemaDigest === undefined});
}
// What ended a pass: the names of the hard pins that differ (the digest includes a change of the pinned definitions), and the versions. `schemaVersion` alone: a migration after `from` writes a pinned table or is in no file.
function endReason(from, context, at) {
  const to = hardPins(context);
  return {moved: Object.keys(to).filter(key => from[key] !== undefined && !same(from[key], to[key])), from: from.schemaVersion, to: context.schemaVersion, at};
}
// An ended pass that may continue. Only a checkpoint with no `endReason` (written before reasons were stored), ended by nothing this code can see: a forward version move that is now shown to be unrelated.
// Either it has the digest of an earlier form of the schema pin, or it has the current one and ended under a Worker that did not yet know the newer version. A pass that stores a reason stays ended.
async function revivable(pass, context, migrations) {
  const from = pass.hard;
  if (pass.pinsStable || pass.endReason || !(context.schemaVersion > from.schemaVersion) || !await pinsHold(from, context, migrations)) return false;
  if (from.schemaPinForm === SCHEMA_PIN_FORM) return !pass.strays && !DEFECTS.some(key => totalsOf(pass)[key]);
  if (from.schemaPinForm !== undefined) return false;
  // With a digest, the move must have left something for the earlier form to trip over: otherwise it does not explain the end.
  return from.schemaDigest === undefined
    || (await personSearchFormerDigest({digest: from.schemaDigest, pin: context.schemaPin, from: from.schemaVersion, to: context.schemaVersion, migrations})).left > 0;
}
const filmRefusal = context => (context.filmPersonMode === 'd1/held' ? 'film_person_held' : context.filmPersonMode === 'd1/open' ? null : 'film_person_not_open');

// The shared refusal of every index-touching mode: an absent or partial schema is typed and nothing is examined.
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
  return filmRefusal(context);
}
// The assertions that head every write batch: a Film/Person hold, a generation or a schema that moved after they were read rolls the whole batch back.
const pinStatements = (db, args, context) => [
  db.prepare(fenced.FENCE).bind(context.filmPersonGeneration),
  db.prepare(fenced.assertSql("EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND mode='canonical' AND generation=?)")).bind(args.expectedAuthorityGeneration),
  db.prepare(fenced.assertSql('EXISTS (SELECT 1 FROM schema_contract WHERE id=1 AND version=?)')).bind(args.expectedSchemaVersion),
];
// A sanitized class of a failure: never its text.
export function personSearchFailureClass(error) {
  const text = String(error?.message ?? '') + ' ' + String(error?.cause?.message ?? '');
  if (/CHECK constraint failed: ok\b|film_person_cas/i.test(text)) return 'fence';
  if (/constraint/i.test(text)) return 'constraint';
  if (/overload|too many requests|queued for too long|database is locked|busy|exceeded/i.test(text)) return 'overloaded';
  if (/network|connection|timed? ?out|fetch failed|reset|internal error/i.test(text)) return 'transport';
  return 'unknown';
}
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

async function dryRun(db, context, {after, limit, pages, planPage, migrations}) {
  const totals = emptyTotals();
  let cursor = after, reachedEnd = false, done = 0;
  while (done < pages && !reachedEnd) {
    const page = await planPage(db, {after: cursor, limit});
    addPage(totals, page);
    cursor = page.cursor;
    reachedEnd = page.reachedEnd;
    done += 1;
  }
  // The hard pins only: data writers are not detected (that would take whole-table counts); parity is what proves the data.
  const stable = await pinsHold(hardPins(context), await readContext(db), migrations);
  return reply(200, {ok: true, mode: 'dry_run', sideEffects: 'none', pages: done, fromStart: after === '', next: reachedEnd ? null : encodePersonSearchBackfillCursor(cursor), reachedEnd, pinsStable: stable, ...totals, marker: context.marker, expect: expectOf(context)});
}

async function apply(db, context, args, {after, limit, pages, planPage}) {
  const totals = emptyTotals();
  let cursor = after, reachedEnd = false, done = 0, settled = 0, stopped = null, failure = {};
  try {
    while (done < pages && !reachedEnd && !stopped) {
      const page = await planPage(db, {after: cursor, limit, withStatements: true});
      if (page.unavailable) stopped = 'unavailable_units';
      else if (page.overReferenceBatches && args.acceptOverReference !== true) stopped = 'over_reference_batch';
      addPage(totals, page);
      if (stopped) break;
      for (const [batchIndex, batch] of page.batches.entries()) {
        try {
          await db.batch([...pinStatements(db, args, context), ...batch.statementList.map(item => db.prepare(item.sql).bind(...item.params))]);
          settled += 1;
        } catch (error) {
          // The cursor stays before this page, and the next call plans it from what is stored.
          failure = {failureClass: personSearchFailureClass(error), batchIndex};
          const now = await readContext(db).catch(() => null);
          stopped = now && filmRefusal(now) ? filmRefusal(now) : 'batch_refused_or_unconfirmed';
          break;
        }
      }
      if (stopped) break;
      const readback = await planPage(db, {after: cursor, limit});
      totals.counts.d1Queries += readback.d1Queries;
      if (readback.actions.length || readback.unavailable) { stopped = 'readback_differs'; break; }
      cursor = readback.cursor;
      reachedEnd = readback.reachedEnd;
      done += 1;
    }
  } catch (error) {
    // A read fault: the answer keeps the cursor of the last settled page.
    stopped = 'read_failed';
    failure = {failureClass: personSearchFailureClass(error)};
  }
  const body = {mode: 'apply', requestId: args.requestId, pages: done, settledBatches: settled, next: reachedEnd ? null : encodePersonSearchBackfillCursor(cursor), reachedEnd, ...totals, ...failure};
  log({mode: 'apply', requestId: args.requestId, outcome: stopped || 'settled', settledBatches: settled, pages: done, ...failure});
  return stopped ? reply(409, {ok: false, reason: stopped, ...body}) : reply(200, {ok: true, ...body});
}

const passKey = passId => PERSON_SEARCH_PASS_PREFIX + passId + '.json';
async function readPass(env, passId) {
  const object = await env.BUCKET.get(passKey(passId));
  return object ? {pass: await object.json(), etag: object.etag} : null;
}
const validPassId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

// The checkpoint keeps the ranges as compact rows in id order, contiguous from '' to END: {f, t, p: fingerprint | null, c: counts | null}. `p` null is a range still to walk.
const RANGES = "WITH r AS (SELECT CAST(key AS INTEGER) AS i, json_extract(value,'$[0]') AS lo, json_extract(value,'$[1]') AS hi FROM json_each(?)) ";
const FINGERPRINT_SQL = RANGES + "SELECT r.i," +
  " (SELECT COUNT(*) FROM person WHERE id>=r.lo AND id<r.hi) AS persons," +
  " (SELECT COUNT(*) FROM person_record WHERE person_id>=r.lo AND person_id<r.hi) AS records," +
  " (SELECT COALESCE(SUM(revision),0) FROM canonical_revision WHERE kind='person' AND id>=r.lo AND id<r.hi) AS revisions," +
  " (SELECT COALESCE(SUM(v.revision),0) FROM person_record m CROSS JOIN canonical_revision v ON v.kind='person' AND v.id=m.record_id WHERE m.person_id>=r.lo AND m.person_id<r.hi) AS members" +
  " FROM r ORDER BY r.i";
const fingerprints = async (db, ranges) => (await many(db, FINGERPRINT_SQL, [JSON.stringify(ranges.map(range => [range.f, range.t]))])).map(row => [Number(row.persons), Number(row.records), Number(row.revisions), Number(row.members)]);
const STRAYS_SQL = 'SELECT COUNT(*) AS n FROM (SELECT person_id FROM person_search_sort UNION SELECT person_id FROM person_search_term INDEXED BY person_search_term_by_person) s WHERE NOT EXISTS (SELECT 1 FROM person p WHERE p.id=s.person_id)';
const strayCount = async db => Number((await one(db, STRAYS_SQL)).n);
// Set-based structure of an index that may open, each true when broken.
const BROKEN = {
  record_without_unit: 'EXISTS (SELECT 1 FROM person_record r WHERE NOT EXISTS (SELECT 1 FROM person_search_sort s WHERE s.person_id=r.person_id))',
  named_unit_without_terms: 'EXISTS (SELECT 1 FROM person_search_sort s WHERE s.unnamed=0 AND NOT EXISTS (SELECT 1 FROM person_search_term t INDEXED BY person_search_term_by_person WHERE t.person_id=s.person_id))',
  required_index_missing: "(SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ('person_search_term_by_person','person_search_sort_order'))<>2",
  unit_without_record: 'EXISTS (SELECT 1 FROM person_search_sort s WHERE NOT EXISTS (SELECT 1 FROM person_record r WHERE r.person_id=s.person_id))',
};

// Walks the first pending range: at most `limit` Persons; a range that holds more is cut and the rest stays pending. False when nothing is pending.
async function walkOne(db, pass, limit) {
  const index = pass.ranges.findIndex(range => !range.p);
  if (index < 0) return false;
  const {f, t} = pass.ranges[index];
  const ids = await many(db, 'SELECT id FROM person WHERE id>=? AND id<? ORDER BY id LIMIT ?', [f, t, limit + 1]);
  const range = {f, t: ids.length > limit ? ids[limit].id : t, p: null, c: null};
  // The fingerprint is read BEFORE the data, so any later change moves it.
  const [print] = await fingerprints(db, [range]);
  const page = await planPersonSearchBackfillPage(db, {range: {from: range.f, to: range.t}, limit});
  // A Person that arrived in between can push another one out of the page: then the range stays pending.
  if (page.examined === print[0]) { range.p = print; range.c = COUNTS.map(key => page[key]); }
  // A difference counts only when nothing moved while it was read: the authority and the index are read separately, so a writer in between looks like one. A moved range stays pending.
  const unsure = !!range.p && DEFECTS.some(key => page[key]) && !same((await fingerprints(db, [range]))[0], print);
  if (unsure) { range.p = null; range.c = null; }
  pass.ranges.splice(index, 1, range, ...(range.t === t ? [] : [{f: range.t, t, p: null, c: null}]));
  return unsure ? 'moved' : 'walked';
}
// One read of every fingerprint; ranges that moved become pending. Returns the read and how many moved.
async function settle(db, pass) {
  const prints = await fingerprints(db, pass.ranges);
  let moved = 0;
  pass.ranges.forEach((range, i) => { if (range.p && !same(range.p, prints[i])) { range.p = null; range.c = null; moved += 1; } });
  return {prints, moved};
}
const pendingCount = pass => pass.ranges.filter(range => !range.p).length;
const totalsOf = pass => Object.fromEntries(COUNTS.map((key, i) => [key, pass.ranges.reduce((n, range) => n + (range.c ? range.c[i] : 0), 0)]));

// The gate of the S3 planner over the checkpoint.
export function personSearchPassVerdict(pass) {
  const complete = !!pass.completedAt && pendingCount(pass) === 0;
  return evaluatePersonSearchActivationGate({schemaState: 'present', personsComplete: complete, straysComplete: complete, pinsStable: pass.pinsStable,
    pins: {authorityMode: pass.hard.authorityMode}, ...totalsOf(pass), strays: pass.strays, failures: 0});
}
const newPass = context => ({version: 2, hard: hardPins(context), pinsStable: true, ranges: [{f: '', t: END, p: null, c: null}], strays: 0, completedAt: null});
const passView = (passId, pass) => ({passId, complete: !!pass.completedAt, pinsStable: pass.pinsStable, ranges: pass.ranges.length, pendingRanges: pendingCount(pass), counts: {...totalsOf(pass), strays: pass.strays}, completedAt: pass.completedAt, ...(pass.endReason ? {endReason: pass.endReason} : {})});

async function parity(env, db, context, args, {limit, pages, now, migrations}) {
  if (!env.BUCKET) return refuse(503, 'parity', 'storage_unavailable');
  let passId = args.passId, pass, etag = null;
  if (passId === undefined) {
    passId = crypto.randomUUID();
    pass = newPass(context);
  } else {
    if (!validPassId(passId)) return refuse(400, 'parity', 'invalid_pass_id');
    const stored = await readPass(env, passId);
    if (!stored || stored.pass.version !== 2) return refuse(404, 'parity', 'pass_unknown');
    ({pass, etag} = stored);
  }
  const ahead = () => refuse(409, 'parity', 'schema_ahead_of_worker', {passId, writes: 0});
  // Nothing is examined or saved: a pass not yet in storage is not created.
  if (!pass.endReason && schemaAhead(pass.hard, context, migrations)) return args.passId === undefined ? refuse(409, 'parity', 'schema_ahead_of_worker', {writes: 0}) : ahead();
  // Counted once per pass and kept in the checkpoint: the count reads every Person. The cap leaves about three times headroom in what the settle query can bind, so growth during a pass does not matter.
  pass.minimumLimit ??= Math.ceil(Number((await one(db, 'SELECT COUNT(*) AS n FROM person')).n) / PERSON_SEARCH_PASS_RANGES_MAX);
  if (limit < pass.minimumLimit) return refuse(400, 'parity', 'invalid_limit', {minimumLimit: pass.minimumLimit});
  let done = 0, rewalked = 0, settles = 0, movedSettles = 0, failure = null;
  let behind = false;
  // The one revival (`revivable`). The walked ranges are still settled against their fingerprints.
  if (await revivable(pass, context, migrations)) pass.pinsStable = true;
  const judge = async current => {
    if (!pass.pinsStable) return;
    // A migration that arrived during this portion: the portion is dropped whole.
    if (schemaAhead(pass.hard, current, migrations)) { behind = true; return; }
    if (await pinsHold(pass.hard, current, migrations)) pass.hard = hardPins(current); // The pass now stands on the newer pins.
    else { pass.pinsStable = false; pass.endReason = endReason(pass.hard, current, new Date(now()).toISOString()); }
  };
  await judge(context);
  try {
    // A completed pass is settled again on every call: its answer is never a stale claim.
    while (pass.pinsStable) {
      for (let walked; done < pages && (walked = await walkOne(db, pass, limit)); done += 1) if (walked === 'moved') rewalked += 1;
      if (pendingCount(pass)) { pass.completedAt = null; break; }
      const {moved} = await settle(db, pass);
      settles += 1;
      if (!moved) {
        pass.strays = await strayCount(db);
        pass.completedAt = new Date(now()).toISOString();
        break;
      }
      movedSettles += 1;
      rewalked += moved;
      pass.completedAt = null;
      if (done >= pages || settles >= PARITY_SETTLES_MAX) break;
    }
    if (pass.pinsStable) await judge(await readContext(db));
  } catch (error) {
    failure = personSearchFailureClass(error);
    pass.completedAt = null;
  }
  if (behind) return ahead();
  if (!pass.pinsStable) pass.completedAt = null;
  const saved = await env.BUCKET.put(passKey(passId), JSON.stringify(pass), {httpMetadata: {contentType: 'application/json'}, onlyIf: etag ? {etagMatches: etag} : {etagDoesNotMatch: '*'}});
  if (!saved) return refuse(409, 'parity', 'pass_changed_concurrently', {passId});
  const view = {...passView(passId, pass), pages: done, movedRanges: rewalked, movedSettles};
  if (!pass.pinsStable) return refuse(409, 'parity', 'pins_moved', view);
  if (failure) { log({mode: 'parity', outcome: 'read_failed', failureClass: failure}); return refuse(503, 'parity', 'read_failed', {...view, failureClass: failure}); }
  return reply(200, {ok: true, mode: 'parity', ...view, gate: view.complete ? personSearchPassVerdict(pass) : null, expect: expectOf(context)});
}

async function openMarker(env, db, context, args, {now, migrations}) {
  const mode = 'open_marker';
  if (!validPassId(args.passId)) return refuse(400, mode, 'invalid_pass_id', {writes: 0});
  if (context.marker === 'open') return reply(200, {ok: true, mode, marker: 'open', already: true, writes: 0});
  if (context.marker !== 'closed') return refuse(409, mode, 'marker_absent', {writes: 0});
  if (!env.BUCKET) return refuse(503, mode, 'storage_unavailable', {writes: 0});
  const stored = await readPass(env, args.passId);
  if (!stored || stored.pass.version !== 2) return refuse(404, mode, 'pass_unknown', {writes: 0});
  const {pass} = stored;
  const verdict = personSearchPassVerdict(pass);
  if (!verdict.ok) return refuse(409, mode, 'gate_refused', {gate: verdict.reasons, writes: 0});
  if (!(now() - Date.parse(pass.completedAt) <= PERSON_SEARCH_PASS_MAX_AGE_MS)) return refuse(409, mode, 'pass_expired', {writes: 0});
  if (schemaAhead(pass.hard, context, migrations)) return refuse(409, mode, 'schema_ahead_of_worker', {writes: 0});
  if (!await pinsHold(pass.hard, context, migrations)) return refuse(409, mode, 'pins_moved_since_pass', {writes: 0});
  let walks = 0, failure = {}, broken = [];
  for (let attempt = 1; attempt <= OPEN_ATTEMPTS; attempt += 1) {
    let read = await settle(db, pass);
    while (read.moved) {
      while (pendingCount(pass)) {
        if (walks >= PERSON_SEARCH_OPEN_WALKS_MAX) return refuse(409, mode, 'pass_behind', {pendingRanges: pendingCount(pass), writes: 0});
        await walkOne(db, pass, 50);
        walks += 1;
      }
      read = await settle(db, pass);
    }
    pass.strays = await strayCount(db);
    const settledVerdict = personSearchPassVerdict(pass);
    if (!settledVerdict.ok) return refuse(409, mode, 'gate_refused', {gate: settledVerdict.reasons, writes: 0});
    const [persons, records, revisions] = [0, 1, 2].map(i => read.prints.reduce((n, print) => n + print[i], 0));
    const schema = personSearchSchemaAssertion(context.schemaPin);
    try {
      await db.batch([
        ...pinStatements(db, args, context),
        db.prepare(fenced.assertSql(schema.condition)).bind(...schema.params),
        db.prepare(fenced.assertSql("(SELECT COUNT(*) FROM person)=? AND (SELECT COUNT(*) FROM person_record)=? AND (SELECT COALESCE(SUM(revision),0) FROM canonical_revision WHERE kind='person')=?")).bind(persons, records, revisions),
        ...Object.values(BROKEN).map(condition => db.prepare(fenced.assertSql('NOT ' + condition)).bind()),
        db.prepare("UPDATE person_search_state SET state='open' WHERE id=1 AND state='closed'").bind(),
      ]);
      failure = null;
      break;
    } catch (error) {
      failure = {failureClass: personSearchFailureClass(error), attempt};
      const current = await readContext(db).catch(() => null);
      if (current && filmRefusal(current)) return refuse(409, mode, filmRefusal(current), {...failure, writes: null, marker: current.marker});
      if (current && schemaAhead(pass.hard, current, migrations)) return refuse(409, mode, 'schema_ahead_of_worker', {...failure, writes: null, marker: current.marker});
      if (current && !await pinsHold(pass.hard, current, migrations)) return refuse(409, mode, 'pins_moved_since_pass', {...failure, writes: null, marker: current.marker});
      // A change that leaves the pins (a trigger or index that can change no row) moved the fenced definitions: the next attempt fences what is there now.
      if (current) context = current;
      const flags = await one(db, 'SELECT ' + Object.entries(BROKEN).map(([name, condition]) => condition + ' AS ' + name).join(',')).catch(() => null);
      broken = flags ? Object.keys(BROKEN).filter(name => Number(flags[name]) === 1) : [];
      if (broken.length) break;
    }
  }
  if (failure) {
    log({mode, requestId: args.requestId, outcome: 'refused', ...failure});
    return refuse(409, mode, broken.length ? 'index_structure_broken' : 'batch_refused_or_unconfirmed', {...failure, ...(broken.length ? {broken} : {}), writes: null, marker: await readPersonSearchMarker(db).catch(() => 'unread')});
  }
  const marker = await readPersonSearchMarker(db);
  log({mode, requestId: args.requestId, outcome: marker});
  return marker === 'open' ? reply(200, {ok: true, mode, marker, rewalkedRanges: walks, writes: 1}) : refuse(409, mode, 'readback_unproven', {writes: null, marker});
}

async function readAutorun(env) {
  const object = await env.BUCKET.get(AUTORUN_KEY);
  return object ? {state: await object.json(), etag: object.etag} : null;
}
const writeAutorun = (env, state, etag) => env.BUCKET.put(AUTORUN_KEY, JSON.stringify(state), {httpMetadata: {contentType: 'application/json'}, onlyIf: etag === undefined ? {etagDoesNotMatch: '*'} : {etagMatches: etag}});
// The tick's own reads and writes of the state never fail silently.
async function saveAutorun(env, state, etag) {
  try {
    const saved = await writeAutorun(env, state, etag);
    if (!saved) log({mode: 'autorun', outcome: 'state_conflict'});
    return saved;
  } catch (error) {
    log({mode: 'autorun', outcome: 'state_write_failed', failureClass: personSearchFailureClass(error)});
    return null;
  }
}
// The final write of a portion did not land. Untouched since the claim (the write threw): the whole result is written again, stop reason, counters and back-off included. Changed (a `stop`, or a `stop`
// and a new `start`): the owner's fields stand; the lease of this portion is released and its progress kept.
async function releaseAutorun(env, claimed, claimEtag, next) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const stored = await readAutorun(env);
    if (!stored || stored.state.leaseUntil !== claimed.leaseUntil) return;
    const own = stored.state.passId === next.passId ? {progress: next.progress, portions: next.portions, updatedAt: next.updatedAt} : {};
    if (await saveAutorun(env, stored.etag === claimEtag ? next : {...stored.state, ...own, leaseUntil: 0, unfinished: 0}, stored.etag)) return;
  }
}
// What `status` shows: the lease and the request id stay inside.
const autorunView = ({leaseUntil, requestId, ...state}) => state;

async function startAutorun(env, context, args, {now, migrations}) {
  const mode = 'start';
  if (!env.BUCKET) return refuse(503, mode, 'storage_unavailable', {writes: 0});
  if (args.passId !== undefined) {
    if (!validPassId(args.passId)) return refuse(400, mode, 'invalid_pass_id', {writes: 0});
    const found = await readPass(env, args.passId);
    if (!found || found.pass.version !== 2) return refuse(404, mode, 'pass_unknown', {writes: 0});
    // A run over such a pass would only stop again, unless its first portion revives it. A pass from before the schema digest is left for parity to judge.
    if (!found.pass.pinsStable && found.pass.hard.schemaDigest !== undefined && !await revivable(found.pass, context, migrations)) return refuse(409, mode, 'pass_pins_moved', {writes: 0});
    if (found.pass.strays || DEFECTS.some(key => totalsOf(found.pass)[key])) return refuse(409, mode, 'pass_has_defects', {writes: 0});
  }
  const stored = await readAutorun(env);
  if (stored?.state.running) return refuse(409, mode, 'autorun_running', {autorun: autorunView(stored.state), writes: 0});
  // The id exists before the first portion, so a portion that is cut off or stopped cannot lose it.
  const passId = args.passId ?? crypto.randomUUID();
  if (args.passId === undefined && !await env.BUCKET.put(passKey(passId), JSON.stringify(newPass(context)), {httpMetadata: {contentType: 'application/json'}, onlyIf: {etagDoesNotMatch: '*'}})) return refuse(409, mode, 'pass_changed_concurrently', {writes: 0});
  const state = {running: true, stopped: null, passId, requestId: args.requestId, startedAt: new Date(now()).toISOString(), updatedAt: null,
    portions: 0, overloads: 0, schemaWaits: 0, unfinished: 0, movedPortions: 0, stalledPortions: 0, notBefore: 0, leaseUntil: stored?.state.leaseUntil ?? 0, progress: null};
  if (!await writeAutorun(env, state, stored?.etag)) return refuse(409, mode, 'autorun_changed_concurrently', {writes: 0});
  log({mode, requestId: args.requestId, outcome: 'started'});
  return reply(200, {ok: true, mode, autorun: autorunView(state), writes: 1});
}

// Needs no D1 read, so it works while D1 is overloaded.
async function stopAutorun(env, {now}) {
  const mode = 'stop';
  if (!env.BUCKET) return refuse(503, mode, 'storage_unavailable', {writes: 0});
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const stored = await readAutorun(env);
    if (!stored?.state.running) return reply(200, {ok: true, mode, already: true, ...(stored ? {autorun: autorunView(stored.state)} : {}), writes: 0});
    const state = {...stored.state, running: false, stopped: 'owner', updatedAt: new Date(now()).toISOString()};
    if (await writeAutorun(env, state, stored.etag)) return reply(200, {ok: true, mode, autorun: autorunView(state), writes: 1});
  }
  return refuse(409, mode, 'autorun_changed_concurrently', {writes: 0});
}

// The state after one portion, from the parity answer.
function afterPortion(state, {body}, at) {
  const next = {...state, updatedAt: new Date(at).toISOString(), portions: state.portions + 1, unfinished: 0, schemaWaits: 0};
  if (body.counts) next.progress = {examined: body.counts.examined, ranges: body.ranges, pendingRanges: body.pendingRanges, defects: Object.fromEntries(DEFECTS.map(key => [key, body.counts[key]])), gate: body.gate ?? null};
  const stop = reason => ({...next, running: false, stopped: reason});
  if (body.reason === 'pins_moved') return stop('pins_moved');
  if (body.counts && DEFECTS.some(key => body.counts[key])) return stop('defects');
  if (!body.ok) {
    // The migration is applied and its Worker is not deployed yet: wait. The stop is resumable (`start` with the passId).
    if (body.reason === 'schema_ahead_of_worker') {
      next.schemaWaits = (state.schemaWaits || 0) + 1;
      next.notBefore = at + PERSON_SEARCH_AUTORUN.backoffMs;
      return next.schemaWaits >= PERSON_SEARCH_AUTORUN.schemaWaitsMax ? stop(body.reason) : next;
    }
    // A manual parity call saved the pass first: this portion is simply lost.
    if (body.reason === 'pass_changed_concurrently') return next;
    const transient = body.reason === 'authority_unreadable' || body.failureClass === 'overloaded' || body.failureClass === 'transport';
    if (!transient) return stop(body.reason === 'read_failed' || body.reason === 'unhandled' ? 'unknown_error' : body.reason);
    next.overloads = state.overloads + 1;
    next.notBefore = at + PERSON_SEARCH_AUTORUN.backoffMs;
    return next.overloads >= PERSON_SEARCH_AUTORUN.overloadsMax ? stop('overloaded') : next;
  }
  next.overloads = 0;
  if (body.complete) return stop(body.gate.ok ? 'complete' : 'gate_refused');
  // Two bounds that a long healthy walk does not reach. A settle comes only after the whole walk, so portions whose settle still found movement are counted over the run (each reads the whole catalog).
  if (body.movedSettles) next.movedPortions = state.movedPortions + 1;
  // A range that moves under every read is never accepted and blocks the walk: portions in a row that re-checked and got nowhere.
  const before = state.progress;
  const stalled = body.movedRanges && !body.movedSettles && before && body.counts.examined <= before.examined && body.pendingRanges >= before.pendingRanges;
  next.stalledPortions = stalled ? state.stalledPortions + 1 : 0;
  return next.movedPortions >= PERSON_SEARCH_AUTORUN.movedPortionsMax || next.stalledPortions >= PERSON_SEARCH_AUTORUN.stalledPortionsMax ? stop('not_converging') : next;
}

// One cron firing: at most one parity portion. With no run it is one R2 read and nothing else. It calls no other mode, so it never writes the index or the marker.
export async function advancePersonSearchAutorun(env, {now = () => Date.now(), operator = personSearchIndexOperator({now})} = {}) {
  if (!env.BUCKET || !env.DB) return null;
  let stored;
  try { stored = await readAutorun(env); } catch (error) {
    log({mode: 'autorun', outcome: 'state_unreadable', failureClass: personSearchFailureClass(error)});
    return null;
  }
  if (!stored?.state.running) return null;
  const {state} = stored, at = now(), day = new Date(at), minute = day.getUTCHours() * 60 + day.getUTCMinutes();
  // A wait stored under a longer back-off is cut to the current one, counted from the portion that set it.
  const notBefore = Math.min(state.notBefore, Date.parse(state.updatedAt) + PERSON_SEARCH_AUTORUN.backoffMs);
  if ((minute >= PAUSE_FROM && minute < PAUSE_TO) || at < notBefore || at < state.leaseUntil) return null;
  // Portions that never came back (the invocation was cut off) would repeat for ever.
  if (state.unfinished >= PERSON_SEARCH_AUTORUN.unfinishedMax) {
    await saveAutorun(env, {...state, running: false, stopped: 'portion_never_finished', updatedAt: day.toISOString()}, stored.etag);
    return null;
  }
  const claimed = {...state, leaseUntil: at + PERSON_SEARCH_AUTORUN.leaseMs, unfinished: state.unfinished + 1};
  const claim = await saveAutorun(env, claimed, stored.etag);
  if (!claim) return null;
  let answer;
  try {
    answer = await operator(env, {mode: 'parity', limit: PERSON_SEARCH_AUTORUN.limit, pages: PERSON_SEARCH_AUTORUN.pages, passId: state.passId});
  } catch (error) {
    answer = {body: {ok: false, reason: 'unhandled', failureClass: personSearchFailureClass(error)}};
  }
  const next = {...afterPortion(state, answer, now()), leaseUntil: 0};
  if (!await saveAutorun(env, next, claim.etag)) await releaseAutorun(env, claimed, claim.etag, next).catch(error => log({mode: 'autorun', outcome: 'state_unreadable', failureClass: personSearchFailureClass(error)}));
  log({mode: 'autorun', portions: next.portions, outcome: next.stopped ?? (answer.body.ok ? 'advanced' : 'retry_later')});
  return next;
}

// `now`, `planPage` and `migrations` are the clock, the S3 planner and what the migrations of this commit write; the Worker passes none, a test substitutes them.
export function personSearchIndexOperator({now = () => Date.now(), planPage = planPersonSearchBackfillPage, migrations = PERSON_SEARCH_MIGRATIONS} = {}) {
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
    if (mode === 'stop') return stopAutorun(env, {now});
    const db = env.DB;
    if (!db) return refuse(503, mode, 'database_unavailable');
    let context;
    try { context = await readContext(db); } catch { return refuse(503, mode, 'authority_unreadable'); }
    if (mode === 'status') {
      const {schemaPin, ...view} = context;
      const autorun = env.BUCKET ? await readAutorun(env).then(stored => stored && autorunView(stored.state), error => {
        log({mode: 'status', outcome: 'state_unreadable', failureClass: personSearchFailureClass(error)});
        return 'unreadable';
      }) : null;
      return reply(200, {ok: true, mode, sideEffects: 'none', ...view, schemaDigest: schemaPin.digest, expect: expectOf(context), ...(autorun ? {autorun} : {})});
    }
    if (mode === 'apply' || mode === 'open_marker' || mode === 'start') {
      const refused = writeRefusal(context, args);
      if (refused) return refuse(refused === 'confirm_required' || refused.startsWith('invalid') || refused === 'expect_pins_required' ? 400 : 409, mode, refused, {writes: 0});
    } else {
      const refused = schemaRefusal(context);
      if (refused) return refuse(409, mode, refused);
    }
    if (mode === 'dry_run') return dryRun(db, context, {after, limit, pages, planPage, migrations});
    if (mode === 'apply') return apply(db, context, args, {after, limit, pages, planPage});
    if (mode === 'parity') return parity(env, db, context, args, {limit, pages, now, migrations});
    if (mode === 'start') return startAutorun(env, context, args, {now, migrations});
    return openMarker(env, db, context, args, {now, migrations});
  };
}
