// AIR-891 (ADR 0245 node P11a, package W5): the runtime assembly of the film.id Predictions authority. It owns no rule and no storage: it composes the P5 planner with its providers, the P6 runner and its
// providers, the model view and the canonical recovery facts from the modules that own them. The Worker reaches it only behind the serving marker route `film_id` (src/film-prediction-wiring.js).
// The pure legacy contracts and the ADR 0035 freshness rule belong to src/enrichment.js and are injected by the caller.
import {createSelectionPlanner} from './film-prediction-selection.js';
import {admissionProvider,canonicalPolicyRelation} from './film-prediction-admission-provider.js';
import {readAvailabilityPriority} from './film-prediction-availability-provider.js';
import {membershipProvider,watchedProvider,recoveryProvider,basisProvider,needProvider} from './film-prediction-work-providers.js';
import {createInputReader,createCompatibilityProvider,createObservationProvider,availabilitySource} from './film-prediction-runner-providers.js';
import {createFilmPredictionRunner} from './film-prediction-runner.js';
import {createFilmPredictionRepository} from './film-prediction-repository.js';
import {coalescedReads} from './d1-read-coalescer.js';
import {createServingCutover} from './film-prediction-serving.js';
import {DISCOVERY_ORDER_EXPR} from './film-discovery-order.js';
import {assertBatchInput} from './prediction-model-input.js';
import {synopsisLanguageOnlyMany} from './prediction-synopsis-change.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {sha256Hex} from './sha256-sync.js';
import {madridDayKey} from './domain/orchestration-policy.js';
import {readSchemaFact} from './schema-fact.js';
import {ACTIVE_PROFILE_SQL} from './prediction-profile-store.js';

export class FilmRuntimeError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='FilmRuntimeError';this.code=code;}}

const rowsOf=db=>async(sql,binds=[])=>{const out=await db.prepare(sql).bind(...binds).all();if(!out||out.success===false||!Array.isArray(out.results))throw new FilmRuntimeError('read_incomplete');return out.results;};
const parse=value=>{try{const out=JSON.parse(value);return out&&typeof out==='object'?out:null;}catch{return null;}};

// ---- canonical recovery facts -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const REVISION_SQL='SELECT revision FROM prediction_recovery_revision WHERE id=1';
const DENIALS_SQL=nowIso=>`SELECT i.canonical_film_id AS film_id, i.mode AS mode, p.version_id AS version_id FROM prediction_recovery_intent i JOIN prediction_recovery_cohort c ON c.cohort_id=i.cohort_id AND c.state='active' JOIN film_prediction_pointer p ON p.film_id=i.canonical_film_id AND p.state='present' JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE i.state='active' AND i.expires_at>'${nowIso}' AND i.prediction_token IN (v.generated_at||'|'||v.bound_fingerprint_hash||'|'||ifnull(json_extract(v.payload_json,'$.tasteProfileHash'),''), v.generated_at||'|'||v.bound_fingerprint_hash||'|'||v.profile_hash)`;
// A scalar of the stored basis (generated_with, else observed_baseline) that differs from the Film's current material value. An unknown value on either side is not a change (B1); credits and title need a holder proof and are not judged here.
// One pass over the predicted Films: a row per differing scalar (a NULL stored digest compares as unknown).
const STORED_DIGEST=`CASE f.field ${['year','runtime','synopsis','genres'].map(name=>`WHEN '${name}' THEN b.${name}_digest`).join(' ')} END`;
export const MATERIAL_SQL=`SELECT p.film_id AS film_id, p.version_id AS version_id, f.field AS field, ${STORED_DIGEST} AS stored, f.value_digest AS current FROM film_prediction_pointer p CROSS JOIN film_prediction_basis b ON b.id=(SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id=p.film_id AND b2.version_id=p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1) CROSS JOIN film_metadata_field f ON f.film_id=p.film_id AND f.field IN ('year','runtime','synopsis','genres') WHERE p.state='present' AND b.basis_version=1 AND ${STORED_DIGEST}<>f.value_digest`;

