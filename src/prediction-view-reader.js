// AIR-919 (ADR 0245 node P17c): the DORMANT bounded reader of the prediction facts of the view consumers (catalog available, Finds, Similar, film page, footer, health, limbo).
// Not imported by the Worker bundle (the real bundle wiring is P17e, AIR-921); no route reads it, so it changes no behaviour while the route stays `legacy`.
//
// The consumers still hold the legacy storage ids (a Letterboxd id or `tmdb_<n>`) and their responses keep those keys. This module does three separate things:
//   1. `resolveStorageKeys`: legacy key -> canonical `film.id` through the trusted, non-conflicting `film_external_id` claim. Typed per key: `resolved`, `conflict` (any claim that is not the one
//      trusted owner), `unresolved` (no claim at all). A key is never guessed, never matched by title and never resolved through another key.
//   2. the P17a facade `viewFacts` (the film_id route only, route read before and after, no legacy fallback, no mixed answer).
//   3. `viewEntryOf`: the pure layout of one view entry from those facts. The same layout rule as the legacy `overlayedItem` (the parity oracle), written without importing the legacy authority.
// The `film.id` to legacy key mapping is presentation only: it names where a consumer's key points, it is not an identity authority and nothing is stored.
import {READ_CHUNK} from './film-prediction-repository.js';

export class PredictionViewError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='PredictionViewError';this.code=code;}}

const TMDB_KEY=/^tmdb_(\d+)$/;
const text=value=>typeof value==='string'&&value.length>0;
const CLAIMS_SQL='SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE (scheme=? AND value IN (SELECT value FROM json_each(?)))';
const isOwn=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;

// A legacy storage key is a Letterboxd id or `tmdb_<n>`; anything else is not a key this module can bridge.
export function schemeOf(key){
 if(!text(key))return null;
 const tmdb=TMDB_KEY.exec(key);
 return tmdb?{scheme:'tmdb',value:tmdb[1]}:{scheme:'letterboxd',value:key};
}

export async function resolveStorageKeys(db,keys){
 const unique=[...new Set(keys)];
 const result=Object.create(null);
 const byScheme={tmdb:new Map(),letterboxd:new Map()};
 for(const key of unique){
  const parsed=schemeOf(key);
  if(!parsed){result[key]={state:'unresolved',reason:'not_a_storage_key'};continue;}
  byScheme[parsed.scheme].set(parsed.value,key);
 }
 for(const [scheme,values] of Object.entries(byScheme)){
  const list=[...values.keys()];
  for(let from=0;from<list.length;from+=READ_CHUNK){
   const chunk=list.slice(from,from+READ_CHUNK);
   const rows=(await db.prepare(CLAIMS_SQL).bind(scheme,JSON.stringify(chunk)).all()).results??[];
   const claims=new Map();
   for(const row of rows){const list=claims.get(String(row.value))||[];list.push(row);claims.set(String(row.value),list);}
   for(const value of chunk){
    const key=values.get(value),claim=claims.get(value)||[];
    const owners=new Set(claim.filter(isOwn).map(row=>row.film_id));
    if(!claim.length)result[key]={state:'unresolved',reason:'no_claim'};
    else if(owners.size===1&&claim.every(row=>isOwn(row)&&owners.has(row.film_id)))result[key]={state:'resolved',filmId:[...owners][0]};
    else result[key]={state:'conflict',reason:owners.size>1?'several_owners':'untrusted_or_conflicting_claim'};
   }
  }
 }
 return result;
}

