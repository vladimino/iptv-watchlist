// Production caller of the existing P8 shadow cycle. One writer: src/prediction-shadow-operator.js runOfflineCycle.
// Default invocation is inert. Status is a SELECT read. Review and commit refuse unless the matching confirm is present.
// Commit also requires the L3 pins (--confirm shadow-write, binding digest) and the three numbered schema objects of 0084-0086.
// Journal consume still needs pageLimit/maxPages on the bound object; omitted CLI flags default to 50/20 and are not L3 GO pins.
// --commit does not remint a live inner --review: that mint moves with journal/counters and invalidates the owner GO pin.
// It also does not remint inventory identity after composeCycle: identity is captured before the write compose.
// It pins the GO binding/token against the reviewed operation (injected or --operation-file) and writes only through runOfflineCycle.
// This script never applies schema, never ENABLES the journal, never flips a marker and never invents a second import path.
// A later owner L3 GO is still required before any production write. Importing this module contacts nothing.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import * as L from '../src/prediction-legacy-holder-loader.js';
import * as MC from '../src/prediction-migration-control.js';
import * as OP from '../src/prediction-shadow-operator.js';
import * as R from '../src/film-prediction-repository.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {IDENTITY_MAX_FILMS, resolveFilmIdentityBatch} from '../src/film-aggregate-resolver.js';
import {decodeQueueDocument, QUEUE_PREFIX} from '../src/prediction-d1.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {createHttpD1Env} from './events-d1-http-env.mjs';
import {readTarget} from './d1-adapter.mjs';
import {createReadOnlyClient, readCredentials} from './r2-snapshot-export.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const PRODUCTION_DATABASE_ID = '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';
export const PRODUCTION_DATABASE_NAME = 'iptv';
export const ASSESSOR_CONTRACT = 'confidence-assessment-v1';
export const STAGED = Object.freeze({
  witness: 'film_prediction_shadow_artifact',
  decision: 'film_prediction_reconciliation_decision',
  recoveryCanonicalIndex: 'prediction_recovery_intent_one_active_canonical',
});
// Quantity budgets stay hard, sized for the whole corpus with headroom: the 20000 requests of the first pin ended a --commit after 2478 of 5944 Films. `seconds: Infinity` is the wall-clock opt-out.
export const CORPUS_BUDGET = Object.freeze({requests: 100000, statements: 2000000, boundValues: 20000000, requestBytes: 2 * 1024 * 1024 * 1024, seconds: Infinity});
// About 750 requests per five minutes. The Cloudflare REST API limit of 1200 is shared with every other call of the same user or token, and it blocks for up to five minutes: a 429 (the request was not executed) is waited out.
export const CORPUS_MIN_INTERVAL_MS = 400;
export const CORPUS_RATE_LIMIT_WAITS_MS = Object.freeze([30000, 60000, 120000, 300000, 300000, 300000]);
export const R2_PREFETCH_PARALLEL = 16;
// Same bound as scripts/d1-adapter.mjs: four retries after the first attempt. Each attempt is counted against CORPUS_BUDGET.
export const CORPUS_HTTP_READ_RETRIES = 4;
export const IDENTITY_READ_STOP = Object.freeze(new Set(['film_person_unavailable', 'canonical_read_unavailable', 'film_person_held', 'identity_moved', 'budget_exceeded']));
// Same pass budget as the AIR-926 live dry-run. Default loader maxPassBytes is 64 MiB and is not that pin.
export const CORPUS_LOADER_LIMITS = Object.freeze({
  pageKeys: 50, maxRowsPerStatement: 2000, maxBodyBytes: 2 * 1024 * 1024, maxSpellings: 64, maxFilmBodies: 64,
  maxFilmBytes: 8 * 1024 * 1024, maxPassBytes: 512 * 1024 * 1024, maxQueueChunks: 200, maxQueueBytes: 1024 * 1024,
  intentPage: 200, maxIntentRows: 20000, maxControlBytes: 16 * 1024 * 1024, maxPageSqlBytes: 16 * 1024 * 1024,
});
// Journal consume defaults. Optional --page-limit / --max-pages override both together; they are not L3 GO pins.
export const JOURNAL_LIMITS_DEFAULT = Object.freeze({pageLimit: 50, maxPages: 20});