// AIR-1313 (ADR 0336): from schema 128 the triggers of migration 0128 keep the differing scalars in `film_stale_prediction_input` (the same rows as MATERIAL_SQL), so every reader reads them and nothing is
// reused across requests. The synopsis excusal is computed at read.
export const STALE_SQL='SELECT film_id,version_id,field,stored_digest AS stored,current_digest AS current FROM film_stale_prediction_input';
// The table alone is not enough: a partly applied 0128 would read as "nothing is stale". The file raises the version last, after the triggers and the fill; the version never goes back.
const staleInstalled=db=>readSchemaFact(db,'film_stale_prediction_input',async()=>(await rowsOf(db)("SELECT 1 AS x FROM schema_contract WHERE id=1 AND version>=128 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='film_stale_prediction_input')")).length>0);

// FALLBACK before migration 0128: the pass over every predicted Film, with the reuse of a finished result for a short time in the ISOLATE on page reads (owner decision: a prediction may be hidden up to a
// minute after a material change). Only a finished result is kept, never a pending read: one request must not wait on another request's I/O. A failed pass is not kept.
// RETIREMENT: once 0128 is applied and accepted on production (the version never goes back), remove MATERIAL_SQL, STORED_DIGEST, this memo, MATERIAL_READ_TTL_MS, `materialTtlMs`, the `MATERIAL_READ`
// flag of src/enrichment.js and the probe.
export const MATERIAL_READ_TTL_MS=60000;
const materialMemo=new WeakMap();
async function materiallyStaleVersions(rows,sql){
 const differing=await rows(sql);
 const synopsis=differing.filter(row=>row.field==='synopsis');
 const excused=synopsis.length?await synopsisLanguageOnlyMany(rows,synopsis.map(row=>({filmId:row.film_id,storedDigest:row.stored,currentDigest:row.current}))):[];
 return new Map(differing.filter(row=>row.field!=='synopsis').concat(synopsis.filter((row,at)=>!excused[at])).map(row=>[row.film_id,row.version_id]));
}

export async function canonicalRecoveryProvider(db,{nowMs=Date.now(),materialTtlMs=0}={}){
 const rows=rowsOf(db),revisionOf=async()=>{const [row]=await rows(REVISION_SQL);if(!Number.isInteger(row?.revision))throw new FilmRuntimeError('recovery_revision_unreadable');return 'recovery:'+row.revision;};
 const revision=await revisionOf();
 const denied=new Map();
 for(const row of await rows(DENIALS_SQL(new Date(nowMs).toISOString())))denied.set(row.film_id,row);
 const binding=db?.[Symbol.for('iptv.d1.binding')]??db,kept=materialTtlMs>0?materialMemo.get(binding):null;
 let stale=kept&&nowMs>=kept.at&&nowMs-kept.at<materialTtlMs?kept.stale:null;
 // a kept fallback result is used before the probe, so an isolate asks about the schema at most once a minute before the apply
 if(!stale){
  if(await staleInstalled(db))stale=await materiallyStaleVersions(rows,STALE_SQL);
  else{stale=await materiallyStaleVersions(rows,MATERIAL_SQL);if(materialTtlMs>0)materialMemo.set(binding,{at:nowMs,stale});}
 }
 const observed={coverage:'canonical',ready:true,revision};
 return Object.freeze({...observed,size:denied.size,
  deniesPrediction:({filmId,versionId})=>denied.get(filmId)?.version_id===versionId,
  deniesFingerprint:({filmId})=>denied.get(filmId)?.mode==='fingerprint_and_prediction',
  materiallyStale:({filmId,versionId})=>stale.get(filmId)===versionId,
  // The same verdicts as one list, for a page that must exclude them before its LIMIT.
  staleVersions:()=>[...stale].map(([filmId,versionId])=>filmId+'|'+versionId),
  observe:async()=>({...observed,revision:await revisionOf()}),
 });
}

