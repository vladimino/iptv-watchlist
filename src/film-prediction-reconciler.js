// AIR-884 (ADR 0245 node P4, Accepted). The OFFLINE comparator and dry-run reconciler of historical prediction holders (decision 9, owner decisions C3 and C3a).
// Nothing in the Worker, the runner, a route, a script or the planner imports this file: tests/film-prediction-reconciler.mjs proves that by import closure. It is PURE: no D1, no R2, no network,
// no model call, no clock and no randomness. It reads stored facts handed to it and returns a decision, a replayable explanation and the exact rows a later writer (P8, L3, owner-gated) would
// store with `recordReconciliation` of the P2 repository. It writes nothing, backfills nothing and chooses no baseline.
//
// Interpretation point (carried from the P0 oracle, flagged for review): a zero applicable denominator makes the coverage-fraction component NOT COMPARABLE (decision 9 step 4). A
// not-comparable component BLOCKS dominance: neither candidate dominates, both stay maxima, and a material disagreement between them is C3a. The alternative (ignore the component) would let a
// `legacy` candidate lose to an `evidenced` one on status alone.
//
// Contract (section numbers are those of ADR 0245):
//  * compareCandidates (9, comparator): N candidates of ONE proven Film, deterministic whatever the input order (candidates are processed in id order and every output is sorted). Steps:
//    1 integrity, 2 compatible over stale, 3 comparability classes, 4 verified-structure quality vector recomputed with the injected assessor (a stored confidenceAssessment is never input),
//    5 declared-evidence tie-break only among verified-equal candidates of one class, 6 maxima of the strict partial order, outcome-equivalence by the lowest canonical hash, otherwise C3a.
//    No timestamp, no raw text length, no predictedRating and no self-reported confidence ever decides a candidate.
//  * reconcileHolders (9, attribution first): every holder key is resolved to exactly one proven film.id (redirect-aware) or FENCED with a typed reason; a fenced holder is never reconciled, adopted or
//    regenerated. Every historical prediction version and every fingerprint generation occurrence receives exactly one record (version-and-generation parity, never by holder or content hash alone).
//    The pointer names the chosen version with the generation it was ORIGINALLY bound to.
//  * mapControlRecords (8): retry or hold records, recovery intents and revision entries keyed by a historical key are mapped to film.id; equal duplicates collapse, differing ones are reported as
//    ambiguous with every source (no timestamp-only winner), a fenced key is reported and mapped to nothing.
//  * reconcileCorpus (9, parity, isolation, bounds): one Film at a time from a (possibly async) iterable; a throw in one Film makes that Film `unavailable` and never touches another; only counters and
//    digest accumulators are kept, so memory does not grow with the number of Films; the manifest digest is reproducible from the inputs alone.
import {sha256Hex} from './sha256-sync.js';
import {canonicalJson} from './catalog-enrichment-plan.js';

export const COMPARATOR_VERSION=1;
export const FENCES=Object.freeze(['identity_unproven','identity_conflict','not_a_film','retired_no_survivor','other_film']);

const STATUS={legacy:0,insufficient:1,evidenced:2};
const LEVEL={low:0,medium:1,high:2};
const ACCESS={none:0,search_snippet:1,partial_text:2,full_text:3};
const ASSESSMENT={legacy:0,missing:0,reported:1};
const INTEGRITY_OK='ok';
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const byId=(a,b)=>a.id<b.id?-1:a.id>b.id?1:0;
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const sign=value=>value>0?1:value<0?-1:0;

export class ReconcilerError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='ReconcilerError';this.code=code;}}

// ---- the stored facts the comparator reads ---------------------------------------------------------------------------------------------------------------------------------------------
// The declared-evidence quality of one stored assessment (ADR 0132, caller-reported, NEVER verified). Only an enum and counts leave this function; the assessment content is not exposed.
// A source counts only when it is a web_research source with a reported access; model_knowledge, metadata and a bare URL without access count as none.
export function declaredEvidenceOf(assessment){
 if(assessment===null||assessment===undefined)return {bestAccess:'none',distinctSources:0,assessment:'missing'};
 if(!plain(assessment)||!Array.isArray(assessment.sources))return {bestAccess:'none',distinctSources:0,assessment:'legacy'};
 let best='none';const refs=new Set();
 for(const source of assessment.sources){
  if(!plain(source)||source.kind!=='web_research'||!Object.hasOwn(ACCESS,source.access)||source.access==='none'||typeof source.ref!=='string'||!source.ref)continue;
  refs.add(source.ref);
  if(ACCESS[source.access]>ACCESS[best])best=source.access;
 }
 return {bestAccess:best,distinctSources:refs.size,assessment:'reported'};
}