export class OperatorStop extends Error {
  constructor(code, detail) {
    super(code + (detail ? ': ' + detail : ''));
    this.name = 'OperatorStop';
    this.code = code;
  }
}
const stop = (code, detail) => { throw new OperatorStop(code, detail); };

const HEX = /^[a-f0-9]{64}$/;
const WRITE_SQL = sql => {
  const text = String(sql || '');
  if (/^\s*select\b/i.test(text)) return false;
  if (/^\s*with\b/i.test(text) && !/\b(insert|update|delete|replace|drop|alter|attach|pragma|create)\b/i.test(text)) return false;
  return true;
};
const statementSql = item => item?.sql || item?.text || '';

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {mode: 'inert', target: null, confirm: null, bindingDigest: null, tokenDigest: null, manifestDigest: null, operationFile: null, checkpointFile: null, supplement: false, absorbJournal: false, pageLimit: null, maxPages: null, help: false};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--status') out.mode = 'status';
    else if (arg === '--review') out.mode = 'review';
    else if (arg === '--commit') out.mode = 'commit';
    else if (arg === '--target') out.target = argv[++i];
    else if (arg === '--confirm') out.confirm = argv[++i];
    else if (arg === '--binding-digest') out.bindingDigest = argv[++i];
    else if (arg === '--token-digest') out.tokenDigest = argv[++i];
    else if (arg === '--manifest-digest') out.manifestDigest = argv[++i];
    else if (arg === '--operation-file') out.operationFile = argv[++i];
    else if (arg === '--supplement') out.supplement = true;
    else if (arg === '--absorb-journal') out.absorbJournal = true;
    else if (arg === '--checkpoint-file') out.checkpointFile = argv[++i] || stop('argument_unknown', '--checkpoint-file needs a path');
    else if (arg === '--page-limit') out.pageLimit = Number(argv[++i]);
    else if (arg === '--max-pages') out.maxPages = Number(argv[++i]);
    else stop('argument_unknown', arg);
  }
  return out;
}

// The import cursor of a stopped or killed --commit: replaced atomically at every page boundary and read back by the next run of the same operation.
export function checkpointStore(file) {
  if (!file) return {};
  return {
    resume: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null,
    onCheckpoint: checkpoint => {
      fs.writeFileSync(file + '.tmp', JSON.stringify(checkpoint));
      fs.renameSync(file + '.tmp', file);
    },
  };
}

export function journalLimitsOf(args) {
  return Number.isInteger(args.pageLimit) && Number.isInteger(args.maxPages)
    ? {pageLimit: args.pageLimit, maxPages: args.maxPages}
    : {...JOURNAL_LIMITS_DEFAULT};
}