// ---- selection context and planner --------------------------------------------------------------------------------------------------------------------------------------------------------------------------
export async function selectionContext(db,{profile,target,nowMs=Date.now()}){
 if(!profile||!target)throw new FilmRuntimeError('selection_context_unavailable');
 const [epg]=await rowsOf(db)('SELECT programme_run_id AS run FROM published_epg_authority WHERE id=1');
 return {now:nowMs,profileHash:profile.profileHash,profileVersion:profile.version,fingerprintSchemaVersion:target.fingerprintSchemaVersion,fingerprintPromptVersion:target.fingerprintPromptVersion,predictionPromptVersion:target.predictionPromptVersion,programmeRunId:epg?.run??null};
}

// The ADR 0035 residual verdict of the planner: `rule()` is the Worker's freshness rule of the active profile (recovery excluded, it is a planner relation of its own). Missing work has nothing to judge.
// `migration` (the M2 share): a present prediction that is stale only by a profile, schema or prompt difference, with no independent proven refresh reason.
const VERDICT_SQL=`SELECT j.value AS film_id, v.payload_json AS payload, g.fingerprint_hash AS hash, g.schema_version AS schema, g.prompt_version AS prompt, g.invalidated_at AS invalidated, c.features_json AS features, m.genres_json AS genres
 FROM json_each(?) j JOIN film_prediction_pointer p ON p.film_id=j.value AND p.state='present' JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id
 JOIN film_prediction_fingerprint_generation g ON g.film_id=p.film_id AND g.generation_event_id=p.current_fingerprint_generation_id JOIN film_prediction_fingerprint c ON c.film_id=g.film_id AND c.fingerprint_hash=g.fingerprint_hash LEFT JOIN film_metadata m ON m.film_id=p.film_id`;
// The stored facts of one row of VERDICT_SQL as the rule reads them: null when the prediction or its current fingerprint cannot be read.
function verdictInputs(row){
 const prediction=row&&parse(row.payload),features=row&&parse(row.features);
 if(!prediction||!features)return null;
 return {prediction,fingerprint:{...features,fingerprintHash:row.hash,fingerprintSchemaVersion:row.schema,fingerprintPromptVersion:row.prompt,invalidatedAt:row.invalidated},genres:parse(row.genres)??[]};
}

// AIR-1192: what a profile publication would do to the current predictions, with the SAME rule selection applies (`work` of the freshness rule, recovery excluded). `currentRule` is the active
// profile's rule, `nextRule` the rule of the profile not yet published. Read only: keyset pages over the present pointers, nothing stored. `alreadyStale` are not current today (they wait for work
// whatever is published); the other three partition the predictions that are current today. Material-basis and recovery refreshes do not depend on the profile and are not counted.
export const IMPACT_PAGE=200;
const PRESENT_PAGE_SQL="SELECT film_id FROM film_prediction_pointer WHERE state='present' AND film_id>? ORDER BY film_id LIMIT ?";
export async function profileImpactCounts(env,{currentRule,nextRule}){
 const db=env.DB;
 let rowsRead=0,measured=true,after='';
 const read=async(sql,args)=>{const out=await db.prepare(sql).bind(...args).all();if(Number.isFinite(out.meta?.rows_read))rowsRead+=out.meta.rows_read;else measured=false;return out.results||[];};
 const counts={predictions:0,unaffected:0,affected:0,unknownFeatures:0,alreadyStale:0},reasons={};
 const fresh=answer=>answer?.outcome==='current'||answer?.outcome==='compatible';
 for(;;){
  const ids=(await read(PRESENT_PAGE_SQL,[after,IMPACT_PAGE])).map(row=>row.film_id);
  if(!ids.length)break;
  after=ids[ids.length-1];
  const stored=new Map((await read(VERDICT_SQL,[JSON.stringify(ids)])).map(row=>[row.film_id,row]));
  for(const id of ids){
   counts.predictions++;
   const facts=verdictInputs(stored.get(id));
   if(!facts||!fresh(currentRule.work(facts.prediction,facts.fingerprint,facts.genres))){counts.alreadyStale++;continue;}
   const next=nextRule.work(facts.prediction,facts.fingerprint,facts.genres);
   if(fresh(next)){counts.unaffected++;continue;}
   counts[next?.reason==='film_features_unknown'?'unknownFeatures':'affected']++;
   const reason=next?.reason??'unknown';reasons[reason]=(reasons[reason]||0)+1;
  }
  if(ids.length<IMPACT_PAGE)break;
 }
 return {state:'computed',...counts,reasons,rowsRead:measured?rowsRead:null};
}