// The canonical identity of a prediction body: the same formula as `versionIdOf` of the repository (asserted equal by the test).
export const versionIdOfPayload=payload=>sha256Hex(canonicalJson(payload));

// Integrity and attribution of one stored version (step 1): the body hash verifies, the body belongs to the proven Film, the bound generation exists. Returns 'ok' or the failing reason.
export function integrityOf({filmId,versionId,payload,generation}){
 if(!payload||typeof payload!=='object')return 'payload_missing';
 if(versionIdOfPayload(payload)!==versionId)return 'hash_mismatch';
 if(payload.filmId!==undefined&&payload.filmId!==filmId)return 'foreign_film';
 if(!generation)return 'missing_generation';
 return INTEGRITY_OK;
}

// The quality vector of step 4: the assessor is RECOMPUTED from the bound stored fingerprint evidence map. A missing or unusable evidence map is `legacy` with empty coverage.
export function qualityVectorOf(fingerprint,assess){
 let result=null;
 if(fingerprint!==null&&fingerprint!==undefined){try{result=assess(fingerprint);}catch{result=null;}}
 const coverage=plain(result?.coverage)?result.coverage:{};
 const status=Object.hasOwn(STATUS,result?.status)?result.status:'legacy';
 const level=status==='evidenced'&&Object.hasOwn(LEVEL,result?.level)?result.level:'low';
 const n=value=>Number.isInteger(value)&&value>=0?value:0;
 return {status,level,applicable:n(coverage.keyApplicable),supported:n(coverage.keySupported),mechanicsSupported:n(coverage.mechanicsSupported)};
}

const classKey=c=>[c.klass.fingerprintSchemaVersion,c.klass.fingerprintPromptVersion,c.klass.predictionPromptVersion,c.klass.tasteProfileHash].join('|');
const sameOutcome=(a,b)=>a.outcome.predictedRating===b.outcome.predictedRating&&a.outcome.probability4Plus===b.outcome.probability4Plus&&a.outcome.confidence===b.outcome.confidence;
const declaredTuple=c=>[ACCESS[c.declared.bestAccess]??0,Number.isInteger(c.declared.distinctSources)?c.declared.distinctSources:0,ASSESSMENT[c.declared.assessment]??0];
// A tie among equal-outcome maxima: the lowest canonical content hash, then the holder key, then the id. Deterministic and explainable; it is NOT evidence of quality.
const tieOrder=(a,b)=>cmp(a.versionId,b.versionId)||cmp(a.holderKey,b.holderKey)||cmp(a.id,b.id);

function components(a,b){
 return [
  sign(STATUS[a.status]-STATUS[b.status]),
  sign(LEVEL[a.level]-LEVEL[b.level]),
  a.applicable>0&&b.applicable>0?sign(a.supported*b.applicable-b.supported*a.applicable):null, // integer cross-multiplication of supported/applicable
  sign(a.supported-b.supported),
  sign(a.mechanicsSupported-b.mechanicsSupported),
 ];
}
// Relation of A to B inside one class: 'verified' (A at least as good everywhere, strictly better somewhere), 'declared' (verified-equal, the declared tuple decides) or null.
function dominance(a,b,va,vb){
 if(classKey(a)!==classKey(b))return null;
 const parts=components(va,vb);
 if(parts.some(part=>part===null))return null;
 if(parts.every(part=>part===0)){
  const x=declaredTuple(a),y=declaredTuple(b);
  for(let at=0;at<x.length;at++)if(x[at]!==y[at])return x[at]>y[at]?'declared':null;
  return null;
 }
 return parts.every(part=>part>=0)&&parts.some(part=>part>0)?'verified':null;
}

