// AIR-925 (ADR 0245 node P8): the dormant offline operator that wires the delivered pieces into one reproducible cycle.
// Pieces: the P8 protocol (prediction-shadow-backfill.js, AIR-888), the lease-free import writer (film-prediction-repository.js, AIR-922),
// the legacy-holder loader and the P4 comparator (prediction-legacy-holder-loader.js, film-prediction-reconciler.js, AIR-923),
// the durable acknowledgement carrier (prediction_shadow_ack, migration 0075, AIR-924) and the P18 journal (prediction-migration-control.js).
//
// Dormant. Nothing in the Worker, a route, a script or an MCP tool imports this file. It performs no production read or write:
// every database handle, object reader and identity resolver is injected. `runOfflineCycle` writes only when the caller passes commit:true
// on those injected handles. It never enables the journal, never flips a marker and never reads the live corpus.
// Contract: docs/reference/data/prediction-shadow-backfill.md. Procedure: docs/runbooks/prediction-shadow-operator.md.
//
// What a cycle does
//   1. Pin the legacy inventory (loader identity, mapping digest, comparison pin) and dry-run it through the real P4 reconciler.
//   2. Refuse a baseline that does not balance. Otherwise bind one snapshot token, one operation and one typed baseline receipt.
//   3. Plan one guarded historical import per canonical Film. A refusal or a blocked plan stops the cycle before any acknowledgement.
//   4. On commit, write one Film at a time through importHistorical (idempotent replay, no silent regeneration), then consume the journal
//      from the activation point with the durable ack ledger. Journal families the import writer owns are replanned; recovery and the
//      auxiliary stage are recorded as deferred (G4) and are never turned into rows or into a coverage claim.
import * as SB from './prediction-shadow-backfill.js';
import * as L from './prediction-legacy-holder-loader.js';
import * as MC from './prediction-migration-control.js';
import {composeImportPlans, expectedFromOutcome} from './film-prediction-repository.js';
import {reconcileHolders} from './film-prediction-reconciler.js';

export const OPERATOR_VERSION = 1;
export class ShadowOperatorError extends Error {
 constructor(code, detail){ super(code + (detail ? ': ' + detail : '')); this.name = 'ShadowOperatorError'; this.code = code; }
}
const failed = (code, detail) => new ShadowOperatorError(code, detail);

// Families the G1 writer can replan into shadow rows. Everything else is evidence for the operator report and is not written here.
const REPLAN_FAMILIES = new Set(['fingerprint', 'pointer', 'lineage', 'retry_or_hold']);
// G4 owns applying these. The operator names the film and the family and does not insert a row.
const DEFERRED_FAMILIES = new Set(['recovery_intent', 'stage']);

