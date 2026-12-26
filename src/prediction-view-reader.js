// AIR-919 (ADR 0245 node P17c): the DORMANT bounded reader of the prediction facts of the view consumers (catalog available, Finds, Similar, film page, footer, health, limb).
// Not imported by the Worker bundle (the real bundle wiring is P17e, AIR-921); no route reads it, so it changes no behaviour while the route stays `legacy`.
//
// The consumers still hold the legacy storage ids (a Letterboxd id or `tmdb_<n>`) and their responses keep those keys. This module does four separate things:
//   1. `resolveStorageKeys`: legacy key -> canonical `film.id` through the EXISTING identity contract (`resolveFilmIdentityBatch` with the pair veto), typed per key; `closeIdentity` re-reads the captured
//      read-sets with the existing fence after the consumer composed its response. No second identity authority.
//   2. the P17a facade `viewFacts` (the film_id route only, route read before and after, no legacy fallback, no mixed answer), in pages of the facade's allowance under one route observation.
//   3. `viewEntryOf`: the pure layout of one view entry from those facts. The same layout rule as the legacy `overlayedItem` (the parity oracle), written without importing the legacy authority.
//   4. `createPredictionViewRead`: the Worker-facing seam, with the canonical recovery provider.
// The `film.id` to legacy key mapping is presentation only: it names where a consumer's key points, it is not an identity authority and nothing is stored.
import {MAX_FILMS_PER_CALL} from './film-prediction-read-facade.js';
import {FILM_HAS_VIEW_FACTS_SQL} from './film-prediction-repository.js';
import {resolveFilmIdentityBatch,fenceFilmIdentities,createStatementBudget,classifyStorageKeys,IDENTITY_MAX_ROUNDS,IDENTITY_MAX_FILMS} from './film-aggregate-resolver.js';

export class PredictionViewError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='PredictionViewError';this.code=code;}}

const TMDB_KEY=/^tmdb_[1-9]\d{0,11}$/;
const LID_KEY=/^[A-Za-z0-9_-]{1,80}$/;
const text=value=>typeof value==='string'&&value.length>0;

// A legacy storage key is a Letterboxd id or `tmdb_<n>` (a movie); anything else (`tmdb_tv:`, `film:`, a slug with other characters) is not a key this module can bridge.
export function isStorageKey(key){return text(key)&&!key.startsWith('film:')&&!key.startsWith('tmdb_tv:')&&(TMDB_KEY.test(key)||(!key.startsWith('tmdb_')&&LID_KEY.test(key)));}

// The statements one request may spend on identity: the gate and every capture round of every part of at most IDENTITY_MAX_FILMS keys, with the worst case of splitting. It follows the number of keys read
// (the answer), it is a guard against a runaway loop, never a product cap.
export const identityBudgetFor=count=>createStatementBudget(6+Math.ceil(Math.max(1,count)/Math.max(1,Math.floor(IDENTITY_MAX_FILMS/2)))*(IDENTITY_MAX_ROUNDS+3));

// Legacy key -> canonical `film.id` through the ONE existing identity contract (`resolveFilmIdentityBatch` with the pair veto: trusted, non-conflicting claims, redirects, retirements, the claim ledger),
// not a second resolver. Typed per key:
//   `resolved`           {filmId, redirectedFrom?}            the survivor of a found or redirected identity
//   `unresolved`         {reason:'no_claim'}                  PROVEN absence of a claim: no Film has this key
//   `identity_conflict`  {reason}                             retired, conflicting, unverified, cyclic or fan-out identity: not a prediction conflict
//   `unknown`            {reason}                             not a storage key, or the identity read itself failed
// `captures` are the read-sets of the answers (one per distinct digest); `closeIdentity` re-reads them after the consumer composed its response.
export async function resolveStorageKeys(env,keys,{budget=null}={}){
 const unique=[...new Set(keys)];
 const result=Object.create(null);
 const typed=[];
 for(const key of unique){
  if(!isStorageKey(key)){result[key]={state:'unknown',reason:'not_a_storage_key'};continue;}
  typed.push(key);
 }
 const captures=new Map();
 if(typed.length){
  const spend=budget||identityBudgetFor(typed.length);
  const {results}=await resolveFilmIdentityBatch(env,typed,{budget:spend,pairVeto:true});
  typed.forEach((key,index)=>{
   const answer=results[index];
   if(!answer){result[key]={state:'unknown',reason:'identity_unproved'};return;}
   // The read-set of an ABSENT answer is captured too: a key that acquires a claim during the request must refuse at the closing fence, never be served as "no prediction".
   const capture=()=>{if(answer.capture&&!captures.has(answer.capture.digest))captures.set(answer.capture.digest,{keys:answer.capture.keys,digest:answer.capture.digest,generation:answer.capture.generation});};
   if(answer.verdict==='found'||answer.verdict==='redirected'){
    result[key]={state:'resolved',filmId:answer.filmId,...(answer.redirectedFrom?.length?{redirectedFrom:answer.redirectedFrom}:{})};
    capture();
   }
   else if(answer.verdict==='absent'){result[key]={state:'unresolved',reason:'no_claim'};capture();}
   else if(answer.verdict==='unavailable'||answer.verdict==='invalid')result[key]={state:'unknown',reason:'identity_'+(answer.reason||answer.verdict)};
   else result[key]={state:'identity_conflict',reason:answer.verdict+(answer.reason?':'+answer.reason:'')};
  });
 }
 return {byKey:result,captures:[...captures.values()]};
}