function validCandidate(c){
 return plain(c)&&typeof c.id==='string'&&c.id&&typeof c.holderKey==='string'&&typeof c.versionId==='string'&&c.versionId&&typeof c.generationId==='string'&&c.generationId
  &&plain(c.outcome)&&plain(c.klass)&&typeof c.compatible==='boolean'&&plain(c.declared);
}

// compareCandidates(candidates, {assess}) -> {comparatorVersion, outcome: chosen|unresolvable|unproven, chosen, pointerState: present|conflict|unproven, pointer, tieRule, refresh, maxima, records}
// A candidate: {id, holderKey, versionId, generationId, outcome:{predictedRating,probability4Plus,confidence}, klass:{fingerprintSchemaVersion,fingerprintPromptVersion,predictionPromptVersion,tasteProfileHash},
//               compatible:boolean, integrity:'ok'|<reason>, fingerprint, declared:{bestAccess,distinctSources,assessment}}. A malformed candidate throws `invalid_candidate`: it is a data error, never a guess.
export function compareCandidates(input,{assess}={}){
 if(typeof assess!=='function')throw new ReconcilerError('assessor_unavailable');
 if(!Array.isArray(input))throw new ReconcilerError('invalid_candidate','not_a_list');
 for(const c of input)if(!validCandidate(c))throw new ReconcilerError('invalid_candidate',String(c?.id));
 const list=[...input].sort(byId);
 if(new Set(list.map(c=>c.id)).size!==list.length)throw new ReconcilerError('invalid_candidate','duplicate_id');
 const reasons=new Map(),why=new Map();
 const mark=(c,reason,explanation)=>{reasons.set(c.id,reason);why.set(c.id,explanation);};
 // 1. integrity and attribution
 const proven=[];
 for(const c of list){if(c.integrity===INTEGRITY_OK)proven.push(c);else mark(c,'unproven',{step:1,integrity:String(c.integrity)});}
 if(!proven.length)return finish({outcome:'unproven',pointerState:'unproven'},list,reasons,why,null,[],false,null);
 // 2. compatible over stale
 const compatible=proven.filter(c=>c.compatible);
 const staleOnly=compatible.length===0;
 const working=staleOnly?proven:compatible;
 if(!staleOnly)for(const c of proven)if(!c.compatible)mark(c,'stale_vs_compatible',{step:2,class:classKey(c)});
 // 3 and 4. comparability classes and verified-structure vectors; dominance is a strict partial order over the whole working set
 const vectors=new Map(working.map(c=>[c.id,qualityVectorOf(c.fingerprint,assess)]));
 const dominators=new Map(working.map(c=>[c.id,[]]));
 for(const a of working)for(const b of working){
  if(a===b)continue;
  const kind=dominance(a,b,vectors.get(a.id),vectors.get(b.id));
  if(kind)dominators.get(b.id).push({id:a.id,by:kind});
 }
 const maxima=working.filter(c=>dominators.get(c.id).length===0);
 for(const c of working)if(dominators.get(c.id).length)mark(c,'reconciled_dominated',{step:dominators.get(c.id).some(d=>d.by==='verified')?4:5,class:classKey(c),vector:vectors.get(c.id),dominatedBy:dominators.get(c.id).map(d=>d.id+':'+d.by).sort()});
 // 6. select from the maxima
 let chosen=null,tieRule=null,outcome='chosen';
 if(maxima.length===1)chosen=maxima[0];
 else if(maxima.every(c=>sameOutcome(c,maxima[0]))){
  chosen=[...maxima].sort(tieOrder)[0];tieRule='operational_tie';
  for(const c of maxima)if(c!==chosen)mark(c,'reconciled_equivalent',{step:6,rule:'operational_tie',class:classKey(c),vector:vectors.get(c.id)});
 }else{
  outcome='unresolvable';
  for(const c of maxima)mark(c,'conflict_evidence',{step:6,rule:'material_disagreement',class:classKey(c),vector:vectors.get(c.id),incompleteEvidence:vectors.get(c.id).status!=='evidenced'});
 }
 if(chosen){
  mark(chosen,'chosen',{step:maxima.length>1?6:working.length>1?4:2,class:classKey(chosen),vector:vectors.get(chosen.id),staleOnly});
  // 5. the declared tie-break is recorded `declared` only when it alone ordered an equal-vector candidate under the chosen one and no operational tie was needed
  if(!tieRule&&working.some(c=>c!==chosen&&dominators.get(c.id).some(d=>d.id===chosen.id&&d.by==='declared')))tieRule='declared';
 }
 return finish({outcome,pointerState:outcome==='chosen'?'present':'conflict'},list,reasons,why,chosen,maxima,chosen?staleOnly:false,tieRule);
}
function finish(head,list,reasons,why,chosen,maxima,refresh,tieRule){
 return {
  comparatorVersion:COMPARATOR_VERSION,
  ...head,
  chosen:chosen?chosen.id:null,
  pointer:chosen?{predictionVersion:chosen.versionId,fingerprintGeneration:chosen.generationId}:null,
  tieRule,
  refresh,
  maxima:maxima.map(c=>c.id).sort(),
  records:list.map(c=>({id:c.id,reason:reasons.get(c.id)??'chosen',explanation:why.get(c.id)??{step:0}})),
 };
}

