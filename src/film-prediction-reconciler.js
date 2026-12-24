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
//  * Proof boundary (9 step 1): the reconciler DERIVES integrity itself from the stored facts it is given (`bindingProblem`): the body hash, the payload's fingerprint identity and schema against the
//    bound generation occurrence, the stored fingerprint body against that occurrence, the outcome against the payload, and the declared class against the generation. The quality evidence is the
//    bound generation's own stored body, never a fingerprint supplied next to the version. A caller-asserted `integrity: 'ok'` is not accepted. An absent legacy fact is never inferred.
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

// The fingerprint identity of a stored body, the same contract as `fingerprintIdentityOf` of the repository: SHA-256 of the canonical features (the body without its own `fingerprintHash` and without the
// occurrence's separately stored `evidence` map). The evidence map is not part of the content identity; it belongs to the occurrence and is bound separately.
export function fingerprintContentHashOf(body){
 const {fingerprintHash:_own,evidence:_evidence,...features}=body;
 return sha256Hex(canonicalJson(features));
}
// AIR-923: the identity scheme of a stored fingerprint body is BOUND BY ITS VERIFIED SOURCE FORMAT, never guessed from the bytes.
//  * `separated_evidence` (the default, the contract of this comparator since round 1): SHA-256 of the canonical features, i.e. the body without its own `fingerprintHash` and without the occurrence's separately
//    stored `evidence` map; the evidence map is authenticated by whoever supplies it (`generation.evidence`), not by this digest.
//  * `legacy_full_body`: the LEGACY writer's identity, the SAME formula as `fingerprintIdentityOf` of the dormant relational Predictions repository (SHA-256 of the canonical body without its own `fingerprintHash`, the inline
//    `evidence` map INCLUDED; src/enrichment.js writeFingerprint hashes `{...content, filmId}`). A changed inline evidence map changes this digest.
// The scheme is a field of the generation (`identity`) set by the loader that read the source; exactly ONE formula is evaluated for it, with no fallback to the other after a failed check, and an unknown scheme verifies nothing.
export const FINGERPRINT_IDENTITY_SCHEMES=Object.freeze(['separated_evidence','legacy_full_body']);
export function fingerprintBodyIdentityOk(body,hash,scheme='separated_evidence'){
 if(!plain(body)||typeof hash!=='string'||!hash)return false;
 if(scheme==='separated_evidence')return fingerprintContentHashOf(body)===hash;
 if(scheme==='legacy_full_body'){const {fingerprintHash:_own,...whole}=body;return sha256Hex(canonicalJson(whole))===hash;}
 return false;
}
// The fingerprint the assessor reads: the bound occurrence's verified features plus ITS OWN evidence map (`generation.evidence`, else `body.evidence`), never anything carried next to the version.
// AIR-923 evidence provenance, bound to the identity scheme the loader names (`generation.identity`):
//  * `legacy_full_body`: the inline evidence map is part of the verified digest, so ONLY that inline map is quality evidence; a separately supplied map is never consumed (`evidence_unverified` in `bindingProblem`).
//  * `separated_evidence` named explicitly: the map is outside the digest, so it is consumed only when the generation carries the verified digest of exactly that map (`evidenceDigest`); anything else is refused,
//    that is the quality evidence is treated as absent (a `legacy` vector with empty coverage), never guessed.
//  * no scheme named (the original comparator contract and its fixtures): unchanged, the supplier authenticates the map.
export const evidenceDigestOf=evidence=>sha256Hex(canonicalJson(evidence));
export function qualityEvidenceOf(generation){
 const own=plain(generation?.body)?generation.body.evidence:undefined;
 if(generation?.identity==='legacy_full_body')return own;
 if(generation?.identity==='separated_evidence'){const e=generation.evidence;return e!==undefined&&typeof generation.evidenceDigest==='string'&&generation.evidenceDigest===evidenceDigestOf(e)?e:undefined;}
 return generation?.evidence!==undefined?generation.evidence:own;
}
export function qualityFingerprintOf(generation){
 if(!plain(generation?.body))return null;
 const {fingerprintHash:_own,evidence:_inline,...features}=generation.body;
 const evidence=qualityEvidenceOf(generation);
 return {...features,fingerprintHash:generation.contentHash,...(evidence!==undefined?{evidence}:{})};
}
const canon=value=>{try{return canonicalJson(value);}catch{return '\u0000unserializable';}};