// The same answers for a whole-catalogue reader (the footer): the clean and the unclaimed keys are classified by one set-wise batch, every other key goes through `resolveStorageKeys` unchanged. `factless` are the Films
// proved to have no prediction pointer and no generation. A failed or unsupported classification resolves every key as before. The set-wise answers are one capture that `closeIdentity` reads again.
export async function resolveStorageKeysSetWise(env,keys,{budget=null}={}){
 const unique=[...new Set(keys)],storage=unique.filter(isStorageKey);
 let set=null;
 try{set=await classifyStorageKeys(env,storage,{flag:FILM_HAS_VIEW_FACTS_SQL});}catch{/* the ordinary resolution answers and types the failure */}
 const result=Object.create(null),factless=new Set(),rest=[];
 for(const key of unique){
  const row=isStorageKey(key)?set?.byKey.get(key):null;
  if(!row){rest.push(key);continue;}
  if(row.state==='absent')result[key]={state:'unresolved',reason:'no_claim'};
  else{result[key]={state:'resolved',filmId:row.filmId};if(!row.flag)factless.add(row.filmId);}
 }
 const slow=await resolveStorageKeys(env,rest,{budget});
 Object.assign(result,slow.byKey);
 const captures=[...slow.captures];
 if(set?.byKey.size)captures.push({setWise:true,keys:[...set.byKey.keys()],digest:set.digest});
 return {byKey:result,captures,factless};
}

// The closing observation of identity: every captured read-set is read again with the existing fence, after the consumer composed its whole response. A moved or unreadable identity refuses.
export async function closeIdentity(env,captures){
 for(const capture of captures.filter(item=>item.setWise)){
  let now;
  try{now=await classifyStorageKeys(env,capture.keys);}catch{throw new PredictionViewError('prediction_view_identity_unread','canonical_read_unavailable');}
  if(now.digest!==capture.digest)throw new PredictionViewError('prediction_view_identity_moved','identity_moved');
 }
 captures=captures.filter(item=>!item.setWise);
 if(!captures.length)return true;
 const budget=createStatementBudget(captures.length);
 budget.reserve(captures.length);
 const fences=await fenceFilmIdentities(env,captures.map(capture=>({keys:capture.keys,digest:capture.digest,generation:capture.generation})),budget);
 const moved=fences.find(fence=>!fence.ok);
 if(moved)throw new PredictionViewError(moved.reason==='canonical_read_unavailable'?'prediction_view_identity_unread':'prediction_view_identity_moved',moved.reason);
 return true;
}

// The layout of one view entry (the legacy `overlayedItem` rule): `prediction` is the verified payload, the fingerprint block and `impactFeatures` come from the DESIGNATED current generation, with the hash,
// schema, prompt and invalidation taken from the verified rows (never from the stored body: a legacy full body has no hash of its own), the mood facet is derived by the caller's function. A Film
// with neither fact has no entry content (`null`): the caller decides whether a bare key is listed. A fingerprint that is not `current` (undesignated, unknown) contributes nothing.
export function viewEntryOf(facts,moodFacet=null){
 const fp=facts?.fingerprintState==='current'?facts.fingerprint:null;
 if(!facts||(facts.prediction==null&&fp==null))return null;
 const item={};
 if(fp){
  const body=fp.features||{};
  item.fingerprintHash=fp.fingerprintHash;
  item.fingerprint={plotMechanics:body.plotMechanics,moodLabels:body.moodLabels,execution:body.execution,fingerprintHash:fp.fingerprintHash};
  item.impactFeatures={fingerprintHash:fp.fingerprintHash,fingerprintSchemaVersion:fp.schemaVersion??body.fingerprintSchemaVersion??null,fingerprintPromptVersion:fp.promptVersion??null,invalidatedAt:fp.invalidatedAt||null,plotMechanics:body.plotMechanics,execution:body.execution};
 }
 if(facts.prediction!=null)item.prediction=facts.prediction;
 if(typeof moodFacet==='function'&&(item.fingerprint||item.prediction))item.moodFacet=moodFacet(item.fingerprint,item.prediction);
 return item;
}

