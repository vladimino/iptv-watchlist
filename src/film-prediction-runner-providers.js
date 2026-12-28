// ADR 0245, node P11a (package W2): the three injected providers the DORMANT film_id runner (P6) requires and does not own: the input reader, the ADR 0035 compatibility verdict and the
// observation of the decision facts. INERT: nothing in the Worker or the scripts imports this module; P11 composes it. It only READS (no write, no R2, no network, no model) and adds no rule of its own: the
// material input is the P3 adapter, the fingerprint rule is the Predictions domain's own composition (`predictionFreshnessWith` of src/enrichment.js, injected), the material basis comparison is the P3 one.
import {readModelInputs,basisFromRow,compareBasisProof} from './prediction-model-input.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {sha256Hex} from './sha256-sync.js';

export class RunnerProviderError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='RunnerProviderError';this.code=code;}}
const database=db=>{if(!db||typeof db.prepare!=='function')throw new RunnerProviderError('d1_binding_required');return db;};
const TARGET_KEYS=Object.freeze(['fingerprintSchemaVersion','fingerprintPromptVersion','predictionPromptVersion']);

// ---- input reader: `readInputs(filmIds) -> Map filmId -> record` is the P3 batch reader as it is. A failure of the shared authority throws (never an empty or "unknown" batch that would look like idle work).
export function createInputReader(db){
 const env={DB:database(db)};
 return filmIds=>readModelInputs(env,filmIds);
}

// ---- compatibility verdict ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The stored generation in the shape the ADR 0035 fingerprint rule reads: the D1 columns are the authority for hash, versions and invalidation, the content supplies only the features the selectors read.
const generationFingerprint=(generation,features)=>({fingerprintHash:generation.row.fingerprint_hash,fingerprintSchemaVersion:generation.row.schema_version,fingerprintPromptVersion:generation.row.prompt_version,
 invalidatedAt:generation.row.invalidated_at,plotMechanics:Array.isArray(features.plotMechanics)?features.plotMechanics:undefined,
 execution:features.execution!==null&&typeof features.execution==='object'&&!Array.isArray(features.execution)?features.execution:undefined});

// `rule()` answers {target:{fingerprintSchemaVersion,fingerprintPromptVersion,predictionPromptVersion}, usable(fingerprint,genres) -> boolean, weak?(fingerprint) -> boolean}: the code's target, "may this stored fingerprint be reused" and "is it too thin to be worth reusing".
// `recovery` is the CANONICAL recovery provider (`deniesFingerprint({filmId,generationId,fingerprintHash}) -> boolean`, the shape of src/prediction-view-reader.js); it is required, never assumed empty.
// The verdict is `generate`, `reuse` of the exact current (else bound) occurrence, or `unknown` with a reason: the runner skips an unknown Film and never regenerates it silently.
export function createCompatibilityProvider({db,repository,rule,recovery}){
 const env={DB:database(db)};
 if(!repository||typeof repository.readGeneration!=='function')throw new RunnerProviderError('repository_required');
 if(typeof rule!=='function')throw new RunnerProviderError('rule_required');
 if(!recovery||typeof recovery.deniesFingerprint!=='function')throw new RunnerProviderError('recovery_required');
 const unknown=reason=>({verdict:'unknown',reason}),generate=reason=>({verdict:'generate',reason});
 return async({filmId,pointer,record,context})=>{
  const current=await rule();
  // the rule answers for the code's target only: a run prepared for another contract cannot be judged by it
  if(!current?.target||TARGET_KEYS.some(key=>current.target[key]!==context?.[key]))return unknown('target_mismatch');
  // no current prediction (absent) or a conflict pointer: there is nothing a reuse could bind to
  if(pointer?.state==='absent'||pointer?.state==='conflict')return generate('no_current_prediction');
  if(pointer?.state!=='present')return unknown('pointer_unreadable');
  const eventId=pointer.currentGenerationId??pointer.boundGenerationId;
  if(!eventId)return unknown('no_generation');
  const generation=await repository.readGeneration(filmId,eventId);
  if(generation?.state!=='present')return unknown('generation_unreadable');
  if(generation.invalidated!==false)return generate('invalidated');
  let features;try{features=JSON.parse(generation.content.features_json);}catch{return unknown('content_unreadable');}
  if(!features||typeof features!=='object'||Array.isArray(features))return unknown('content_unreadable');
  const denied=recovery.deniesFingerprint({filmId,generationId:eventId,fingerprintHash:generation.row.fingerprint_hash});
  if(typeof denied!=='boolean')return unknown('recovery_unproven');
  if(denied)return generate('recovery_denied');
  if(current.usable(generationFingerprint(generation,features),record?.modelMetadata?.genres??null)!==true)return generate('contract_stale');
  // AIR-1233: a thin stored fingerprint is generated anew, so a recalculation can improve the film's facts and confidence instead of carrying the gaps over
  if(current.weak){
   let evidence=features.evidence;try{if(generation.row.evidence_json)evidence=JSON.parse(generation.row.evidence_json);}catch{return unknown('content_unreadable');}
   if(current.weak({...features,evidence,fingerprintHash:generation.row.fingerprint_hash})===true)return generate('weak_fingerprint');
  }
  // decision 7: a proven change of the material input since this generation makes it stale. An unknown legacy basis is neither fresh by claim nor stale by that fact (B1).
  const basis=generation.basis?.generated_with??generation.basis?.observed_baseline??null;
  if(basis&&(await compareBasisProof(env,filmId,basisFromRow(basis),record)).status==='changed')return generate('material_changed');
  return {verdict:'reuse',eventId,hash:generation.row.fingerprint_hash,schema:generation.row.schema_version};
 };
}