export function gatedDb(db, {allowWrite = false} = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') stop('d1_binding_required');
  const refuse = () => stop('write_refused', 'this handle is read-only until a later L3 GO opens writes');
  const wrapBound = bound => new Proxy(bound, {
    get(target, prop) {
      if (prop === 'run') return async (...args) => { if (!allowWrite) refuse(); return target.run(...args); };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    prepare(sql) {
      const inner = db.prepare(sql);
      return {
        bind(...params) { return wrapBound(inner.bind(...params)); },
        first() { return inner.first ? inner.first() : inner.bind().first(); },
        all() { return inner.all ? inner.all() : inner.bind().all(); },
        run() { if (!allowWrite) refuse(); return inner.run ? inner.run() : inner.bind().run(); },
      };
    },
    async batch(statements) {
      if (!allowWrite && statements.some(item => WRITE_SQL(statementSql(item)))) refuse();
      return db.batch(statements);
    },
  };
}

async function tableNames(db) {
  const rows = (await db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index')").bind().all()).results || [];
  return new Set(rows.map(row => row.name));
}

export async function readSchemaState(db) {
  const names = await tableNames(db);
  const contract = (await db.prepare('SELECT id, version FROM schema_contract').bind().all()).results || [];
  const version = contract.length === 1 && Number(contract[0].id) === 1 ? Number(contract[0].version) : null;
  return {
    version,
    witness: names.has(STAGED.witness),
    decision: names.has(STAGED.decision),
    recoveryCanonical: names.has(STAGED.recoveryCanonicalIndex),
    ready: names.has(STAGED.witness) && names.has(STAGED.decision) && names.has(STAGED.recoveryCanonicalIndex),
  };
}

export async function readStatus(db) {
  const schema = await readSchemaState(db);
  const control = await MC.readControl(db);
  const count = async (sql) => Number((await db.prepare(sql).bind().first())?.n ?? 0);
  return {
    kind: 'prediction_p8_operator_status',
    wrote: false,
    schema,
    control: {
      state: control.state, journalActive: control.journalActive, activatedSeq: control.activatedSeq,
      fenceEpoch: control.fenceEpoch, newCommits: control.newCommits, counters: control.counters,
    },
    ackRows: await count('SELECT COUNT(*) AS n FROM prediction_shadow_ack'),
    shadowPointers: await count('SELECT COUNT(*) AS n FROM film_prediction_pointer'),
    shadowVersions: await count('SELECT COUNT(*) AS n FROM film_prediction_version'),
  };
}

export function mappingDigestOf(byKey) {
  const rows = Object.keys(byKey).sort().map(key => [key, byKey[key].filmId || null, byKey[key].fence || null, byKey[key].via || null]);
  return sha256Hex(canonicalJson(rows));
}

export async function holderKeys(db) {
  const rows = (await db.prepare('SELECT film_id FROM prediction_pointer UNION SELECT film_id FROM prediction_lineage UNION SELECT film_id FROM prediction_fingerprint ORDER BY 1').bind().all()).results || [];
  return rows.map(row => row.film_id);
}

export async function retryKeys(db) {
  const chunks = (await db.prepare('SELECT chunk_text AS chunk FROM prediction_queue ORDER BY seq').bind().all()).results || [];
  if (!chunks.length) return [];
  const text = chunks.map(row => row.chunk).join('');
  let doc;
  try {
    doc = JSON.parse(text.startsWith(QUEUE_PREFIX) ? text.slice(QUEUE_PREFIX.length) : text);
    doc = decodeQueueDocument(doc);
  } catch {
    stop('queue_unreadable');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) stop('queue_unreadable');
  return Object.keys(doc.retries || {});
}

export async function recoveryKeys(db) {
  try {
    const rows = (await db.prepare('SELECT DISTINCT film_id FROM prediction_recovery_intent WHERE film_id IS NOT NULL ORDER BY 1').bind().all()).results || [];
    return rows.map(row => row.film_id).filter(Boolean);
  } catch (error) {
    if (/no such table/i.test(String(error?.message || error))) return [];
    throw error;
  }
}

function mergeFilms(target, source) {
  for (const [filmId, list] of source) {
    const merged = [...new Set([...(target.get(filmId) || []), ...list])].sort();
    target.set(filmId, merged);
  }
}

// Keys of journaled retry records: a removed record leaves no queue or holder trace, and --absorb-journal still has to resolve it.
export async function journaledRetryKeys(db) {
  const rows = (await db.prepare("SELECT DISTINCT json_extract(evidence_json,'$.filmId') AS k FROM prediction_change_journal WHERE family='retry_or_hold'").bind().all()).results || [];
  return rows.map(row => row.k).filter(Boolean);
}

// Holder mappingDigest stays the snapshot pin. Control-only retry and recovery keys are resolved for the control gate
// and are not added to that digest.
export async function loadCycleMapping(db, {journaled = false} = {}) {
  const keys = await holderKeys(db);
  const holder = await loadMapping(db, keys);
  const extra = [...new Set([...(await retryKeys(db)), ...(await recoveryKeys(db)), ...(journaled ? await journaledRetryKeys(db) : [])])].filter(key => !holder.byKey[key]).sort();
  const added = extra.length ? await loadMapping(db, extra) : {byKey: {}, films: new Map()};
  const films = new Map(holder.films);
  mergeFilms(films, added.films);
  return {byKey: {...holder.byKey, ...added.byKey}, films, mappingDigest: holder.mappingDigest, holderKeys: keys};
}

export async function loadMapping(db, keys) {
  const byKey = {};
  const films = new Map();
  // A refused or overloaded identity read is not identity_unproven: that would mint a false mappingDigest and then fail the pin as mapping_moved.
  for (let i = 0; i < keys.length; i += IDENTITY_MAX_FILMS) {
    const chunk = keys.slice(i, i + IDENTITY_MAX_FILMS);
    const {results} = await resolveFilmIdentityBatch(db, chunk, {pairVeto: true});
    chunk.forEach((key, index) => {
      const answer = results[index];
      if (answer?.verdict === 'found' || answer?.verdict === 'redirected') {
        byKey[key] = {filmId: answer.filmId, ...(answer.redirectedFrom?.length ? {via: 'redirect'} : {})};
        const list = films.get(answer.filmId) || [];
        list.push(key);
        films.set(answer.filmId, list);
      } else if (answer?.verdict === 'absent') byKey[key] = {fence: 'identity_unproven', reason: 'no_claim'};
      else if (answer?.verdict === 'unavailable') {
        const reason = answer.reason || answer.verdict;
        if (IDENTITY_READ_STOP.has(reason)) stop('identity_read_unavailable', reason);
        byKey[key] = {fence: 'identity_unproven', reason};
      } else if (answer?.verdict === 'invalid') byKey[key] = {fence: 'identity_unproven', reason: answer.reason || answer.verdict};
      else byKey[key] = {fence: 'identity_conflict', reason: answer?.reason || answer?.verdict || 'unresolved'};
    });
  }
  for (const list of films.values()) list.sort();
  return {byKey, films, mappingDigest: mappingDigestOf(byKey)};
}

function loadDomain() {
  const files = ['profile-impact', 'prediction-compatibility', 'fingerprint-compatibility'].map(name => fs.readFileSync(path.join(ROOT, 'src/domain/' + name + '.js'), 'utf8')).join('\n');
  const domain = vm.runInNewContext(files + '\n;({predictionTransitionCompatibility})', {});
  const confidence = fs.readFileSync(path.join(ROOT, 'src/domain/prediction-confidence.js'), 'utf8');
  const assessor = vm.runInNewContext(confidence + '\n;({assessPredictionConfidence})', {URL});
  const enrichment = fs.readFileSync(path.join(ROOT, 'src/enrichment.js'), 'utf8');
  const baseLine = enrichment.split('\n').find(line => line.startsWith('const FINGERPRINT_SCHEMA_BASE='));
  const BASE = JSON.parse(baseLine.replace('const FINGERPRINT_SCHEMA_BASE=', '').replace(/;\s*$/, ''));
  const versionOf = name => Number(enrichment.split('\n').find(line => line.startsWith('const ' + name + '=')).split('=')[1].replace(/;\s*$/, ''));
  return {
    evaluate: domain.predictionTransitionCompatibility,
    assess: Object.assign(fingerprint => assessor.assessPredictionConfidence(fingerprint), {contract: ASSESSOR_CONTRACT}),
    vocabulary: BASE,
    target: {
      fingerprintSchemaVersion: versionOf('FINGERPRINT_SCHEMA_VERSION'),
      fingerprintPromptVersion: versionOf('FINGERPRINT_PROMPT_VERSION'),
      predictionPromptVersion: versionOf('PREDICTION_PROMPT_VERSION'),
    },
  };
}

// The comparison inputs that live in D1 and can move under a long pass: the active Taste Profile and the genres of the mapped Films.
export async function readComparisonInputs(db, mapping) {
  const profileRow = await db.prepare('SELECT version, profile_hash, lineage_json FROM prediction_profile WHERE active=1').bind().first();
  if (!profileRow) stop('profile_missing');
  let lineage = [];
  try { lineage = profileRow.lineage_json ? JSON.parse(profileRow.lineage_json) : []; } catch { lineage = []; }
  const genresByFilm = new Map();
  const filmIds = [...mapping.films.keys()];
  for (let i = 0; i < filmIds.length; i += 80) {
    const chunk = filmIds.slice(i, i + 80);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = (await db.prepare('SELECT film_id, genres_json FROM film_metadata WHERE film_id IN (' + placeholders + ')').bind(...chunk).all()).results || [];
    for (const row of rows) {
      let genres = [];
      try { const parsed = JSON.parse(row.genres_json); if (Array.isArray(parsed)) genres = parsed; } catch {}
      genresByFilm.set(row.film_id, genres);
    }
  }
  return {profile: {version: profileRow.version, profileHash: profileRow.profile_hash, lineage}, genres: [...genresByFilm.entries()]};
}

// A checkpoint binds the comparison pin, so a restarted pass must compare with the inputs the first run read, exactly as an unbroken pass would.
// They are kept beside the checkpoint file, for one operation digest. The completed pass must still equal the reviewed manifest.
export async function frozenComparisonInputs(db, mapping, {file = null, operationDigest = null} = {}) {
  if (file && fs.existsSync(file)) {
    let held;
    try { held = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { stop('comparison_inputs_invalid', file); }
    if (!held?.inputs || held.digest !== sha256Hex(canonicalJson({operationDigest: held.operationDigest, inputs: held.inputs}))) stop('comparison_inputs_invalid', file);
    if (held.operationDigest === operationDigest) return held.inputs;
  }
  const inputs = await readComparisonInputs(db, mapping);
  if (file) {
    fs.writeFileSync(file + '.tmp', JSON.stringify({operationDigest, inputs, digest: sha256Hex(canonicalJson({operationDigest, inputs}))}));
    fs.renameSync(file + '.tmp', file);
  }
  return inputs;
}

export async function loadCompatibility(db, mapping, frozen = {}) {
  const domain = loadDomain();
  const {profile, genres} = await frozenComparisonInputs(db, mapping, frozen);
  const genresByFilm = new Map(genres);
  const metadataRevision = sha256Hex(canonicalJson([...genresByFilm.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1)));
  const compatibility = L.ruleCompatibility({
    evaluate: domain.evaluate,
    registry: [],
    target: domain.target,
    profile,
    mode: {fingerprint: 'selective', prompt: 'selective', profile: 'selective'},
    options: {vocabulary: domain.vocabulary, digest: text => sha256Hex(String(text))},
    genresOf: key => {
      const filmId = mapping.byKey[key]?.filmId;
      return filmId ? (genresByFilm.get(filmId) || []) : [];
    },
    optionsContract: 'fingerprint-options-v1',
    evaluatorVersion: 'adr0035-v1',
    metadataRevision,
    assessorContract: ASSESSOR_CONTRACT,
  });
  return {compatibility, assess: domain.assess, metadataRevision, comparisonPin: compatibility.pin};
}

export function readObjectFrom(r2) {
  const utf8 = text => new TextEncoder().encode(text).length;
  const read = async (key, maxBytes) => {
    const got = await r2.get(key);
    if (!got) return null;
    if (got.size > maxBytes) {
      await got.body?.cancel();
      return {bytes: got.size, text: null};
    }
    const text = await new Response(got.body).text();
    const bytes = utf8(text);
    return {bytes, text: bytes > maxBytes ? null : text};
  };
  // Bodies of one loader page are fetched ahead in parallel. A failed prefetch is dropped: the ordinary read repeats it and reports the failure.
  let ahead = new Map();
  const readObject = async (key, {maxBytes} = {}) => {
    const held = ahead.get(key);
    if (held && held.maxBytes === maxBytes) {
      const got = await held.promise;
      if (got !== undefined) return got;
    }
    return read(key, maxBytes);
  };
  readObject.readAhead = async (keys, {maxBytes} = {}) => {
    ahead = new Map();
    const queue = [...new Set(keys)];
    const slots = queue.map(key => {
      let resolve;
      ahead.set(key, {maxBytes, promise: new Promise(done => { resolve = done; })});
      return {key, resolve};
    });
    let next = 0;
    const worker = async () => {
      while (next < slots.length) {
        const {key, resolve} = slots[next++];
        try { resolve(await read(key, maxBytes)); } catch { resolve(undefined); }
      }
    };
    await Promise.all(Array.from({length: Math.min(R2_PREFETCH_PARALLEL, slots.length)}, worker));
  };
  return readObject;
}

export function createCorpusHttpEnv(target, extras = {}) {
  if (!target || typeof target !== 'object') stop('d1_binding_required');
  return createHttpD1Env({
    endpoint: target.endpoint, accountId: target.accountId, apiToken: target.apiToken, databaseId: target.databaseId,
    budget: CORPUS_BUDGET, retries: CORPUS_HTTP_READ_RETRIES, minIntervalMs: CORPUS_MIN_INTERVAL_MS, rateLimitWaitsMs: CORPUS_RATE_LIMIT_WAITS_MS, ...extras,
  });
}

export async function composeCycle({db, readObject, allowWrite = false, journalLimits, mapping = null, progress = null, frozen = {}, journaled = false} = {}) {
  const relationalDb = gatedDb(db, {allowWrite});
  const schema = await readSchemaState(relationalDb);
  const loaded = mapping || await loadCycleMapping(relationalDb, {journaled});
  const {compatibility, assess} = await loadCompatibility(relationalDb, loaded, frozen);
  const resolve = key => loaded.byKey[key] || {fence: 'identity_unproven'};
  const spellingsOf = filmId => loaded.films.get(filmId) || [];
  // A truthy mapping echoes the digest and disables the live pin. The write cycle must remint, not reuse the review snapshot.
  const readMappingDigest = async () => mapping
    ? mapping.mappingDigest
    : mappingDigestOf((await loadMapping(relationalDb, await holderKeys(relationalDb))).byKey);
  return {
    schema,
    mapping: loaded,
    ctx: {
      legacyDb: relationalDb,
      relationalDb,
      repo: R.createFilmPredictionRepository(relationalDb, {decisionHistory: schema.decision}),
      readObject,
      resolve,
      spellingsOf,
      compatibility,
      assess,
      mappingDigest: loaded.mappingDigest,
      readMappingDigest,
      journalLimits,
      loaderLimits: CORPUS_LOADER_LIMITS,
      ...(progress ? {progress} : {}),
    },
  };
}

function requireTarget(args) {
  if (args.target !== PRODUCTION_DATABASE_NAME) stop('target_required', '--target iptv');
}

function requireReviewConfirm(args) {
  requireTarget(args);
  if (args.confirm !== 'review') stop('review_confirm_required', '--confirm review');
}

function requireCommitGo(args) {
  requireTarget(args);
  if (args.confirm !== 'shadow-write') stop('l3_go_required', '--confirm shadow-write');
  if (!HEX.test(String(args.bindingDigest || ''))) stop('l3_go_required', '--binding-digest');
}

// The reviewed operation body from a prior --review (raw operation, or the review stdout envelope).
export function operationFrom(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.token && typeof payload.digest === 'string' && typeof payload.manifestDigest === 'string') return payload;
  const nested = payload.result?.review?.operation || payload.review?.operation || payload.operation;
  return nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : null;
}

export function loadOperationFile(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { stop('operation_unreadable', file); }
  let payload;
  try { payload = JSON.parse(raw); } catch { stop('operation_unreadable', file); }
  const operation = operationFrom(payload);
  if (!operation) stop('operation_required', file);
  const extra = payload?.result?.review?.extra || payload?.review?.extra || payload?.extra;
  const closeInventoryDigest = OP.closeInventoryDigestOf(operation, extra);
  const closeComparison = OP.closeComparisonOf(operation, extra);
  const closePins = {};
  if (closeInventoryDigest) closePins.closeInventoryDigest = closeInventoryDigest;
  if (closeComparison) closePins.closeComparison = closeComparison;
  return Object.keys(closePins).length ? {...operation, ...closePins} : operation;
}

// Pin the owner GO against the reviewed operation. Do not remint a live inner review: journal/counters
// move during that pass and the new digest can never equal the GO pin. Holder movement is still a write-cycle pin.
// Integrity of the body is still verifyOperation inside runOfflineCycle; this caller does not import that module.
export function pinCommitOperation(args, operation) {
  if (!operation || typeof operation !== 'object' || typeof operation.digest !== 'string') return {problem: 'operation_required'};
  if (operation.digest !== args.bindingDigest) return {problem: 'binding_mismatch', expected: args.bindingDigest, observed: operation.digest};
  if (args.tokenDigest && operation.token?.digest !== args.tokenDigest) return {problem: 'token_mismatch', expected: args.tokenDigest, observed: operation.token?.digest};
  if (args.manifestDigest && operation.manifestDigest !== args.manifestDigest) return {problem: 'manifest_mismatch', expected: args.manifestDigest, observed: operation.manifestDigest};
  return {operation};
}

export async function runProduction({args, db, readObject, mapping = null, createWriteDb = null, operation = null, progress = null} = {}) {
  if (!args || args.mode === 'inert') return {kind: 'inert', wrote: false, problem: 'inert', detail: 'default invocation writes nothing and reads no corpus'};
  if (args.mode === 'status') {
    requireTarget(args);
    return readStatus(gatedDb(db, {allowWrite: false}));
  }
  if (args.mode === 'review') requireReviewConfirm(args);
  if (args.mode === 'commit') requireCommitGo(args);
  const limits = journalLimitsOf(args);
  if (args.mode === 'commit') {
    const peekDb = gatedDb(db, {allowWrite: false});
    const schema = await readSchemaState(peekDb);
    if (!schema.ready) return {kind: 'commit', wrote: false, problem: 'schema_absent', schema};
    const bound = pinCommitOperation(args, operation || (args.operationFile ? loadOperationFile(args.operationFile) : null));
    if (bound.problem) return {kind: 'commit', wrote: false, ...bound};
    // After a successful pin remint (#1859) and observe opening skip (#1874): do not remint a live inner review.
    // Do not remint identity after composeCycle either: that mapping+compatibility remint is the same class.
    // Capture identity on this handle before the write compose; snapshot_moved hashes it with the stored close comparison.
    const inventoryIdentity = await L.readInventoryIdentity(peekDb);
    // A fresh HTTP env (new CORPUS_BUDGET.requests counter). Do not pass a review mapping: that would echo the digest and skip the live holder pin.
    const writeDb = typeof createWriteDb === 'function' ? await createWriteDb() : db;
    const writable = await composeCycle({db: writeDb, readObject, allowWrite: true, journalLimits: limits, progress, journaled: args.absorbJournal === true,
      frozen: args.checkpointFile ? {file: args.checkpointFile + '.inputs.json', operationDigest: bound.operation.digest} : {}});
    const committed = await OP.runOfflineCycle({...writable.ctx, commit: true, consume: !args.supplement, supplement: args.supplement === true, absorbJournal: args.absorbJournal === true, operation: bound.operation, inventoryIdentity, ...checkpointStore(args.checkpointFile)});
    return {kind: 'commit', wrote: committed.wrote === true, mappingDigest: writable.mapping.mappingDigest, result: committed};
  }
  const composed = await composeCycle({db, readObject, allowWrite: false, journalLimits: limits, mapping});
  const reviewed = await OP.runOfflineCycle(composed.ctx);
  return {kind: 'review', wrote: false, mappingDigest: composed.mapping.mappingDigest, comparisonPin: composed.ctx.compatibility.pin, result: reviewed};
}

async function productionHandles() {
  const target = readTarget(process.env);
  if (target.databaseId !== PRODUCTION_DATABASE_ID || target.databaseName !== PRODUCTION_DATABASE_NAME) stop('target_mismatch', 'production database iptv only');
  const http = createCorpusHttpEnv(target);
  const r2 = createReadOnlyClient({credentials: readCredentials(process.env)});
  return {db: http.env.DB, readObject: readObjectFrom(r2), createWriteDb: () => createCorpusHttpEnv(target).env.DB};
}

function usage() {
  return `Predictions P8 production operator (inert by default).
  node scripts/prediction-shadow-operator-production.mjs
  node scripts/prediction-shadow-operator-production.mjs --status --target iptv
  node scripts/prediction-shadow-operator-production.mjs --review --target iptv --confirm review
  node scripts/prediction-shadow-operator-production.mjs --commit --target iptv --confirm shadow-write --binding-digest HEX --operation-file review.json [--checkpoint-file import.checkpoint.json] [--supplement [--absorb-journal]]
  --supplement: second import into a pass that already has its acknowledgement; writes shadow and witness rows, never the acknowledgement.
  --absorb-journal (with --supplement): accept journaled legacy changes, re-read them from the live source and move the acknowledged position to the journal head captured before the pass.
  Optional: --token-digest HEX --manifest-digest HEX
  Optional: --page-limit N --max-pages N (both, else journal consume defaults to 50/20; not L3 GO pins)
Writes only through runOfflineCycle, and only after a later L3 GO names the binding. --commit pins that binding against the reviewed operation; it does not remint a live inner review or identity after composeCycle. --checkpoint-file keeps the import cursor: rerun the same --commit with the same file to continue after the last finished page. This script applies no schema.`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = parseArgs();
  if (args.help || args.mode === 'inert') {
    console.log(usage());
    process.exit(args.help ? 0 : 2);
  }
  try {
    if (args.mode === 'status') requireTarget(args);
    if (args.mode === 'review') requireReviewConfirm(args);
    if (args.mode === 'commit') requireCommitGo(args);
    const handles = await productionHandles();
    // stderr only: stdout stays the one JSON document that --operation-file reads
    const started = Date.now();
    const progress = ({films, costs}) => console.error(JSON.stringify({films, committed: costs.committed, replay: costs.replay, refused: costs.refused, seconds: Math.round((Date.now() - started) / 1000)}));
    const out = await runProduction({args, ...handles, progress});
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.problem ? 2 : 0);
  } catch (error) {
    console.error(String(error?.code || error?.message || error));
    process.exit(2);
  }
}