// ---- attribution and the holder-level dry run ----------------------------------------------------------------------------------------------------------------------------------------------
// resolve(key) -> {filmId, fence, via?}: filmId set for a proven film.id (a retired film with a survivor resolves to the survivor, `via: 'redirect'`), otherwise a typed fence.
function resolution(resolve,key){
 let r;try{r=resolve(key);}catch{return {filmId:null,fence:'identity_unproven',unavailable:true};}
 if(!plain(r))return {filmId:null,fence:'identity_unproven',unavailable:true};
 if(r.fence)return {filmId:null,fence:String(r.fence)};
 if(typeof r.filmId!=='string'||!r.filmId)return {filmId:null,fence:'identity_unproven'};
 return {filmId:r.filmId,fence:null,via:r.via??null};
}
const MISSING_FACT='missing_compatibility_verdict';

// reconcileHolders({film, holders}, {resolve, assess}) -> {result, records, accounting, adopted, generated}
// holders: [{key, versions:[{versionId, outcome, text?, boundGeneration, fingerprint, compatible, integrity, declared?, klass?, predictionPromptVersion?, tasteProfileHash?}], generations:[{eventId, contentHash, schema, prompt, produced, basis, generatedAt, invalidatedAt}]}]
// A candidate needs the compatibility verdict (ADR 0035, active profile and contract) and its comparability class from the caller: a missing fact makes the Film `unavailable` (typed, nothing chosen), never a guess.
export function reconcileHolders({film=null,holders},{resolve,assess}){
 if(!Array.isArray(holders))throw new ReconcilerError('invalid_input','holders');
 const live=[],generationsByHolder=new Map(),records=[],contentHashes=new Set();
 let predictionVersions=0,fingerprintGenerations=0,missing=null;
 for(const h of holders){
  const r=resolution(resolve,h.key);
  const fence=r.fence?r.fence:(film&&r.filmId===film?null:'other_film');
  const gens=new Map((h.generations||[]).map(g=>[g.eventId,g]));
  generationsByHolder.set(h.key,{fence,gens,via:r.via});
  predictionVersions+=h.versions.length;fingerprintGenerations+=gens.size;
  for(const g of gens.values())contentHashes.add(g.contentHash);
  if(fence)continue;
  h.versions.forEach((v,at)=>{
   const g=gens.get(v.boundGeneration)??null;
   const klass=v.klass??(g&&v.predictionPromptVersion!==undefined&&v.tasteProfileHash!==undefined?{fingerprintSchemaVersion:g.schema,fingerprintPromptVersion:g.prompt,predictionPromptVersion:v.predictionPromptVersion,tasteProfileHash:v.tasteProfileHash}:null);
   if(typeof v.compatible!=='boolean'||(!klass&&g))missing=MISSING_FACT;
   const integrity=v.integrity===INTEGRITY_OK&&g?INTEGRITY_OK:(v.integrity&&v.integrity!==INTEGRITY_OK?v.integrity:(g?'integrity_unverified':'missing_generation'));
   live.push({id:h.key+'#'+at,holderKey:h.key,versionId:v.versionId,generationId:v.boundGeneration??'none',outcome:v.outcome,klass:klass??{fingerprintSchemaVersion:null,fingerprintPromptVersion:null,predictionPromptVersion:null,tasteProfileHash:null},compatible:v.compatible===true,integrity,fingerprint:v.fingerprint??null,declared:v.declared??{bestAccess:'none',distinctSources:0,assessment:'missing'}});
  });
 }
 let result;
 if(missing){
  result={comparatorVersion:COMPARATOR_VERSION,outcome:'unavailable',reason:missing,chosen:null,pointerState:'unknown',pointer:null,tieRule:null,refresh:false,maxima:[],records:live.map(c=>({id:c.id,reason:'unavailable',explanation:{step:0,reason:missing}}))};
 }else result=compareCandidates(live,{assess});
 const byId=new Map(result.records.map(r=>[r.id,r]));
 for(const h of holders){
  const info=generationsByHolder.get(h.key);
  h.versions.forEach((v,at)=>{
   const rec=byId.get(h.key+'#'+at);
   records.push({kind:'prediction',holder:h.key,ref:v.versionId,classification:info.fence?'fenced:'+info.fence:rec.reason,explanation:info.fence?{step:0,fence:info.fence}:rec.explanation});
  });
  for(const g of info.gens.values()){
   records.push({kind:'generation',holder:h.key,ref:g.eventId,contentHash:g.contentHash,schema:g.schema,prompt:g.prompt,produced:g.produced,basis:g.basis,generatedAt:g.generatedAt,invalidatedAt:g.invalidatedAt,
    classification:info.fence?'fenced:'+info.fence:(result.pointer&&result.pointer.fingerprintGeneration===g.eventId?'bound':'lineage')});
  }
 }
 return {result:{...result,pointer:result.pointer?{...result.pointer,filmId:film}:null},records,accounting:{predictionVersions,fingerprintGenerations,contentRows:contentHashes.size},adopted:result.chosen?1:0,generated:0};
}