export const SET_WISE_PAGES=4;
// The scoped read: for the keys a consumer actually needs, the typed state per key and the view entry. `facade` is the P17a facade. Nothing is read for a key that is not `resolved`, and one Film reached by two keys
// is read once. Films are read in pages of the facade's allowance under ONE route observation (a page that answers another route or token refuses the whole answer): the candidate set is never truncated.
// A route or token problem is every key's `unknown`, never a partial or mixed answer.
export async function readViewEntries({env,facade,keys,moodFacet=null,budget=null,pageSize=MAX_FILMS_PER_CALL,timings=null,setWise=false}){
 // AIR-993: `timings`, when given, receives the milliseconds of the identity, facts and spelling steps (no key or payload).
 let mark=Date.now();const took=name=>{if(timings){const now=Date.now();timings[name]=now-mark;mark=now;}};
 const db=env?.DB??null;
 if(!db||typeof db.prepare!=='function')throw new PredictionViewError('d1_binding_required');
 if(!facade||typeof facade.viewFacts!=='function')throw new PredictionViewError('facade_required');
 const resolve=setWise?resolveStorageKeysSetWise:resolveStorageKeys;
 const {byKey:resolved,captures,factless=new Set()}=await resolve(env,keys,{budget});
 took('identity');
 const filmIds=[...new Set(Object.values(resolved).filter(row=>row.state==='resolved').map(row=>row.filmId))];
 const films={};let route=null,token=null;
 // A Film proved to have no pointer and no generation needs no read: `viewFacts` would answer exactly this.
 for(const id of factless)films[id]={state:'absent',prediction:null,fingerprint:null,fingerprintState:'none'};
 const unread=filmIds.filter(id=>!factless.has(id)),pages=[];
 for(let at=0;at<unread.length;at+=pageSize)pages.push(unread.slice(at,at+pageSize));
 // The set-wise reader sends a few pages together (D1 round trips, not statements, are the cost); all of them answer under one route observation.
 const width=setWise?SET_WISE_PAGES:1;
 for(let at=0;at<pages.length;at+=width){
  for(const page of await Promise.all(pages.slice(at,at+width).map(ids=>facade.viewFacts(ids)))){
   if(route!==null&&(page.route!==route||page.token!==token))throw new PredictionViewError('prediction_view_route_moved');
   route=page.route;token=page.token;
   Object.assign(films,page.films);
  }
 }
 took('facts');
 // A historical payload spelling of an imported version is proved through the SAME shared identity contract (one batch for all such spellings): it must resolve to exactly the Film that owns the version. A spelling that
 // resolves elsewhere, is retired, conflicting, absent or unreadable leaves the version unproved (typed `unknown`, never guessed). Its read-set is closed with the others.
 const spellings=[...new Set(Object.values(films).map(f=>f.payloadFilmSpelling).filter(Boolean))];
 if(spellings.length){
  const proved=await resolve(env,spellings,{budget});
  for(const capture of proved.captures)if(!captures.some(c=>c.digest===capture.digest&&!c.setWise===!capture.setWise))captures.push(capture);
  for(const [filmId,facts] of Object.entries(films)){
   const spelling=facts.payloadFilmSpelling;
   if(!spelling)continue;
   const answer=proved.byKey[spelling];
   if(answer?.state!=='resolved'||answer.filmId!==filmId){films[filmId]={...facts,state:'unknown',reason:'payload_film',prediction:null};}
  }
 }
 took('spellings');
 const byKey=Object.create(null);
 for(const key of new Set(keys)){
  const mapping=resolved[key];
  if(mapping.state!=='resolved'){byKey[key]={state:mapping.state,reason:mapping.reason,entry:null};continue;}
  const facts=films[mapping.filmId]??{state:'unknown',reason:'missing_answer'};
  byKey[key]={state:facts.state,filmId:mapping.filmId,...(facts.versionId?{versionId:facts.versionId,boundGenerationId:facts.boundGenerationId}:{}),...(facts.fingerprint?{currentGenerationId:facts.fingerprint.generationEventId,fingerprintHash:facts.fingerprint.fingerprintHash}:{}),...(mapping.redirectedFrom?{redirectedFrom:mapping.redirectedFrom}:{}),...(facts.reason?{reason:facts.reason}:{}),...(facts.to?{to:facts.to}:{}),fingerprintState:facts.fingerprintState??null,...(facts.fingerprintReason?{fingerprintReason:facts.fingerprintReason}:{}),entry:facts.state==='present'||facts.state==='absent'?viewEntryOf(facts,moodFacet):null};
 }
 return {route,token,byKey,captures};
}