// The keyed ledger over the installed prediction_shadow_ack carrier. One activation, one row. Apply statements and the ack travel in one batch.
export function ackLedger(db){
 if(!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') throw failed('ledger_required', 'an injected database handle');
 return {
  async read(passId){
   const res = await db.prepare('SELECT pass_id, applied_seq, last_commit_id, applied_main, applied_aux, applied_recovery, binding_digest, baseline_receipt, coverage_json FROM prediction_shadow_ack WHERE pass_id=?').bind(passId).all();
   const r = res.results?.[0];
   if(!r) return null;
   return {passId: r.pass_id, appliedSeq: r.applied_seq, lastCommitId: r.last_commit_id, applied: {main: r.applied_main, aux: r.applied_aux, recovery: r.applied_recovery}, bindingDigest: r.binding_digest, baselineReceipt: r.baseline_receipt, coverage: r.coverage_json ? JSON.parse(r.coverage_json) : undefined};
  },
  async commit(statements){
   await db.batch(statements.map(([sql, params]) => db.prepare(sql).bind(...(params || []))));
  },
 };
}

// What an owner GO for the later live operation (AIR-926) must name. This object authorizes nothing.
export function goTemplate(operation, receipt){
 SB.verifyOperation(operation);
 SB.verifyBaselineReceipt(receipt, operation);
 return {
  kind: 'prediction_p8_offline_go_template', version: OPERATOR_VERSION,
  names: {bindingDigest: operation.digest, tokenDigest: operation.token.digest, manifestDigest: operation.manifestDigest, receiptDigest: receipt.digest, passId: operation.token.passId, activatedSeq: operation.token.activatedSeq},
  counts: {...operation.counts}, limits: {...operation.limits},
  stop: ['pass_identity_changed', 'fence_epoch_changed', 'binding_mismatch', 'baseline_receipt_mismatch', 'plan_blocked', 'replan_refused', 'ack_unknown', 'ack_transition_invalid', 'applied_vector_invalid', 'applied_vector_mismatch', 'generation_out_of_order', 'owner stop'],
  recovery: 'Forward reconciliation from the stored prediction_shadow_ack row of this pass. No destructive rollback, no automatic retry, no enable, no marker change. A refused Film is reported and is not skipped.',
  livePreflightStillRequired: ['live control row, both markers, three stream counters and the journal high-water', 'ENABLE (L2) read-back before any snapshot, under its own owner GO', 'a real corpus dry-run whose counts are reviewed before the shadow-write GO', 'exact live binding of this template to that reviewed dry-run; an offline manifest is not that binding'],
  notAuthorizedByThisTemplate: ['ENABLE', 'journal activation', 'live corpus read', 'shadow write', 'marker flip', 'flag change', 'Scheduled Task', 'Access change'],
 };
}

// Bind the dry-run to one operation, or return the typed reason it cannot be a baseline.
export function reviewBaseline({control, sourcePin, baseline, limits}){
 if(!baseline || baseline.problem) return {ok: false, problem: baseline?.problem || 'inputs_required', baseline: baseline || null};
 if(!sourcePin || sourcePin.loaderVersion !== L.LOADER_VERSION) return {ok: false, problem: 'source_pin_required'};
 let token, operation, receipt;
 try{
  token = SB.snapshotToken(control, {source: sourcePin});
  operation = SB.operationBinding({token, manifestDigest: baseline.extra.manifestDigest, counts: baseline.counts, limits});
  receipt = SB.baselineReceiptOf({operation, counts: baseline.counts});
 }catch(error){
  return {ok: false, problem: error.code || 'binding_failed', detail: String(error.message || error)};
 }
 return {ok: true, token, operation, receipt, counts: baseline.counts, extra: baseline.extra, envelopes: {enable: SB.enableEnvelope({control}), shadow: SB.shadowWriteEnvelope({token, manifestDigest: operation.manifestDigest, counts: operation.counts, limits: operation.limits})}, go: goTemplate(operation, receipt)};
}

export function historicalInput({filmId, item, operation, sourcePin, resolve, assess, spellingsOf, expected, controlRecords = null}){
 const reconciled = reconcileHolders({film: filmId, holders: item.holders}, {resolve, assess});
 return {
  filmId, expected, holders: item.holders, reconciled,
  identity: {spellings: spellingsOf(filmId)},
  provider: {recompute: async () => reconcileHolders({film: filmId, holders: item.holders}, {resolve, assess}), sourcePin},
  sourceObservation: sourcePin,
  fence: {control: {journalActive: true, operation}},
  ...(controlRecords ? {controlRecords} : {}),
 };
}

async function inventoryPin(ctx){
 const identity = await L.readInventoryIdentity(ctx.legacyDb);
 const sourcePin = L.sourcePinOf(identity, ctx.mappingDigest, ctx.compatibility.pin);
 const pin = {identity, mappingDigest: ctx.mappingDigest, readMappingDigest: async () => ctx.mappingDigest, comparison: ctx.compatibility.pin};
 return {identity, sourcePin, pin};
}

function loaderOptions(ctx, pin, limits){
 return {db: ctx.legacyDb, readObject: ctx.readObject, resolve: ctx.resolve, spellingsOf: ctx.spellingsOf, compatibility: ctx.compatibility, pin, ...(limits ? {limits} : {})};
}

export async function collectItems(options){
 const items = [];
 for await (const item of L.createInventory(options).items) items.push(item);
 return items;
}

// Plan every canonical Film. A fenced key (film === null) is counted and is not imported. The first blocked or refused plan withholds composition.
export async function planInitialImports({repo, items, operation, sourcePin, resolve, assess, spellingsOf, controlRecordsOf = null}){
 const plans = [], refusals = [];
 const accounting = {planned: 0, replay: 0, refused: 0, blocked: 0, fenced: 0, films: []};
 for(const item of items){
  if(!item.film){ accounting.fenced++; continue; }
  const current = await repo.readCurrent([item.film]);
  const expected = expectedFromOutcome(current[item.film]) || {state: 'absent'};
  const input = historicalInput({filmId: item.film, item, operation, sourcePin, resolve, assess, spellingsOf, expected, controlRecords: controlRecordsOf ? controlRecordsOf(item.film) : null});
  const plan = await repo.planHistoricalImport(input);
  if(!plan.ok){
   accounting.refused++;
   if(plan.blocked) accounting.blocked++;
   refusals.push({filmId: item.film, code: plan.refusal || plan.code || 'refused', detail: plan.detail || null, blocked: plan.blocked === true, holds: plan.holds || [], decisionChanged: plan.decisionChanged || []});
   continue;
  }
  plans.push(plan);
  accounting[plan.outcome] = (accounting[plan.outcome] || 0) + 1;
  accounting.films.push(item.film);
 }
 if(refusals.length) return {ok: false, problem: 'plan_refused', plans, refusals, composed: null, accounting};
 let composed = null;
 if(plans.length){
  try{ composed = composeImportPlans(plans, {operation}); }
  catch(error){ return {ok: false, problem: error.code || 'compose_failed', detail: String(error.message || error), plans, refusals, composed: null, accounting}; }
 }
 return {ok: true, plans, refusals, composed, accounting};
}

// One Film at a time. A refusal stops that Film and the films after it are not attempted. Already written films stay (forward only).
export async function commitInitial({repo, items, operation, sourcePin, resolve, assess, spellingsOf, controlRecordsOf = null}){
 const written = [];
 const out = {ok: true, written, stopped: null, accounting: {committed: 0, replay: 0, refused: 0}};
 for(const item of items){
  if(!item.film) continue;
  const current = await repo.readCurrent([item.film]);
  const expected = expectedFromOutcome(current[item.film]) || {state: 'absent'};
  const input = historicalInput({filmId: item.film, item, operation, sourcePin, resolve, assess, spellingsOf, expected, controlRecords: controlRecordsOf ? controlRecordsOf(item.film) : null});
  const res = await repo.importHistorical(input);
  if(!res.ok){
   out.ok = false;
   out.accounting.refused++;
   out.stopped = {filmId: item.film, code: res.refusal || res.code || 'refused', detail: res.detail || null, blocked: res.blocked === true};
   return out;
  }
  written.push({filmId: item.film, outcome: res.outcome, wrote: res.wrote === true});
  if(res.wrote) out.accounting.committed++;
  else out.accounting.replay++;
 }
 return out;
}

// apply(groups) for consumeJournal. Films named by an importable family are replanned; deferred families are recorded and write nothing.
// A blocked or refused replan throws before any statement is returned, so the acknowledgement of that batch does not move.
export function journalApply({operation, replan, deferred}){
 if(typeof replan !== 'function') throw failed('replan_required', 'a function (filmId, groups) => plan');
 const noted = deferred || [];
 return async groups => {
  const films = new Set();
  for(const group of groups){
   for(const ev of group.events || []){
    const filmId = ev.evidence?.filmId;
    if(DEFERRED_FAMILIES.has(ev.family)) noted.push({commitId: group.commitId, family: ev.family, filmId: filmId ?? null, applied: false, reason: ev.family === 'recovery_intent' ? 'recovery_family_not_in_0064' : 'aux_stage_not_inventoried'});
    else if(REPLAN_FAMILIES.has(ev.family) && typeof filmId === 'string') films.add(filmId);
   }
  }
  const plans = [];
  for(const filmId of [...films].sort()){
   const plan = await replan(filmId, groups);
   if(!plan || plan.ok !== true){
    const code = plan?.blocked ? 'plan_blocked' : 'replan_refused';
    throw failed(code, filmId + (plan?.detail ? ' ' + plan.detail : ''));
   }
   plans.push(plan);
  }
  if(!plans.length) return [];
  const composed = composeImportPlans(plans, {operation});
  if(composed.recovery?.claimable) throw failed('recovery_claim_refused', 'the composed batch must not claim recovery coverage');
  return composed.statements;
 };
}

// The offline cycle on injected handles. commit and consume default to false: a dry review returns the binding and the plans and writes nothing.
export async function runOfflineCycle(ctx){
 if(!ctx || !ctx.legacyDb || !ctx.relationalDb || typeof ctx.mappingDigest !== 'string' || !ctx.compatibility?.pin) throw failed('cycle_input_required', 'legacyDb, relationalDb, mappingDigest and compatibility.pin');
 const control = ctx.control || await MC.readControl(ctx.relationalDb);
 const {sourcePin, pin} = await inventoryPin(ctx);
 const dry = await L.dryRun(loaderOptions(ctx, pin, ctx.loaderLimits), {resolve: ctx.resolve, assess: ctx.assess});
 const baseline = L.baselineCountsOf({reconcile: dry.reconcile, loader: dry.loader});
 const review = reviewBaseline({control, sourcePin, baseline, limits: ctx.journalLimits});
 const report = {phase: 'review', sourcePin, baseline, review, dry: {status: dry.loader?.status, error: dry.error ? String(dry.error.message || dry.error) : null, checkpoint: dry.checkpoint ? {digest: dry.checkpoint.digest} : null}, costs: dry.loader?.work || null};
 if(!ctx.operation && (!review.ok || dry.error || dry.loader?.status !== 'complete')) return report;
 // A resume names the operation the acknowledgement was bound to. Re-snapshotting after the journal moves would be a different operation.
 const operation = ctx.operation ? SB.verifyOperation(ctx.operation) : review.operation;
 const receipt = ctx.operation ? SB.verifyBaselineReceipt(ctx.receipt, operation) : review.receipt;
 if(ctx.operation && review.ok && review.operation.digest !== operation.digest) report.snapshotDrift = {freshBinding: review.operation.digest, bound: operation.digest};
 const items = await collectItems(loaderOptions(ctx, pin, ctx.loaderLimits));
 const planned = await planInitialImports({repo: ctx.repo, items, operation, sourcePin, resolve: ctx.resolve, assess: ctx.assess, spellingsOf: ctx.spellingsOf, controlRecordsOf: ctx.controlRecordsOf || null});
 report.phase = 'plan';
 report.plan = {ok: planned.ok, problem: planned.problem || null, detail: planned.detail || null, accounting: planned.accounting, refusals: planned.refusals, composed: planned.composed ? planned.composed.accounting : null, recoveryClaimable: planned.composed ? planned.composed.recovery.claimable : null};
 if(!planned.ok) return report;
 if(!ctx.commit) return report;
 const committed = await commitInitial({repo: ctx.repo, items, operation, sourcePin, resolve: ctx.resolve, assess: ctx.assess, spellingsOf: ctx.spellingsOf, controlRecordsOf: ctx.controlRecordsOf || null});
 report.phase = 'commit';
 report.commit = committed;
 if(!committed.ok || !ctx.consume) return report;
 const deferred = [];
 const apply = journalApply({operation, deferred, replan: ctx.replan || (async filmId => {
  const item = items.find(it => it.film === filmId);
  if(!item) return {ok: false, detail: 'film_not_in_snapshot'};
  const current = await ctx.repo.readCurrent([filmId]);
  const expected = expectedFromOutcome(current[filmId]) || {state: 'absent'};
  return ctx.repo.planHistoricalImport(historicalInput({filmId, item, operation, sourcePin, resolve: ctx.resolve, assess: ctx.assess, spellingsOf: ctx.spellingsOf, expected, controlRecords: ctx.controlRecordsOf ? ctx.controlRecordsOf(filmId) : null}));
 })});
 const stored = await ackLedger(ctx.relationalDb).read(operation.token.passId);
 if(stored && stored.bindingDigest !== operation.digest){
  report.phase = 'consume';
  report.consume = {status: 'binding_mismatch', storedBinding: stored.bindingDigest, freshBinding: operation.digest};
  return report;
 }
 const consumed = await SB.consumeJournal({db: ctx.relationalDb, ledger: ackLedger(ctx.relationalDb), apply, operation, baselineReceipt: receipt, now: ctx.now || (() => new Date().toISOString())});
 report.phase = 'consume';
 report.consume = {status: consumed.status, acknowledgedToWatermark: consumed.acknowledgedToWatermark, cutoverReady: consumed.cutoverReady, ack: consumed.ack, report: consumed.report, deferred};
 return report;
}
