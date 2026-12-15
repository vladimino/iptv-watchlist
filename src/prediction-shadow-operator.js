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
//   2. Refuse a baseline that does not balance. Bind one snapshot token and one operation. The typed receipt is minted only after
//      the import traversal confirms the same manifest and the same counts.
//   3. Check a stored acknowledgement before any write. Import one Film at a time, inside the reviewed statement allowance.
//   4. On consume, apply journal evidence onto the snapshot artifact or throw before the acknowledgement moves.
//      recovery_intent and deletion stay unresolved. stage and the auxiliary families stay outside this write.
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

// Every P18 family has one disposition. `applied` is reconciled into shadow rows from the journal evidence.
// `outside_scope` is owned by another gate (G4/P11 for the stage) and is not a shadow write.
// `unresolved` stops the pass before the acknowledgement moves: the journal row stays the durable record.
export const FAMILY_DISPOSITION = Object.freeze({
 fingerprint: 'applied', pointer: 'applied', lineage: 'applied', retry_or_hold: 'applied',
 stage: 'outside_scope', manifest: 'outside_scope', run_record: 'outside_scope', source_revision: 'outside_scope', outbox_event: 'outside_scope', profile: 'outside_scope',
 recovery_intent: 'unresolved', deletion: 'unresolved',
});
const APPLIED_FAMILIES = new Set(Object.entries(FAMILY_DISPOSITION).filter(([, d]) => d === 'applied').map(([k]) => k));
const OUTSIDE_FAMILIES = new Set(Object.entries(FAMILY_DISPOSITION).filter(([, d]) => d === 'outside_scope').map(([k]) => k));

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

// Bind a COMPLETE, proven dry-run to one operation. This does not mint the baseline receipt: the receipt exists only after the import
// traversal has finished with the same manifest, the same counts and a proven closing coverage (`completedReceipt`).
export function reviewBaseline({control, sourcePin, baseline, limits}){
 if(!baseline || baseline.problem) return {ok: false, problem: baseline?.problem || 'inputs_required', baseline: baseline || null, receipt: null};
 if(!baseline.extra?.coverage?.proven) return {ok: false, problem: 'loader_coverage_unproven', baseline, receipt: null};
 if(!sourcePin || sourcePin.loaderVersion !== L.LOADER_VERSION) return {ok: false, problem: 'source_pin_required', receipt: null};
 let token, operation;
 try{
  token = SB.snapshotToken(control, {source: sourcePin});
  operation = SB.operationBinding({token, manifestDigest: baseline.extra.manifestDigest, counts: baseline.counts, limits});
 }catch(error){
  return {ok: false, problem: error.code || 'binding_failed', detail: String(error.message || error), receipt: null};
 }
 return {ok: true, token, operation, receipt: null, counts: baseline.counts, extra: baseline.extra, envelopes: {enable: SB.enableEnvelope({control}), shadow: SB.shadowWriteEnvelope({token, manifestDigest: operation.manifestDigest, counts: operation.counts, limits: operation.limits})}};
}