// The canonical recovery observation (AIR-919 second review P1.1a). The freshness rule needs recovery facts keyed by the CANONICAL Film and the exact version/generation, plus the verdict of the material-input
// currency (ADR 0245 decision 7). The provider boundary is explicit and is not implemented here (P17e supplies it); until a provider proves ALL of the following the scope answers `prediction_view_recovery_unproven`:
//   coverage === 'canonical', ready === true, a non-empty string `revision`, and the functions
//   `deniesPrediction({filmId,versionId,generationId})`, `deniesFingerprint({filmId,generationId,fingerprintHash})`, `materiallyStale({filmId,versionId,generationId})` (a boolean: the recorded input basis no longer
//   matches the Film's current material input; anything else is unproved) and `observe()` (the same {coverage,ready,revision} again, for the closing fence).
// The consumers keep their public ids: `ownersOf` maps each key read to the PROVED canonical owner and exact version/generation of its facts (never to the payload's historical `filmId`); the adapter below presents
// the legacy-shaped overlay interface of the freshness rule over those canonical facts, and refuses a key it has no proved owner for.
const observationProblem=provider=>{
 if(!provider||typeof provider!=='object')return 'no_provider';
 if(provider.coverage!=='canonical')return 'coverage';
 if(provider.ready!==true)return 'not_ready';
 if(!text(provider.revision))return 'no_revision';
 return null;
};
const recoveryProblem=provider=>{
 const observed=observationProblem(provider);
 if(observed)return observed;
 for(const name of ['deniesPrediction','deniesFingerprint','materiallyStale','observe'])if(typeof provider[name]!=='function')return 'missing_'+name;
 return null;
};
// The proved-owner record the adapter keys on: the canonical Film and the exact version, bound generation, designated generation and fingerprint hash of ITS facts. The one construction is shared by `read` and by the
// bounded footer facts of the repository (`readFooterFacts` carries exactly these ids, each withheld with the fact it identifies), so a footer composed offline is checked against the same adapter.
export const ownerRecordOf=(filmId,facts)=>({filmId,versionId:facts.versionId??null,boundGenerationId:facts.boundGenerationId??null,currentGenerationId:facts.currentGenerationId??null,fingerprintHash:facts.fingerprintHash??null});
export function canonicalRecoveryAdapter(provider,ownersOf,refuse){
 const owner=key=>{
  const fact=ownersOf.get(String(key));
  if(!fact||!text(fact.filmId))throw refuse('prediction_view_recovery_unproven','no proved owner for '+String(key));
  return fact;
 };
 const verdict=value=>{if(typeof value!=='boolean')throw refuse('prediction_view_recovery_unproven','verdict not boolean');return value;};
 return {
  ready:true,revision:provider.revision,size:provider.size??null,coverage:'canonical',
  deniesPrediction(key){const fact=owner(key);if(!text(fact.versionId))throw refuse('prediction_view_recovery_unproven','no version fact');return verdict(provider.deniesPrediction({filmId:fact.filmId,versionId:fact.versionId,generationId:fact.boundGenerationId??null}));},
  deniesFingerprint(key){const fact=owner(key);return verdict(provider.deniesFingerprint({filmId:fact.filmId,generationId:fact.currentGenerationId??null,fingerprintHash:fact.fingerprintHash??null}));},
  materiallyStale(key){const fact=owner(key);if(!text(fact.versionId))throw refuse('prediction_view_recovery_unproven','no version fact');return verdict(provider.materiallyStale({filmId:fact.filmId,versionId:fact.versionId,generationId:fact.boundGenerationId??null}));},
 };
}