// The rows a later writer (P8, L3 owner-gated) would hand to `recordReconciliation` of the repository for one Film. Fenced holders have no proven Film and no row (they are reported, not stored).
// A generation row is `chosen_current` when the pointer binds it. Nothing here is written.
export function reconciliationRowsOf(out,{sourceKeyOf=()=>null}={}){
 const rows=[];
 for(const r of out.records){
  if(r.classification.startsWith('fenced:')||r.classification==='unavailable')continue;
  const classification=r.classification==='chosen'||r.classification==='bound'?'chosen_current':r.classification==='unproven'?'unproven':'lineage';
  rows.push(r.kind==='prediction'
   ?{historicalKey:r.holder,versionRef:r.ref,kind:'prediction',contentHash:/^[0-9a-f]{64}$/.test(r.ref)?r.ref:null,sourceObjectKey:sourceKeyOf(r),classification,reason:r.classification,versionId:r.ref,comparatorVersion:COMPARATOR_VERSION,explanation:r.explanation??{step:0}}
   :{historicalKey:r.holder,versionRef:r.ref,kind:'fingerprint',contentHash:/^[0-9a-f]{64}$/.test(r.contentHash||'')?r.contentHash:null,sourceObjectKey:sourceKeyOf(r),classification,reason:r.classification,generationEventId:r.ref,comparatorVersion:COMPARATOR_VERSION,explanation:{generation:true,schema:r.schema??null,prompt:r.prompt??null,produced:r.produced??null,invalidated:r.invalidatedAt!=null}});
 }
 return rows;
}