// The layout of one view entry (the legacy `overlayedItem` rule): `prediction` is the verified payload, the fingerprint block and `impactFeatures` come from the current generation,
// the mood facet is derived by the caller's function. A Film with neither fact has no entry content (`null`): the caller decides whether a bare key is listed.
export function viewEntryOf(facts,moodFacet=null){
 if(!facts||(facts.prediction==null&&facts.fingerprint==null))return null;
 const item={};
 const fp=facts.fingerprint;
 if(fp){
  const body=fp.features||{};
  item.fingerprintHash=body.fingerprintHash;
  item.fingerprint={plotMechanics:body.plotMechanics,moodLabels:body.moodLabels,execution:body.execution,fingerprintHash:body.fingerprintHash};
  item.impactFeatures={fingerprintHash:body.fingerprintHash,fingerprintSchemaVersion:body.fingerprintSchemaVersion??fp.schemaVersion??null,fingerprintPromptVersion:fp.promptVersion??null,invalidatedAt:fp.invalidatedAt||null,plotMechanics:body.plotMechanics,execution:body.execution};
 }
 if(facts.prediction!=null)item.prediction=facts.prediction;
 if(typeof moodFacet==='function'&&(item.fingerprint||item.prediction))item.moodFacet=moodFacet(item.fingerprint,item.prediction);
 return item;
}

// The scoped read: for the keys a consumer actually needs, the typed state per key and the view entry. `facade` is the P17a facade. Nothing is read for a key that is not `resolved`, and one
// Film reached by two keys is read once. A route or token problem is every key's `unknown`, never a partial or mixed answer.
export async function readViewEntries({db,facade,keys,moodFacet=null}){
 if(!db||typeof db.prepare!=='function')throw new PredictionViewError('d1_binding_required');
 if(!facade||typeof facade.viewFacts!=='function')throw new PredictionViewError('facade_required');
 const resolved=await resolveStorageKeys(db,keys);
 const filmIds=[...new Set(Object.values(resolved).filter(row=>row.state==='resolved').map(row=>row.filmId))];
 const answer=filmIds.length?await facade.viewFacts(filmIds):{route:null,token:null,films:{}};
 const byKey=Object.create(null);
 for(const key of new Set(keys)){
  const mapping=resolved[key];
  if(mapping.state!=='resolved'){byKey[key]={state:mapping.state,reason:mapping.reason,entry:null};continue;}
  const facts=answer.films?.[mapping.filmId]??{state:'unknown',reason:'missing_answer'};
  byKey[key]={state:facts.state,filmId:mapping.filmId,...(facts.reason?{reason:facts.reason}:{}),...(facts.to?{to:facts.to}:{}),entry:facts.state==='present'||facts.state==='absent'?viewEntryOf(facts,moodFacet):null};
 }
 return {route:answer.route,token:answer.token,byKey};
}

// The Worker-facing seam (`PredictionViewRead` in the Worker scope, wired by P17e). `facadeFor(env)` yields the P17a facade of the request. `select(env)` reads the route ONCE and pins its token:
// `legacy` (the default) answers null so the consumer takes its unchanged path; an unreadable route refuses; at `film_id` it answers the scope below. `read` refuses a token that moved during
// the read, `still` re-reads the route after the consumer composed its answer, so a response never mixes two authorities.
export function createPredictionViewRead({facadeFor}){
 if(typeof facadeFor!=='function')throw new PredictionViewError('facade_factory_required');
 const refuse=code=>{const error=new PredictionViewError(code);error.code=code;return error;};
 return {
  async select(env){
   const facade=facadeFor(env);
   const pinned=await facade.route();
   if(pinned.problem)throw refuse('prediction_view_route_unreadable');
   if(pinned.route!=='film_id')return null;
   return {
    token:pinned.token,
    async read(keys,moodFacet=null){
     const answer=await readViewEntries({db:env?.DB??null,facade,keys,moodFacet});
     if(answer.route!==null&&(answer.route!==pinned.route||answer.token!==pinned.token))throw refuse('prediction_view_route_moved');
     return answer;
    },
    async still(){
     const now=await facade.route();
     if(now.problem||now.route!==pinned.route||now.token!==pinned.token)throw refuse('prediction_view_route_moved');
     return true;
    },
   };
  },
 };
}