// The Worker-facing seam (`PredictionViewRead` in the Worker scope, wired by P17e). `facadeFor(env)` yields the P17a facade of the request; `recoveryFor(env)` (optional) yields the CANONICAL recovery provider described above:
// without a provider that proves its coverage, readiness and revision the scope answers `prediction_view_recovery_unproven`, never a legacy overlay and never "no recovery".
// `select(env)` reads the route ONCE and pins its token. At `film_id` it answers the scope below. At `legacy` (the default) it answers `{legacy:true,token,still}`: the consumer takes its unchanged path but STILL closes the
// original route observation at the end of its response (a route that moved during the request refuses instead of mixing two authorities). An unreadable route refuses.
// `read` refuses a token that moved during the read and remembers the identity read-sets and the canonical owner of every key; `still` closes the whole answer after the consumer composed it (the Ratings, metadata and
// membership operations included): identity read-sets (negative ones too) first, then the pinned recovery observation, and LAST the original route, so movement during any earlier read refuses.
export function createPredictionViewRead({facadeFor,recoveryFor=null}){
 if(typeof facadeFor!=='function')throw new PredictionViewError('facade_factory_required');
 const refuse=(code,detail)=>new PredictionViewError(code,detail);
 return {
  async select(env){
   const facade=facadeFor(env);
   const pinned=await facade.route();
   if(pinned.problem)throw refuse('prediction_view_route_unreadable');
   const closeRoute=async()=>{
    const now=await facade.route();
    if(now.problem||now.route!==pinned.route||now.token!==pinned.token)throw refuse('prediction_view_route_moved');
    return true;
   };
   if(pinned.route!=='film_id')return {legacy:true,token:pinned.token,still:closeRoute};
   const captures=new Map(),owners=new Map();
   let provider=null,pinnedRevision=null,prepared=null;
   return {
    token:pinned.token,
    async read(keys,moodFacet=null,timings=null,{setWise=false}={}){
     const answer=await readViewEntries({env,facade,keys,moodFacet,timings,setWise});
     if(answer.route!==null&&(answer.route!==pinned.route||answer.token!==pinned.token))throw refuse('prediction_view_route_moved');
     for(const capture of answer.captures)captures.set(capture.digest,capture);
     for(const [key,state] of Object.entries(answer.byKey))if(state.filmId)owners.set(key,ownerRecordOf(state.filmId,state));
     return answer;
    },
    // AIR-999: the view facts of canonical Films by film.id (no storage key, no identity round), in the facade's pages under this route observation. Closed by `still`.
    async readFilms(filmIds){
     const films={},ids=[...new Set(filmIds)];
     for(let at=0;at<ids.length;at+=MAX_FILMS_PER_CALL){
      const page=await facade.viewFacts(ids.slice(at,at+MAX_FILMS_PER_CALL));
      if(page.route!==pinned.route||page.token!==pinned.token)throw refuse('prediction_view_route_moved');
      Object.assign(films,page.films);
     }
     return films;
    },
    // AIR-649: a caller that read one Film's facts in its own batch hands over their proved owner, so `recovery()` below judges them exactly like facts `read` returned. Keyed by the canonical id.
    adopt(filmId,facts){owners.set(filmId,ownerRecordOf(filmId,{...facts,currentGenerationId:facts.fingerprint?.generationEventId??null,fingerprintHash:facts.fingerprint?.fingerprintHash??null}));},
    // AIR-891: the materially stale versions (`film.id|versionId`) for a page that excludes them before its LIMIT. The provider read here is the one the next `recovery()` judges with, so the request pays for it once;
    // without a proving provider the list is empty and `recovery()` refuses as before.
    async staleVersions(){
     if(typeof recoveryFor!=='function')return [];
     const candidate=await recoveryFor(env);
     if(recoveryProblem(candidate))return [];
     provider=prepared=candidate;pinnedRevision=candidate.revision;
     return candidate.staleVersions?.()??[];
    },
    async recovery(){
     if(typeof recoveryFor!=='function')throw refuse('prediction_view_recovery_unproven','no_provider');
     const candidate=prepared??await recoveryFor(env);
     prepared=null;
     const problem=recoveryProblem(candidate);
     if(problem)throw refuse('prediction_view_recovery_unproven',problem);
     if(provider&&candidate.revision!==pinnedRevision)throw refuse('prediction_view_recovery_moved');
     provider=candidate;pinnedRevision=candidate.revision;
     return canonicalRecoveryAdapter(candidate,owners,refuse);
    },
    async still(){
     await closeIdentity(env,[...captures.values()]);
     if(provider){
      let seen;
      try{seen=await provider.observe();}catch{throw refuse('prediction_view_recovery_unproven','observe_failed');}
      const problem=observationProblem(seen);
      if(problem)throw refuse('prediction_view_recovery_unproven',problem);
      if(seen.revision!==pinnedRevision)throw refuse('prediction_view_recovery_moved');
     }
     return closeRoute();
    },
   };
  },
 };
}