// ---- retry or hold, recovery intents and revision entries keyed by a historical key (8) ------------------------------------------------------------------------------------------------
// -> {mapped:[{filmId,sourceKeys,record}], ambiguous:[{filmId,sources:[{key,record}]}], fenced:[{key,fence}]}. Equal records of several spellings collapse into one with every source key kept;
// differing records are reported with every source and mapped to nothing (the retry, backoff and fence rules of the writer decide later; no timestamp-only winner).
export function mapControlRecords(entries,{resolve}){
 const perFilm=new Map(),fenced=[];
 for(const e of entries){
  const r=resolution(resolve,e.key);
  if(r.fence){fenced.push({key:e.key,fence:r.fence});continue;}
  if(!perFilm.has(r.filmId))perFilm.set(r.filmId,[]);
  perFilm.get(r.filmId).push({key:e.key,record:e.record});
 }
 const mapped=[],ambiguous=[];
 for(const [filmId,list] of [...perFilm].sort((a,b)=>cmp(a[0],b[0]))){
  const groups=new Map();
  for(const item of [...list].sort((a,b)=>cmp(a.key,b.key))){const sig=canonicalJson(item.record);if(!groups.has(sig))groups.set(sig,{record:item.record,keys:[]});groups.get(sig).keys.push(item.key);}
  if(groups.size===1){const g=[...groups.values()][0];mapped.push({filmId,sourceKeys:g.keys.sort(),record:g.record});}
  else ambiguous.push({filmId,sources:list.map(i=>({key:i.key,record:i.record})).sort((a,b)=>cmp(a.key,b.key))});
 }
 fenced.sort((a,b)=>cmp(a.key,b.key));
 return {mapped,ambiguous,fenced};
}

// ---- the corpus dry run: isolation, bounded memory, reproducible manifest ---------------------------------------------------------------------------------------------------------------
// films: an iterable or async iterable of {film, holders}. Per Film failures are isolated. The report holds counters and digests only; `onFilm` (optional) receives each Film outcome so a caller can
// stream it elsewhere. The manifest digest chains the per-Film digests in input order, so the same inputs give the same digest and a different input changes it.
export async function reconcileCorpus(films,{resolve,assess,onFilm=null}){
 const report={comparatorVersion:COMPARATOR_VERSION,films:0,outcomes:{},classifications:{},fenced:{},unaccounted:0,adopted:0,generated:0,
  predictionVersions:0,fingerprintGenerations:0,byVersion:{},byGeneration:{},errors:{},manifestDigest:null};
 let chain=sha256Hex('reconcile-manifest:'+COMPARATOR_VERSION);
 const inc=(map,key,by=1)=>{map[key]=(map[key]||0)+by;};
 for await(const item of films){
  report.films++;
  let out=null;
  try{out=reconcileHolders(item,{resolve,assess});}catch(error){
   const code=error instanceof ReconcilerError?error.code:'unexpected_error';
   inc(report.errors,code);inc(report.outcomes,'unavailable');
   chain=sha256Hex(chain+'|'+canonicalJson({film:item?.film??null,error:code}));
   if(onFilm)await onFilm({film:item?.film??null,error:code});
   continue;
  }
  inc(report.outcomes,out.result.outcome);
  report.adopted+=out.adopted;report.generated+=out.generated;
  report.predictionVersions+=out.accounting.predictionVersions;report.fingerprintGenerations+=out.accounting.fingerprintGenerations;
  const seen=new Map();
  for(const r of out.records){
   inc(report.classifications,r.kind+':'+r.classification);
   if(r.classification.startsWith('fenced:'))inc(report.fenced,r.classification.slice(7));
   const key=r.kind+'|'+r.holder+'|'+r.ref;seen.set(key,(seen.get(key)||0)+1);
   if(r.kind==='generation')inc(report.byGeneration,'schema'+r.schema+'|prompt'+r.prompt+'|'+r.classification);
  }
  for(const r of out.records)if(r.kind==='prediction')inc(report.byVersion,(r.classification.startsWith('fenced:')?'fenced':r.classification));
  const expected=out.accounting.predictionVersions+out.accounting.fingerprintGenerations;
  report.unaccounted+=Math.abs(expected-out.records.length)+[...seen.values()].filter(n=>n!==1).length;
  chain=sha256Hex(chain+'|'+canonicalJson({film:item.film??null,outcome:out.result.outcome,chosen:out.result.pointer,records:out.records.map(r=>[r.kind,r.holder,r.ref,r.classification])}));
  if(onFilm)await onFilm({film:item.film??null,out});
 }
 report.manifestDigest=chain;
 return report;
}
