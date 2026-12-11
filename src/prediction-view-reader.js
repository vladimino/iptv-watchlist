// AIR-919 (ADR 0245 node P17c): the DORMANT bounded reader of the prediction facts of the view consumers (catalog available, Finds, Similar, film page, footer, health, limbo).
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
import {resolveFilmIdentityBatch,fenceFilmIdentity,createStatementBudget,IDENTITY_MAX_ROUNDS,IDENTITY_MAX_FILMS} from './film-aggregate-resolver.js';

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
   if(answer.verdict==='found'||answer.verdict==='redirected'){
    result[key]={state:'resolved',filmId:answer.filmId,...(answer.redirectedFrom?.length?{redirectedFrom:answer.redirectedFrom}:{})};
    if(answer.capture&&!captures.has(answer.capture.digest))captures.set(answer.capture.digest,{keys:answer.capture.keys,digest:answer.capture.digest,generation:answer.capture.generation});
   }
   else if(answer.verdict==='absent')result[key]={state:'unresolved',reason:'no_claim'};
   else if(answer.verdict==='unavailable'||answer.verdict==='invalid')result[key]={state:'unknown',reason:'identity_'+(answer.reason||answer.verdict)};
   else result[key]={state:'identity_conflict',reason:answer.verdict+(answer.reason?':'+answer.reason:'')};
  });
 }
 return {byKey:result,captures:[...captures.values()]};
}

// The closing observation of identity: every captured read-set is read again with the existing fence, after the consumer composed its whole response. A moved or unreadable identity refuses.
export async function closeIdentity(env,captures){
 if(!captures.length)return true;
 const budget=createStatementBudget(captures.length);
 budget.reserve(captures.length);
 for(const capture of captures){
  const fence=await fenceFilmIdentity(env,{fence:{keys:capture.keys,digest:capture.digest,generation:capture.generation}},budget);
  if(!fence.ok)throw new PredictionViewError('prediction_view_identity_moved',fence.reason);
 }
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

// The scoped read: for the keys a consumer actually needs, the typed state per key and the view entry. `facade` is the P17a facade. Nothing is read for a key that is not `resolved`, and one Film reached by two keys
// is read once. Films are read in pages of the facade's allowance under ONE route observation (a page that answers another route or token refuses the whole answer): the candidate set is never truncated.
// A route or token problem is every key's `unknown`, never a partial or mixed answer.
export async function readViewEntries({env,facade,keys,moodFacet=null,budget=null,pageSize=MAX_FILMS_PER_CALL}){
 const db=env?.DB??null;
 if(!db||typeof db.prepare!=='function')throw new PredictionViewError('d1_binding_required');
 if(!facade||typeof facade.viewFacts!=='function')throw new PredictionViewError('facade_required');
 const {byKey:resolved,captures}=await resolveStorageKeys(env,keys,{budget});
 const filmIds=[...new Set(Object.values(resolved).filter(row=>row.state==='resolved').map(row=>row.filmId))];
 const films={};let route=null,token=null;
 for(let at=0;at<filmIds.length;at+=pageSize){
  const page=await facade.viewFacts(filmIds.slice(at,at+pageSize));
  if(at>0&&(page.route!==route||page.token!==token))throw new PredictionViewError('prediction_view_route_moved');
  route=page.route;token=page.token;
  Object.assign(films,page.films);
 }
 const byKey=Object.create(null);
 for(const key of new Set(keys)){
  const mapping=resolved[key];
  if(mapping.state!=='resolved'){byKey[key]={state:mapping.state,reason:mapping.reason,entry:null};continue;}
  const facts=films[mapping.filmId]??{state:'unknown',reason:'missing_answer'};
  byKey[key]={state:facts.state,filmId:mapping.filmId,...(mapping.redirectedFrom?{redirectedFrom:mapping.redirectedFrom}:{}),...(facts.reason?{reason:facts.reason}:{}),...(facts.to?{to:facts.to}:{}),fingerprintState:facts.fingerprintState??null,...(facts.fingerprintReason?{fingerprintReason:facts.fingerprintReason}:{}),entry:facts.state==='present'||facts.state==='absent'?viewEntryOf(facts,moodFacet):null};
 }
 return {route,token,byKey,captures};
}

// The Worker-facing seam (`PredictionViewRead` in the Worker scope, wired by P17e). `facadeFor(env)` yields the P17a facade of the request; `recoveryFor(env)` (optional) yields the CANONICAL recovery facts the
// freshness rule needs (the provider boundary shared with AIR-918): without it the scope answers `prediction_view_recovery_unproven`, never a legacy overlay and never "no recovery".
// `select(env)` reads the route ONCE and pins its token: `legacy` (the default) answers null so the consumer takes its unchanged path; an unreadable route refuses; at `film_id` it answers the scope below.
// `read` refuses a token that moved during the read and remembers the identity read-sets; `still` re-reads the route AND the identity read-sets after the consumer composed its WHOLE answer (the Ratings,
// metadata and membership operations included), so a response never mixes two authorities.
export function createPredictionViewRead({facadeFor,recoveryFor=null}){
 if(typeof facadeFor!=='function')throw new PredictionViewError('facade_factory_required');
 const refuse=(code,detail)=>new PredictionViewError(code,detail);
 return {
  async select(env){
   const facade=facadeFor(env);
   const pinned=await facade.route();
   if(pinned.problem)throw refuse('prediction_view_route_unreadable');
   if(pinned.route!=='film_id')return null;
   const captures=new Map();
   return {
    token:pinned.token,
    async read(keys,moodFacet=null){
     const answer=await readViewEntries({env,facade,keys,moodFacet});
     if(answer.route!==null&&(answer.route!==pinned.route||answer.token!==pinned.token))throw refuse('prediction_view_route_moved');
     for(const capture of answer.captures)captures.set(capture.digest,capture);
     return answer;
    },
    async recovery(){
     if(typeof recoveryFor!=='function')throw refuse('prediction_view_recovery_unproven');
     const overlay=await recoveryFor(env);
     if(!overlay||typeof overlay.deniesPrediction!=='function'||typeof overlay.deniesFingerprint!=='function')throw refuse('prediction_view_recovery_unproven');
     return overlay;
    },
    async still(){
     const now=await facade.route();
     if(now.problem||now.route!==pinned.route||now.token!==pinned.token)throw refuse('prediction_view_route_moved');
     await closeIdentity(env,[...captures.values()]);
     return true;
    },
   };
  },
 };
}