// Integrity, attribution and provenance binding of one stored version (step 1), derived from the stored facts. Returns 'ok' or the first failing reason.
//  version:    {versionId, outcome, payload | proof, predictionPromptVersion?, tasteProfileHash?}. `payload` is the stored prediction body: its hash, Film, fingerprint identity, schema and class facts are verified.
//              Without it the loader must hand a COMPLETE typed `proof` read from the stored body: {versionId (verified canonical body identity), filmId (proven attribution), holderKey, generationEventId (the exact bound
//              occurrence), fingerprintHash, fingerprintSchemaVersion, predictionPromptVersion, tasteProfileHash, outcome, fingerprintPromptVersion?}; each is checked against the supplied version, holder and generation, and when a payload is
//              supplied as well every claim the proof shares with it must agree (`proof_contradiction`). This is a typed boundary the pure comparator consumes, not a re-verification; two matching strings are never enough, an incomplete proof is `proof_incomplete`.
//  generation: {eventId, contentHash, schema, prompt, body?, evidence?}. A stored `body` is verified against `contentHash` by recomputing the features digest.
//  spelling:   resolve(key) of a historical Film spelling a payload or proof carries; it must prove the SAME film.id (a spelling that resolves elsewhere is `foreign_film`, an unproven one `attribution_unproven`).
// Class facts (prediction prompt, taste profile) come only from the payload or proof; a supplied field that contradicts them is `class_mismatch`; an absent one is unknown, never inferred.
const HEX64=/^[0-9a-f]{64}$/;
export function bindingProblem({film,version,generation,holder=null,spelling=null}){
 const payload=plain(version?.payload)?version.payload:null,proof=plain(version?.proof)?version.proof:null;
 if(!payload&&!proof)return 'binding_unverified';
 if(payload&&versionIdOfPayload(payload)!==version.versionId)return 'hash_mismatch';
 if(!validOutcome(version.outcome))return 'invalid_outcome';
 // a supplied proof binds the exact identity it was read for: version, bound occurrence and holder, and every claim it shares with the payload must agree with it
 if(proof){
  const claims={versionId:version.versionId,generationEventId:version.boundGeneration,holderKey:holder};
  for(const [name,expected] of Object.entries(claims))if(proof[name]!==undefined&&(expected===null||proof[name]!==expected))return 'proof_contradiction';
  if(plain(generation)&&proof.generationEventId!==undefined&&proof.generationEventId!==generation.eventId)return 'proof_contradiction';
  if(proof.outcome!==undefined&&canon(proof.outcome)!==canon(version.outcome))return payload?'proof_contradiction':'outcome_mismatch';
  if(payload)for(const name of ['fingerprintHash','fingerprintSchemaVersion','fingerprintPromptVersion','predictionPromptVersion','tasteProfileHash','filmId'])
   if(proof[name]!==undefined&&proof[name]!==payload[name])return 'proof_contradiction';
 }
 if(!payload){
  // the typed loader proof: verified canonical body identity (versionId), proven attribution (filmId, holderKey), the exact bound occurrence (generationEventId) and the compared facts
  const need=proof.fingerprintHash&&posInt(proof.fingerprintSchemaVersion)&&posInt(proof.predictionPromptVersion)&&typeof proof.tasteProfileHash==='string'&&proof.tasteProfileHash&&plain(proof.outcome)
   &&typeof proof.versionId==='string'&&proof.versionId&&typeof proof.filmId==='string'&&proof.filmId&&typeof proof.generationEventId==='string'&&proof.generationEventId&&typeof proof.holderKey==='string'&&proof.holderKey;
  if(!need)return 'proof_incomplete';
  // the proven identities have the 0064 content-identity shape (lowercase SHA-256): a historical source ref or any other string is not a canonical version id or fingerprint identity
  if(!HEX64.test(proof.versionId)||!HEX64.test(proof.fingerprintHash))return 'proof_identity_malformed';
 }
 const source=payload??proof;
 if(typeof source.filmId==='string'){
  if(source.filmId.startsWith('film:')){if(film&&source.filmId!==film)return 'foreign_film';}
  else{
   const r=typeof spelling==='function'?spelling(source.filmId):null;
   if(!r||r.fence||typeof r.filmId!=='string')return 'attribution_unproven';
   if(film&&r.filmId!==film)return 'foreign_film';
  }
 }
 const hash=source.fingerprintHash,schema=source.fingerprintSchemaVersion;
 if(typeof hash!=='string'||!hash||!posInt(schema))return 'binding_unverified';
 if(!plain(generation))return 'missing_generation';
 if(generation.contentHash!==hash||generation.schema!==schema)return 'binding_mismatch';
 if(plain(generation.body)){
  if(!fingerprintBodyIdentityOk(generation.body,generation.contentHash,generation.identity))return 'fingerprint_mismatch';
  if(generation.body.fingerprintHash!==undefined&&generation.body.fingerprintHash!==generation.contentHash)return 'fingerprint_mismatch';
  if(generation.body.fingerprintSchemaVersion!==undefined&&generation.body.fingerprintSchemaVersion!==generation.schema)return 'fingerprint_mismatch';
  if(generation.evidence!==undefined&&generation.body.evidence!==undefined&&canon(generation.evidence)!==canon(generation.body.evidence))return 'evidence_mismatch';
  if(generation.identity==='legacy_full_body'&&generation.evidence!==undefined)return 'evidence_unverified';
  if(generation.identity==='separated_evidence'&&generation.evidence!==undefined&&generation.evidenceDigest!==evidenceDigestOf(generation.evidence))return 'evidence_unverified';
 }
 if(payload&&(payload.predictedRating!==version.outcome.predictedRating||payload.probability4Plus!==version.outcome.probability4Plus||payload.confidence!==version.outcome.confidence))return 'outcome_mismatch';
 // the duplicated class facts agree with the verified source
 for(const [claimed,verified] of [[version.predictionPromptVersion,source.predictionPromptVersion],[version.tasteProfileHash,source.tasteProfileHash],[source.fingerprintPromptVersion,generation.prompt]])
  if(claimed!==undefined&&verified!==undefined&&claimed!==verified)return 'class_mismatch';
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

const posInt=value=>Number.isInteger(value)&&value>=1;
const finite=value=>typeof value==='number'&&Number.isFinite(value);
export const validOutcome=o=>plain(o)&&finite(o.predictedRating)&&o.predictedRating>=0.5&&o.predictedRating<=5&&finite(o.probability4Plus)&&o.probability4Plus>=0&&o.probability4Plus<=1&&Object.hasOwn(LEVEL,o.confidence);
export const validClass=k=>plain(k)&&posInt(k.fingerprintSchemaVersion)&&posInt(k.fingerprintPromptVersion)&&posInt(k.predictionPromptVersion)&&typeof k.tasteProfileHash==='string'&&k.tasteProfileHash.length>0;
function validCandidate(c){
 return plain(c)&&typeof c.id==='string'&&c.id&&typeof c.holderKey==='string'&&typeof c.versionId==='string'&&c.versionId&&typeof c.generationId==='string'&&c.generationId
  &&validOutcome(c.outcome)&&validClass(c.klass)&&typeof c.compatible==='boolean'&&plain(c.declared);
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

// ---- inventory (independent of normalization) -----------------------------------------------------------------------------------------------------------------------------------------------
// The raw counts and identities of what was handed in, taken BEFORE any collapsing, with every duplicate or conflicting source entry named. Never throws on a malformed item.
export function inventoryOf(item){
 const inv={holders:0,predictionVersions:0,generations:0,issues:[]};
 const holders=Array.isArray(item?.holders)?item.holders:null;
 if(!holders){inv.issues.push('holders_unreadable');return inv;}
 const keys=new Set(),issue=name=>{if(!inv.issues.includes(name))inv.issues.push(name);};
 for(const h of holders){
  inv.holders++;
  if(!plain(h)){issue('holder_unreadable');continue;}
  // known rows are counted BEFORE the key is validated, so an unreadable key never hides rows that are available
  const versions=Array.isArray(h.versions)?h.versions:(issue('versions_unreadable'),[]),gens=Array.isArray(h.generations)?h.generations:(h.generations==null?(issue('generations_missing'),[]):(issue('generations_unreadable'),[]));
  inv.predictionVersions+=versions.length;inv.generations+=gens.length;
  if(typeof h.key!=='string'){issue('holder_unreadable');continue;}
  if(keys.has(h.key))issue('duplicate_holder_key');keys.add(h.key);
  const seenV=new Map(),seenG=new Map();
  for(const v of versions){const sig=safeJson(v);if(seenV.has(v?.versionId)){issue(seenV.get(v?.versionId)===sig?'duplicate_version':'conflicting_version');}else seenV.set(v?.versionId,sig);}
  for(const g of gens){const sig=safeJson(g);if(seenG.has(g?.eventId)){issue(seenG.get(g?.eventId)===sig?'duplicate_generation':'conflicting_generation');}else seenG.set(g?.eventId,sig);}
 }
 inv.issues.sort(); // canonical: the order in which problems were met never reaches the reason or the manifest
 return inv;
}
// The raw source facts of a Film as (kind, holder, id, digest) tuples, sorted: bound into the manifest even when the Film failed, so a changed source fact can never leave the digest identical.
export function rawFactsOf(item){
 const out=[];
 for(const h of Array.isArray(item?.holders)?item.holders:[]){
  if(!plain(h)){out.push(['holder','?','?',sha256Hex(safeJson(h))]);continue;}
  const key=String(h.key);
  for(const v of Array.isArray(h.versions)?h.versions:[])out.push(['version',key,String(v?.versionId),sha256Hex(safeJson(v))]);
  for(const g of Array.isArray(h.generations)?h.generations:[])out.push(['generation',key,String(g?.eventId),sha256Hex(safeJson(g))]);
  if(Array.isArray(h.sourceProblems)&&h.sourceProblems.length)out.push(['source',key,'problems',sha256Hex(safeJson(h.sourceProblems))]);
 }
 return out.sort((a,b)=>cmp(a.join('|'),b.join('|')));
}
function safeJson(value){try{return canonicalJson(value);}catch{return 'unserializable';}}
const MISSING='missing_fact';

// reconcileHolders({film, holders}, {resolve, assess}) -> {result, records, accounting, inventory, adopted, generated}
// holders: [{key, versions:[{versionId, outcome:{predictedRating,probability4Plus,confidence}, payload | proof (see bindingProblem), boundGeneration, compatible, klass?, declared?, source?:{objectKey,contentHash}}],
//            generations:[{eventId, contentHash, schema, prompt, produced, basis, generatedAt, invalidatedAt, body?, evidence?, source?:{objectKey,contentHash}}]}]
// `body` is the bound generation's stored fingerprint features (verified by digest) and `evidence` its own evidence map; together they are what the assessor reads. A missing compatibility verdict, prediction prompt version or taste profile makes the Film
// `unavailable` (typed, nothing chosen); a contradicting or invalid fact makes that version `unproven`; an inconsistent inventory (duplicate or conflicting source entries) makes the Film `unavailable`.
export function reconcileHolders({film=null,holders},{resolve,assess}){
 if(!Array.isArray(holders))throw new ReconcilerError('invalid_input','holders');
 const inventory=inventoryOf({holders});
 // a holder's versions are ordered by identity, so candidate ids (and the explanations naming them) do not depend on the loader's order
 holders=holders.map(h=>plain(h)&&Array.isArray(h.versions)?{...h,versions:[...h.versions].sort((a,b)=>cmp(String(a?.versionId),String(b?.versionId)))}:h);
 const live=[],info=new Map(),contentHashes=new Set();
 let missing=null;
 for(const h of holders){
  const r=resolution(resolve,h.key);
  const fence=r.fence?r.fence:(film&&r.filmId===film?null:'other_film');
  const gens=new Map();for(const g of h.generations||[])if(!gens.has(g.eventId))gens.set(g.eventId,g);
  info.set(h.key,{fence,gens});
  for(const g of h.generations||[])contentHashes.add(g.contentHash);
  if(fence)continue;
  // a typed fact of the holder's own source (e.g. its current fingerprint failed verification) keeps the Film unavailable; it is not a prediction version and nothing is fabricated for it
  if(Array.isArray(h.sourceProblems)&&h.sourceProblems.length&&!missing)missing='source_problem:'+String(h.sourceProblems[0]?.code);
  h.versions.forEach((v,at)=>{
   const g=gens.get(v.boundGeneration)??null;
   const src=plain(v.payload)?v.payload:(plain(v.proof)?v.proof:{});
   const ppv=src.predictionPromptVersion,thash=src.tasteProfileHash;
   // ADR 0245 section 9 step 1: a HISTORY-only version whose bound occurrence was never proven (no reference is a pointer, nothing else is wrong with it) is excluded as `unproven` and kept as evidence. It cannot win, so it
   // needs no comparability facts and does not make the Film unavailable. A current (pointer) version without them still does.
   const unboundHistory=(v.boundGeneration??null)===null&&!v.loaderProblem&&Array.isArray(v.refs)&&v.refs.length>0&&v.refs.every(ref=>ref?.kind==='lineage');
   if(!unboundHistory&&(typeof v.compatible!=='boolean'||(Object.keys(src).length&&(!posInt(ppv)||typeof thash!=='string'||!thash))))missing='missing_comparability_fact';
   const derived={fingerprintSchemaVersion:g?.schema,fingerprintPromptVersion:g?.prompt,predictionPromptVersion:ppv,tasteProfileHash:thash};
   let integrity=bindingProblem({film,version:v,generation:g,holder:h.key,spelling:key=>resolution(resolve,key)});
   // a declared class that contradicts the stored facts is unproven, never "the same class"
   if(integrity===INTEGRITY_OK&&v.klass!==undefined&&(!plain(v.klass)||Object.keys(derived).some(key=>v.klass[key]!==derived[key])))integrity='class_mismatch';
   if(integrity===INTEGRITY_OK&&!validClass(derived))missing='missing_comparability_fact';
   // a source or reference problem the loader recorded for this version (a repeated reference that contradicts its body, ...) is never chosen on the strength of its first reference
   if(integrity===INTEGRITY_OK&&typeof v.loaderProblem==='string'&&v.loaderProblem)integrity='source_unproven';
   live.push({id:h.key+'#'+at,holderKey:h.key,versionId:v.versionId,generationId:v.boundGeneration,outcome:v.outcome,klass:derived,compatible:v.compatible===true,integrity,
    fingerprint:qualityFingerprintOf(g),declared:v.declared??{bestAccess:'none',distinctSources:0,assessment:'missing'}});
  });
 }
 const unavailable=inventory.issues.length?'inconsistent_inventory:'+inventory.issues.join(','):missing;
 let result;
 if(unavailable){
  result={comparatorVersion:COMPARATOR_VERSION,outcome:'unavailable',reason:unavailable,chosen:null,pointerState:'unknown',pointer:null,tieRule:null,refresh:false,maxima:[],records:live.map(c=>({id:c.id,reason:'unavailable',explanation:{step:0,reason:unavailable}}))};
 }else{
  // an unproven candidate keeps its evidence but a malformed fact must not reach the strict comparator input check
  const comparable=live.map(c=>c.integrity===INTEGRITY_OK?c:{...c,generationId:c.generationId??'unproven',outcome:validOutcome(c.outcome)?c.outcome:{predictedRating:0.5,probability4Plus:0,confidence:'low'},klass:validClass(c.klass)?c.klass:{fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,tasteProfileHash:'unproven'}});
  result=compareCandidates(comparable,{assess});
 }
 const byId=new Map(result.records.map(r=>[r.id,r])),records=[];
 for(const h of holders){
  const f=info.get(h.key);
  h.versions.forEach((v,at)=>{
   const rec=byId.get(h.key+'#'+at),cand=live.find(c=>c.id===h.key+'#'+at);
   records.push({kind:'prediction',holder:h.key,ref:v.versionId,classification:f.fence?'fenced:'+f.fence:rec.reason,explanation:f.fence?{step:0,fence:f.fence}:rec.explanation,
    boundGeneration:v.boundGeneration??null,klass:cand?.klass??null,integrity:cand?.integrity??null,outcome:v.outcome??null,source:v.source??null,factDigest:sha256Hex(safeJson(v))});
  });
  for(const g of h.generations||[]){
   records.push({kind:'generation',holder:h.key,ref:g.eventId,contentHash:g.contentHash,schema:g.schema,prompt:g.prompt,produced:g.produced,basis:g.basis,generatedAt:g.generatedAt,invalidatedAt:g.invalidatedAt,source:g.source??null,factDigest:sha256Hex(safeJson(g)),
    classification:f.fence?'fenced:'+f.fence:result.outcome==='unavailable'?'unavailable':(result.pointer&&result.pointer.fingerprintGeneration===g.eventId?'bound':'lineage')});
  }
 }
 return {result:{...result,pointer:result.pointer?{...result.pointer,filmId:film}:null},records,inventory,accounting:{predictionVersions:inventory.predictionVersions,fingerprintGenerations:inventory.generations,contentRows:contentHashes.size},adopted:result.chosen?1:0,generated:0};
}

// The rows a later writer (P8, L3 owner-gated) would hand to `recordReconciliation`. Nothing is written and no relational owner is fabricated:
//  * `targetOf(record)` returns the PROVEN relational reference {versionId} or {generationEventId} of a record whose row already exists in the relational store, or null. The default is null for all.
//  * the source identity stays separate: versionRef/historicalKey are the historical reference, `sourceObjectKey` and `contentHash` are what the loader OBSERVED (record.source), never inferred from the reference.
//  * a record without a target can be stored as `lineage` or `unproven` evidence (the FK columns are nullable for exactly that); a `chosen_current`/`bound` record needs a target (schema CHECK), so
//    without one it is returned in `pending` (reason `target_not_imported`), never stored with an invented owner.
//  * fenced and unavailable records have no proven Film attribution: they are reported, not stored.
export function reconciliationRowsOf(out,{targetOf=()=>null}={}){
 const rows=[],pending=[];
 for(const r of out.records){
  if(r.classification.startsWith('fenced:')||r.classification==='unavailable')continue;
  const chosen=r.classification==='chosen'||r.classification==='bound';
  const target=targetOf(r)||null;
  const classification=chosen?'chosen_current':r.classification==='unproven'?'unproven':'lineage';
  const validTarget=target&&(r.kind==='prediction'?typeof target.versionId==='string'&&target.versionId:typeof target.generationEventId==='string'&&target.generationEventId);
  if(chosen&&!validTarget){pending.push({kind:r.kind,holder:r.holder,ref:r.ref,reason:'target_not_imported'});continue;}
  const source=plain(r.source)?r.source:{};
  // prediction row: the observed source body hash; fingerprint row: the verified content identity, the observed source digest travels in the explanation
  const hash=r.kind==='prediction'?(source.contentHash??null):(/^[0-9a-f]{64}$/.test(r.contentHash||'')?r.contentHash:null);
  const base={historicalKey:r.holder,versionRef:r.ref,kind:r.kind==='prediction'?'prediction':'fingerprint',contentHash:/^[0-9a-f]{64}$/.test(hash||'')?hash:null,sourceObjectKey:typeof source.objectKey==='string'&&source.objectKey?source.objectKey:null,classification,reason:r.classification,comparatorVersion:COMPARATOR_VERSION};
  rows.push(r.kind==='prediction'
   ?{...base,versionId:validTarget?target.versionId:null,explanation:{...(r.explanation??{step:0}),integrity:r.integrity??null,boundGeneration:r.boundGeneration??null}}
   :{...base,generationEventId:validTarget?target.generationEventId:null,explanation:{generation:true,schema:r.schema??null,prompt:r.prompt??null,produced:r.produced??null,invalidated:r.invalidatedAt!=null,sourceDigest:/^[0-9a-f]{64}$/.test(source.contentHash||'')?source.contentHash:null}});
 }
 return {rows,pending};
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
// films: an iterable or async iterable of {film, holders}. Per Film failures are isolated. The report holds counters and digests only (never a corpus-wide map); `onFilm` (optional) receives each Film
// outcome so a caller can stream it elsewhere. Parity is checked against an INDEPENDENT inventory taken from the raw input before any normalization: `inventoried` is what was handed in,
// `recorded` what received a record, and `unaccounted` their difference plus every key recorded more than once, so a collapsed duplicate, a conflicting entry or a Film that failed with known rows can
// not read as zero. A Film whose inventory cannot even be read is counted in `unknownCompleteness`. The manifest digest chains per-Film digests in input order; each binds the canonical evidence of every
// version and generation (hash, schema, prompt, binding, class, integrity, source identity, disposition), sorted within the Film.
export async function reconcileCorpus(films,{resolve,assess,onFilm=null,resume=null,progress=null}){
 const fresh=()=>({comparatorVersion:COMPARATOR_VERSION,films:0,outcomes:{},classifications:{},fenced:{},inventoried:0,recorded:0,unaccounted:0,unknownCompleteness:0,inventoryIssues:{},adopted:0,generated:0,
  predictionVersions:0,fingerprintGenerations:0,byVersion:{},byGeneration:{},errors:{},manifestDigest:null});
 // `resume` is the P4 report of a previous partial pass taken at a handoff boundary (its counters and its manifest chain); the pass continues them, so a resumed pass ends with the counts and the manifest of an unbroken one
 if(resume!==null&&(!plain(resume)||resume.comparatorVersion!==COMPARATOR_VERSION||typeof resume.manifestDigest!=='string'))throw new ReconcilerError('resume_invalid');
 const report=resume?JSON.parse(JSON.stringify(resume)):fresh();
 let chain=resume?resume.manifestDigest:sha256Hex('reconcile-manifest:'+COMPARATOR_VERSION+':3');
 if(!resume)report.manifestDigest=chain;
 if(progress)progress.snapshot=()=>JSON.parse(JSON.stringify({...report,manifestDigest:chain}));
 const inc=(map,key,by=1)=>{map[key]=(map[key]||0)+by;};
 for await(const item of films){
  report.films++;
  const inv=inventoryOf(item);
  for(const name of inv.issues)inc(report.inventoryIssues,name);
  if(inv.issues.includes('holders_unreadable')||inv.issues.includes('holder_unreadable')||inv.issues.includes('versions_unreadable')||inv.issues.includes('generations_unreadable')||inv.issues.includes('generations_missing'))report.unknownCompleteness++;
  report.inventoried+=inv.predictionVersions+inv.generations;
  report.predictionVersions+=inv.predictionVersions;report.fingerprintGenerations+=inv.generations;
  let out=null;
  try{out=reconcileHolders(item,{resolve,assess});}catch(error){
   const code=error instanceof ReconcilerError?error.code:'unexpected_error';
   inc(report.errors,code);inc(report.outcomes,'unavailable');
   report.unaccounted+=inv.predictionVersions+inv.generations; // known rows without a record
   chain=sha256Hex(chain+'|'+canonicalJson({film:item?.film??null,error:code,inventory:inv,facts:rawFactsOf(item)}));
   if(onFilm)await onFilm({film:item?.film??null,error:code,inventory:inv});
   continue;
  }
  inc(report.outcomes,out.result.outcome);
  report.adopted+=out.adopted;report.generated+=out.generated;
  report.recorded+=out.records.length;
  const seen=new Map();
  for(const r of out.records){
   inc(report.classifications,r.kind+':'+r.classification);
   if(r.classification.startsWith('fenced:'))inc(report.fenced,r.classification.slice(7));
   const key=r.kind+'|'+r.holder+'|'+r.ref;seen.set(key,(seen.get(key)||0)+1);
   if(r.kind==='generation')inc(report.byGeneration,'schema'+r.schema+'|prompt'+r.prompt+'|'+r.classification);
   else inc(report.byVersion,r.classification.startsWith('fenced:')?'fenced':r.classification);
  }
  report.unaccounted+=Math.abs(inv.predictionVersions+inv.generations-out.records.length)+[...seen.values()].filter(n=>n!==1).length;
  const evidence=out.records.map(r=>canonicalJson(r)).sort();
  chain=sha256Hex(chain+'|'+canonicalJson({film:item.film??null,outcome:out.result.outcome,reason:out.result.reason??null,pointer:out.result.pointer,inventory:inv,facts:rawFactsOf(item),evidence:sha256Hex(evidence.join('\n'))}));
  if(onFilm)await onFilm({film:item.film??null,out});
 }
 report.manifestDigest=chain;
 return report;
}