export function plannerVerdicts(db,rule){
 return async facts=>{
  const out=new Map(),present=facts.filter(fact=>fact.pointerState==='present');
  for(const fact of facts)if(fact.pointerState!=='present')out.set(fact.filmId,{verdict:'stale',migration:false});
  if(!present.length)return out;
  const current=await rule(),stored=new Map((await rowsOf(db)(VERDICT_SQL,[JSON.stringify(present.map(fact=>fact.filmId))])).map(row=>[row.film_id,row]));
  for(const fact of present){
   const facts=verdictInputs(stored.get(fact.filmId));
   // no readable current generation: the refresh is already proven by the planner, only its class is asked
   if(!facts){if(fact.refreshProven)out.set(fact.filmId,{verdict:'stale',migration:false});continue;}
   const answer=current.work(facts.prediction,facts.fingerprint,facts.genres);
   if(!answer)continue;
   const stale=answer.outcome!=='current'&&answer.outcome!=='compatible';
   out.set(fact.filmId,{verdict:stale?'stale':'compatible',migration:stale&&!fact.refreshProven});
  }
  return out;
 };
}

// Before migration 0120 there are no release facts to read.
const releaseInstalled=db=>readSchemaFact(db,'film_release',async()=>!!await db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='film_release'").bind().first());
export async function buildPlanner(db,{context,rule,now,censusSlice}){
 const nowMs=context.now,priority=await readAvailabilityPriority(db,{nowMs});
 // an unavailable publication never reads as "nobody is Hot"
 if(priority.status==='unavailable')throw new FilmRuntimeError('availability_unavailable',priority.reason);
 return createSelectionPlanner(db,{verdictOf:plannerVerdicts(db,rule),censusSlice,now:now??(()=>nowMs),providers:{
  admission:admissionProvider({orderExpr:DISCOVERY_ORDER_EXPR,policy:canonicalPolicyRelation(),releaseToday:await releaseInstalled(db)?madridDayKey(nowMs):null}),...(priority.providers||{}),
  membership:membershipProvider(),watched:watchedProvider(),recovery:recoveryProvider({nowMs}),basis:basisProvider(),need:needProvider({nowMs,context})}});
}

// The input digest of each Film as it stands now, for the read-only dry run of a submit. A Film whose input cannot be bound has no digest.
export async function liveInputDigests(db,filmIds){
 const records=filmIds.length?await createInputReader(db)(filmIds):new Map(),out=new Map();
 for(const id of filmIds){const record=records.get(id);if(!record)continue;try{out.set(id,assertBatchInput(record));}catch{/* no digest: the answer says `changed` */}}
 return out;
}

// ---- the observation of the decision facts ------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The relations carry no revision of their own (W2). A source token therefore names the AUTHORITY the relation is read from (its marker, mode and generation), so a moved authority refuses the run. A data change
// inside an authority is not a run-wide move: the runner re-pins each Film's input, pointer and basis at commit time.
const TOKEN_SQL=Object.freeze({
 admission:'SELECT mode, generation FROM film_person_authority WHERE id=1',
 membership:'SELECT mode, generation FROM watchlist_membership_authority WHERE id=1',
 watched:"SELECT state, generation, flip_generation FROM personal_stage WHERE stage='A'",
 need:'SELECT version, profile_hash FROM '+ACTIVE_PROFILE_SQL,
});
export function observationSources(db){
 const rows=rowsOf(db);
 const token=sql=>async()=>sha256Hex(canonicalJson(await rows(sql)));
 return {...Object.fromEntries(Object.entries(TOKEN_SQL).map(([name,sql])=>[name,token(sql)])),availability:availabilitySource({db,read:readAvailabilityPriority})};
}

// ---- the runner ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// `rule()`: {target,usable} of the code (the compatibility provider). `verdictRule()`: the freshness rule of `profile` (the planner). `lazy` planner: hold, submit and complete never select.
export async function createFilmRuntime(env,{contracts,presentation,rule,verdictRule,profile,now=()=>Date.now()}){
 const db=env?.DB;
 if(!db||typeof db.prepare!=='function')throw new FilmRuntimeError('d1_binding_required');
 const repository=createFilmPredictionRepository(db),openedAt=now();
 // AIR-946: the recovery facts cost a read of the material-change rows (before 0128 a pass over every predicted Film) and only the compatibility verdict of `start` and `submit` reads them, so manifest, heartbeat, hold, complete and the dry run of a submit do not load them.
 // They are loaded BEFORE the runner method, never inside the verdict: an unreadable recovery fails the call as before instead of reading as an unknown verdict.
 let facts=null;
 const loadRecovery=async()=>facts??=await canonicalRecoveryProvider(db,{nowMs:openedAt});
 const recovery={deniesFingerprint:args=>facts.deniesFingerprint(args)};
 const context=await selectionContext(db,{profile,target:(await rule()).target,nowMs:now()});
  // the read-only work of a start: reads issued together travel as one batch, one instance per request
 const readDb=coalescedReads(db),reads=Object.freeze({db:readDb,repository:createFilmPredictionRepository(readDb)});
 let built=null;const planner=()=>built??=buildPlanner(readDb,{context,rule:verdictRule,now});
 const inner=createFilmPredictionRunner({db,repository,contracts,presentation,now,reads,
  planner:{select:async args=>(await planner()).select(args),inspect:async(...args)=>(await planner()).inspect(...args)},
  readInputs:createInputReader(readDb),compat:createCompatibilityProvider({db:readDb,repository:reads.repository,rule,recovery}),cutover:createServingCutover(db),
  observation:createObservationProvider({db,sources:observationSources(readDb)})});
 const withRecovery=method=>async args=>{await loadRecovery();return method(args);};
 const runner=Object.freeze({...inner,start:withRecovery(inner.start),submit:withRecovery(inner.submit)});
 return Object.freeze({runner,repository,context,reads});
}

// The runner and the model view read the immutable D1 record of the active version (AIR-1192: after the owner switch that record is itself the authority). Idempotent: an equal record is a replay.
export async function ensureProfileRecord(repository,profile,{journalActive=false}={}){
 const out=await repository.saveProfile({version:profile.version,profileHash:profile.profileHash,body:JSON.stringify(profile.profile),lineage:Array.isArray(profile.lineage)?profile.lineage:null,fence:{control:{journalActive}}});
 if(!out.ok)throw new FilmRuntimeError('profile_record_'+out.refusal,out.detail);
 return out;
}

// ---- the route seam providers -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// What the marker seam lacks for its `film_id` branches. `profileOf(env)` is the active profile, `ruleOf(profile)` the freshness rule of it, `targetOf()` the code's contract versions.
export function seamProviders({profileOf,ruleOf,targetOf,now=()=>Date.now()}){
 const context=async env=>selectionContext(env.DB,{profile:await profileOf(env),target:await targetOf(),nowMs:now()});
 const planner=(env,db)=>{
  const call=name=>async(...args)=>{
   const ctx=name==='inspect'?args[1]:args[0];
   const built=await buildPlanner(db,{context:ctx,rule:async()=>ruleOf(await profileOf(env))});
   return built[name](...args);
  };
  return Object.freeze(Object.fromEntries(['diagnostics','inspect','page'].map(name=>[name,call(name)])));
 };
 return {planner,context,recovery:env=>canonicalRecoveryProvider(env.DB,{nowMs:now(),materialTtlMs:env.MATERIAL_READ==='fresh'?0:MATERIAL_READ_TTL_MS})};
}