export function completedReceipt(operation, measured){
 const receipt = SB.baselineReceiptOf({operation, counts: measured});
 return {receipt, go: goTemplate(operation, receipt)};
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
 if(typeof ctx.readMappingDigest !== 'function') throw failed('mapping_reader_required', 'readMappingDigest must re-read the live mapping, not echo a stored string');
 const observed = await ctx.readMappingDigest();
 if(observed !== ctx.mappingDigest) return {moved: true, observed};
 const identity = await L.readInventoryIdentity(ctx.legacyDb);
 const sourcePin = L.sourcePinOf(identity, ctx.mappingDigest, ctx.compatibility.pin);
 const pin = {identity, mappingDigest: ctx.mappingDigest, readMappingDigest: ctx.readMappingDigest, comparison: ctx.compatibility.pin};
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

// One Film. The plan's own statements are the write batch; they are never gathered into one corpus-sized acknowledgement.
export async function planOneFilm({repo, item, operation, sourcePin, resolve, assess, spellingsOf, controlRecords = null}){
 if(!item?.film) return {ok: true, fenced: true, filmId: null, statements: []};
 const current = await repo.readCurrent([item.film]);
 const expected = expectedFromOutcome(current[item.film]) || {state: 'absent'};
 const input = historicalInput({filmId: item.film, item, operation, sourcePin, resolve, assess, spellingsOf, expected, controlRecords});
 const plan = await repo.planHistoricalImport(input);
 if(!plan.ok) return {ok: false, filmId: item.film, code: plan.refusal || plan.code || 'refused', detail: plan.detail || null, blocked: plan.blocked === true, holds: plan.holds || [], decisionChanged: plan.decisionChanged || []};
 const allowance = operation.limits?.maxWriteStatements;
 const measured = plan.statements.length + SB.ACK_BATCH_STATEMENTS;
 if(allowance !== undefined && measured > allowance) return {ok: false, filmId: item.film, code: 'resource_limited', detail: 'maxWriteStatements', measured};
 return {ok: true, filmId: item.film, plan, statements: plan.statements, measured, accounting: plan.accounting};
}

// A journal group is applied only from its own evidence, onto the snapshot artifact of the completed baseline.
// A family this operator cannot prove stops the group before any statement is returned, so the acknowledgement does not move.
export function applyJournalEvidence(item, events){
 if(!item || !Array.isArray(item.holders)) return {stop: 'snapshot_artifact_required'};
 const copy = structuredClone(item);
 for(const ev of events){
  const disposition = FAMILY_DISPOSITION[ev.family];
  if(disposition !== 'applied') continue;
  if(ev.family === 'fingerprint'){
   const row = ev.evidence?.row;
   const hash = row?.fingerprint_hash;
   const invalidated = row?.invalidated_at ?? null;
   if(typeof hash !== 'string' || invalidated == null) return {stop: 'change_unproven', family: ev.family, detail: 'fingerprint evidence does not prove an invalidation of a known generation'};
   let found = false;
   for(const holder of copy.holders){
    for(const gen of holder.generations || []){
     if(gen.contentHash === hash){ gen.invalidatedAt = invalidated; found = true; }
    }
   }
   if(!found) return {stop: 'change_unproven', family: ev.family, detail: 'no snapshot generation has this fingerprint hash'};
  }else return {stop: 'change_unproven', family: ev.family, detail: 'this family is not composed from the journal evidence yet'};
 }
 return {item: copy};
}

export function journalApply({operation, snapshotItems, sourcePin, repo, resolve, assess, spellingsOf, classified}){
 const noted = classified || [];
 const byFilm = new Map((snapshotItems || []).filter(it => it?.film).map(it => [it.film, it]));
 return async groups => {
  const plans = [];
  const touched = new Map();
  for(const group of groups){
   for(const ev of group.events || []){
    const disposition = FAMILY_DISPOSITION[ev.family] || 'unresolved';
    const filmId = ev.evidence?.filmId ?? null;
    if(disposition === 'unresolved') throw failed('unresolved_family', ev.family + (filmId ? ' ' + filmId : ''));
    if(disposition === 'outside_scope'){
     noted.push({commitId: group.commitId, family: ev.family, filmId, disposition, applied: false, reason: ev.family === 'stage' ? 'aux_stage_not_inventoried' : 'outside_shadow_import'});
     throw failed('outside_scope', ev.family);
    }
    if(!byFilm.has(filmId)) throw failed('change_unproven', 'film not in the completed snapshot: ' + filmId);
    if(!touched.has(filmId)) touched.set(filmId, []);
    touched.get(filmId).push(ev);
   }
  }
  for(const [filmId, events] of [...touched.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1)){
   const composed = applyJournalEvidence(byFilm.get(filmId), events);
   if(composed.stop) throw failed(composed.stop, filmId + (composed.detail ? ' ' + composed.detail : ''));
   const planned = await planOneFilm({repo, item: composed.item, operation, sourcePin, resolve, assess, spellingsOf});
   if(!planned.ok) throw failed(planned.blocked ? 'plan_blocked' : (planned.code || 'replan_refused'), filmId + (planned.detail ? ' ' + planned.detail : ''));
   if(planned.statements.length) plans.push(planned.plan);
   noted.push({filmId, disposition: 'applied', applied: true, statements: planned.statements.length});
  }
  if(!plans.length) return [];
  const batch = composeImportPlans(plans, {operation});
  if(batch.recovery?.claimable) throw failed('recovery_claim_refused', 'the composed batch must not claim recovery coverage');
  return batch.statements;
 };
}

function controlGate(control, films){
 if(!control) return {problem: 'control_unread'};
 const problems = control.accounting?.problems || [];
 if(problems.includes('mapping_moved')) return {problem: 'mapping_moved'};
 if(control.retry && control.retry.mappingResolved === false) return {problem: 'retry_mapping_unresolved', deferred: control.retry.deferred || []};
 if(control.recovery && (control.recovery.complete === false || (control.recovery.facts || []).length > 0)) return {problem: 'recovery_not_applied', reason: 'G4 owns recovery intent rows; a baseline receipt cannot claim them'};
 const retryFilms = (control.retry?.mapped || []).map(m => m.filmId);
 const missing = films ? retryFilms.filter(id => !films.has(id)) : [];
 if(missing.length) return {problem: 'control_film_uninventoried', films: missing};
 return {problem: null, retry: problems.includes('queue_absent') ? 'retry_absent' : 'checked', recovery: problems.includes('recovery_not_installed') || problems.includes('recovery_revision_absent') ? 'recovery_absent' : 'checked'};
}

async function* tap(source, sink){
 for await(const item of source){ sink.current = item; yield item; }
}

// One bounded loader pass. `write` imports each Film as the reconciler hands it over, one Film at a time.
async function traverse(ctx, pin, {resume = null, write = false, operation = null, sourcePin = null, maxPages = ctx.maxPages} = {}){
 const loaderResume = resume?.loaderVersion ? resume : (resume?.loader || null);
 const options = {...loaderOptions(ctx, pin, ctx.loaderLimits), ...(maxPages ? {maxPages} : {}), ...(loaderResume ? {resume: loaderResume} : {})};
 const sink = {};
 const films = [];
 const costs = {planned: 0, committed: 0, replay: 0, refused: 0, statements: 0, bytes: 0, reads: 0, readBytes: 0};
 const inventory = L.createInventory({...options, resolve: ctx.resolve});
 let stopped = null;
 const onFilm = write ? async ({film, out, error}) => {
  const item = sink.current;
  if(!item || item.film !== film){ stopped = {problem: 'traversal_mismatch', film}; throw failed('traversal_mismatch', String(film)); }
  films.push(structuredClone(item));
  if(!film || error) return;
  const planned = await planOneFilm({repo: ctx.repo, item, operation, sourcePin, resolve: ctx.resolve, assess: ctx.assess, spellingsOf: ctx.spellingsOf});
  costs.planned++;
  if(!planned.ok){ stopped = planned; costs.refused++; throw failed(planned.code || 'plan_refused', planned.detail || film); }
  if(!planned.statements.length){ costs.replay++; return; }
  const res = await ctx.repo.importHistorical(historicalInput({filmId: film, item, operation, sourcePin, resolve: ctx.resolve, assess: ctx.assess, spellingsOf: ctx.spellingsOf, expected: planned.plan.expected}));
  if(!res.ok){ stopped = {filmId: film, code: res.refusal || res.code, detail: res.detail}; costs.refused++; throw failed(res.refusal || 'import_refused', film); }
  costs.committed += res.wrote ? 1 : 0;
  costs.replay += res.wrote ? 0 : 1;
  costs.statements += res.accounting?.statements || planned.statements.length;
  costs.bytes += res.accounting?.bytes || 0;
  costs.reads += res.accounting?.reads || 0;
  costs.readBytes += res.accounting?.readBytes || 0;
 } : async ({film}) => { if(sink.current && sink.current.film === film) films.push(structuredClone(sink.current)); };
 const progress = {};
 let reconcile = null, error = null;
 try{
  reconcile = await (await import('./film-prediction-reconciler.js')).reconcileCorpus(tap(inventory.items, sink), {resolve: ctx.resolve, assess: ctx.assess, onFilm, resume: resume?.p4 || null, progress});
 }catch(e){ error = e; }
 const loader = inventory.report();
 const checkpoint = loader.checkpoint && progress.snapshot ? L.dryRunCheckpointOf(loader.checkpoint, progress.snapshot()) : null;
 return {reconcile, loader, error, stopped, films, costs, checkpoint, work: loader.work || null};
}

// The offline cycle. A review binds an operation and does not write. A commit writes one Film at a time and mints the baseline
// receipt only when a confirming traversal has the same manifest, the same counts and proven coverage. The stored acknowledgement
// is checked before any write. Journal catch-up applies evidence onto the snapshot artifact or stops without moving the ack.
export async function runOfflineCycle(ctx){
 if(!ctx || !ctx.legacyDb || !ctx.relationalDb || typeof ctx.mappingDigest !== 'string' || !ctx.compatibility?.pin || !ctx.repo) throw failed('cycle_input_required', 'legacyDb, relationalDb, repo, mappingDigest and compatibility.pin');
 const opened = await inventoryPin(ctx);
 if(opened.moved) return {phase: 'review', problem: 'mapping_moved', observed: opened.observed, receipt: null, wrote: false};
 const migration = ctx.control || await MC.readControl(ctx.relationalDb);
 const {sourcePin, pin} = opened;
 const bound = ctx.operation ? SB.verifyOperation(ctx.operation) : null;
 const storedEarly = bound ? await ackLedger(ctx.relationalDb).read(bound.token.passId) : null;
 if(storedEarly && storedEarly.bindingDigest !== bound.digest){
  return {phase: 'review', problem: 'binding_mismatch', storedBinding: storedEarly.bindingDigest, receipt: null, wrote: false};
 }
 if(storedEarly && sourcePin.inventoryDigest !== bound.token.source.inventoryDigest){
  return {phase: 'review', problem: 'snapshot_moved', receipt: null, wrote: false};
 }
 // A reviewed operation may be imported one page at a time. The receipt waits until a confirming full traversal matches it.
 if(!storedEarly && bound && ctx.commit){
  if(sourcePin.inventoryDigest !== bound.token.source.inventoryDigest) return {phase: 'review', problem: 'snapshot_moved', receipt: null, wrote: false};
  const fresh = await traverse(ctx, pin, {write: false, maxPages: null});
  const freshBaseline = L.baselineCountsOf({reconcile: fresh.reconcile, loader: fresh.loader});
  const freshReview = reviewBaseline({control: migration, sourcePin, baseline: freshBaseline, limits: ctx.journalLimits});
  if(!freshReview.ok || freshReview.operation.digest !== bound.digest) return {phase: 'review', problem: freshReview.ok ? 'snapshot_moved' : freshReview.problem, receipt: null, wrote: false};
  const control = await L.loadControlState({db: ctx.legacyDb, resolve: ctx.resolve, pin, limits: ctx.loaderLimits});
  const gate = controlGate(control, null);
  if(gate.problem && gate.problem !== 'control_film_uninventoried') return {phase: 'review', problem: gate.problem, receipt: null, wrote: false, control: gate};
  const writePass = await traverse(ctx, pin, {resume: ctx.resume || null, write: true, operation: bound, sourcePin});
  const partial = {phase: writePass.loader?.status === 'holdpoint' ? 'holdpoint' : 'import', problem: writePass.stopped?.code || writePass.stopped?.problem || writePass.loader?.status || null, receipt: null, wrote: writePass.costs.committed > 0, checkpoint: writePass.checkpoint, snapshotItems: writePass.films, costs: {import: writePass.costs, review: writePass.work}, sourcePin};
  if(writePass.stopped || writePass.error || writePass.loader?.status !== 'complete') return partial;
  const confirm = await traverse(ctx, pin, {write: false, maxPages: null});
  const confirmed = L.baselineCountsOf({reconcile: confirm.reconcile, loader: confirm.loader});
  if(confirmed.problem || confirmed.extra?.manifestDigest !== bound.manifestDigest) return {...partial, phase: 'import', problem: 'import_diverged', wrote: writePass.costs.committed > 0};
  const done = completedReceipt(bound, confirmed.counts);
  const base = {receipt: done.receipt, review: {ok: true, operation: bound, receipt: done.receipt, go: done.go, counts: confirmed.counts}, wrote: writePass.costs.committed > 0, snapshotItems: confirm.films, costs: {import: writePass.costs, review: confirm.work}, sourcePin};
  if(!ctx.consume) return {phase: 'committed', ...base};
  const classified = [];
  const apply = journalApply({operation: bound, snapshotItems: ctx.snapshotItems || confirm.films, sourcePin, repo: ctx.repo, resolve: ctx.resolve, assess: ctx.assess, spellingsOf: ctx.spellingsOf, classified});
  try{
   const consumed = await SB.consumeJournal({db: ctx.relationalDb, ledger: ackLedger(ctx.relationalDb), apply, operation: bound, baselineReceipt: done.receipt, now: ctx.now || (() => new Date().toISOString())});
   return {phase: 'consume', ...base, consume: {status: consumed.status, acknowledgedToWatermark: consumed.acknowledgedToWatermark, cutoverReady: consumed.cutoverReady, ack: consumed.ack, report: consumed.report, classified}};
  }catch(error){
   return {phase: 'consume', ...base, receipt: null, problem: error.code || 'consume_failed', detail: String(error.message || error), consume: {status: error.code || 'stopped', classified}};
  }
 }
 const reviewPass = await traverse(ctx, pin, {resume: ctx.resume || null, write: false});
 const baseline = L.baselineCountsOf({reconcile: reviewPass.reconcile, loader: reviewPass.loader});
 const review = reviewBaseline({control: migration, sourcePin, baseline, limits: ctx.journalLimits});
 const report = {phase: 'review', sourcePin, baseline, review, receipt: null, wrote: false, dry: {status: reviewPass.loader?.status, reason: reviewPass.loader?.reason || null, error: reviewPass.error ? String(reviewPass.error.message || reviewPass.error) : null}, costs: {review: reviewPass.work, import: null}, checkpoint: reviewPass.checkpoint, snapshotItems: reviewPass.films};
 if(!storedEarly && (!review.ok || reviewPass.loader?.status !== 'complete')) return report;
 if(!storedEarly && bound && bound.digest !== review.operation.digest) return {...report, problem: 'snapshot_moved', wrote: false};
 const operation = storedEarly ? bound : review.operation;
 const ledgerPass = operation.token.passId;
 const stored = storedEarly || await ackLedger(ctx.relationalDb).read(ledgerPass);
 if(stored && stored.bindingDigest !== operation.digest) return {...report, problem: 'binding_mismatch', storedBinding: stored.bindingDigest, wrote: false};
 const control = await L.loadControlState({db: ctx.legacyDb, resolve: ctx.resolve, pin, limits: ctx.loaderLimits});
 report.control = controlGate(control, new Set(reviewPass.films.map(it => it.film).filter(Boolean)));
 if(report.control.problem) return {...report, problem: report.control.problem, wrote: false};
 if(!ctx.commit && !stored) return report;
 if(!ctx.commit && stored && !ctx.consume) return report;
 const writePass = ctx.commit ? await traverse(ctx, pin, {resume: ctx.resume || null, write: true, operation, sourcePin}) : null;
 if(writePass){
  report.wrote = writePass.costs.committed > 0;
  report.costs.import = writePass.costs;
  report.snapshotItems = writePass.films.length ? writePass.films : report.snapshotItems;
  report.checkpoint = writePass.checkpoint || report.checkpoint;
  if(writePass.stopped || writePass.error || writePass.loader?.status !== 'complete'){
   report.phase = writePass.loader?.status === 'holdpoint' ? 'holdpoint' : 'import';
   report.problem = writePass.stopped?.code || writePass.stopped?.problem || writePass.loader?.status || 'import_incomplete';
   report.receipt = null;
   return report;
  }
  const confirmed = L.baselineCountsOf({reconcile: writePass.reconcile, loader: writePass.loader});
  if(!stored && (confirmed.problem || confirmed.extra?.manifestDigest !== operation.manifestDigest || confirmed.counts.films !== review.counts.films || confirmed.counts.inventoried !== review.counts.inventoried || confirmed.counts.recorded !== review.counts.recorded)){
   return {...report, phase: 'import', problem: 'import_diverged', receipt: null};
  }
 }
 if(!ctx.consume && !stored){
  const done = completedReceipt(operation, review.counts);
  report.receipt = done.receipt;
  report.review = {...review, receipt: done.receipt, go: done.go, operation};
  report.phase = 'committed';
  return report;
 }
 const done = stored ? null : completedReceipt(operation, review.counts);
 const classified = [];
 const apply = journalApply({operation, snapshotItems: ctx.snapshotItems || report.snapshotItems, sourcePin, repo: ctx.repo, resolve: ctx.resolve, assess: ctx.assess, spellingsOf: ctx.spellingsOf, classified});
 try{
  const consumed = await SB.consumeJournal({db: ctx.relationalDb, ledger: ackLedger(ctx.relationalDb), apply, operation, baselineReceipt: done ? done.receipt : null, now: ctx.now || (() => new Date().toISOString())});
  report.phase = 'consume';
  report.receipt = done ? done.receipt : stored.baselineReceipt;
  report.review = {...review, operation, receipt: report.receipt, go: done ? done.go : null};
  report.consume = {status: consumed.status, acknowledgedToWatermark: consumed.acknowledgedToWatermark, cutoverReady: consumed.cutoverReady, ack: consumed.ack, report: consumed.report, classified};
  return report;
 }catch(error){
  report.phase = 'consume';
  report.problem = error.code || 'consume_failed';
  report.detail = String(error.message || error);
  report.receipt = null;
  report.consume = {status: error.code || 'stopped', classified};
  return report;
 }
}