// The Worker's binding of `rule`: the names belong to src/enrichment.js in the bundle and are looked up at call time. The legacy recovery overlay is NOT read (the canonical provider above is the recovery fact).
export function workerFingerprintRule(){
 return async()=>{
  const freshness=await predictionFreshnessWith(NO_RECOVERY_OVERLAY,null,{excluded:true});
  return {target:freshness.target,usable:(fingerprint,genres)=>freshness.fingerprintUsable(fingerprint,genres),
   // weak = its own declared confidence is low, or the ADR 0129 derivation over its evidence is (the level the owner sees)
   // a legacy record without evidence has no derivation: only its declared level counts
   weak:fingerprint=>{if(fingerprint.confidence==='low')return true;const derived=assessPredictionConfidence(fingerprint);return derived.status==='evidenced'&&derived.level==='low';}};
 };
}

// ---- observation --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The recovery state is the revision of the recovery family (bumped by its own triggers on every write). The provider state is the digest of one revision token PER relation the selection was computed over; each
// owning domain supplies its own token (`async({context,profile}) -> string`). Every source is required and a missing, empty or failing one refuses the whole observation: an unobserved relation is never "unmoved".
export const PROVIDER_SOURCES=Object.freeze(['admission','availability','membership','watched','need']);
const REVISION_SQL='SELECT revision FROM prediction_recovery_revision WHERE id=1';
// The recovery state of named Films: their active intents that had not expired at `since` (the manifest's start, so a later expiry alone changes nothing). One statement over the active-intent index.
const INTENTS_SQL="SELECT i.canonical_film_id AS film_id, i.cohort_id AS cohort_id, i.mode AS mode, i.prediction_token AS token FROM prediction_recovery_intent i JOIN prediction_recovery_cohort c ON c.cohort_id=i.cohort_id AND c.state='active' WHERE i.canonical_film_id IN (SELECT value FROM json_each(?)) AND i.state='active' AND i.expires_at>? ORDER BY i.canonical_film_id, i.cohort_id";
export function createObservationProvider({db,sources}){
 database(db);
 for(const name of PROVIDER_SOURCES)if(typeof sources?.[name]!=='function')throw new RunnerProviderError('source_required',name);
 return Object.freeze({
  // {filmId: digest} for the Films that have such an intent; a Film without one is absent.
  async recoveryStates(filmIds,since){
   if(!filmIds.length)return {};
   const out=await db.prepare(INTENTS_SQL).bind(JSON.stringify(filmIds),since).all();
   if(!out||out.success===false||!Array.isArray(out.results))throw new RunnerProviderError('recovery_intents_unreadable');
   const by={};for(const row of out.results)(by[row.film_id]??=[]).push([row.cohort_id,row.mode,row.token]);
   return Object.fromEntries(Object.entries(by).map(([id,rows])=>[id,sha256Hex(canonicalJson(rows))]));
  },
  async read(pins){
   const row=await db.prepare(REVISION_SQL).first();
   if(!Number.isInteger(row?.revision))throw new RunnerProviderError('recovery_revision_unreadable');
   const tokens={},got=await Promise.allSettled(PROVIDER_SOURCES.map(async name=>sources[name](pins)));
   for(const [at,name] of PROVIDER_SOURCES.entries()){
    if(got[at].status==='rejected')throw got[at].reason;
    const token=got[at].value;
    if(typeof token!=='string'||!token)throw new RunnerProviderError('source_unavailable',name);
    tokens[name]=token;
   }
   return {recoveryRevision:'recovery:'+row.revision,providerRevision:sha256Hex(canonicalJson(tokens))};
  },
 });
}

// The availability source (gate X3): the publication fence of the priority read. `read` is the priority read of that gate; an unavailable publication is no token, a neutral one is a stated state of its pin.
export function availabilitySource({db,read,now=()=>Date.now()}){
 database(db);
 return async()=>{
  const got=await read(db,{nowMs:now()});
  if(got?.status==='ok')return sha256Hex(canonicalJson({basis:got.basis,fence:got.fence}));
  if(got?.status==='neutral')return sha256Hex(canonicalJson({basis:'neutral',reason:got.reason,pin:got.pin}));
  return null;
 };
}
