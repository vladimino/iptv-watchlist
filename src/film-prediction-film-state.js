// AIR-918 (ADR 0245 node P17b, Accepted). The DORMANT addressed per-Film state adapter of Predictions: what `readFilmState` / `readFilmStateCurrent` and the ordinary per-Film consumers (per-film diagnostics,
// the admin recovery read side) ask, answered from the P17a read facade by canonical `film.id`.
//   * route `legacy`  : NOT served here (`handled:false`). The caller keeps its own unchanged read of the old authority; this module does not read, wrap or compare it.
//   * route `film_id` : the typed state of ONE Film from the relational tables through `facade.state` (a bounded addressed read: pointer, exact version, bound generation, current generation).
// The route is decided by the facade (injected); this card defines no marker. Nothing here imports the repository, a Worker file or R2, and nothing writes (ADR 0107). It is not in the Worker bundle: wiring it
// is P17e. P5 owns freshness and selection, P6 the runner and the writer; this adapter only reports facts and never decides whether a Film is current, due or queued.
//
// Contract:
//  * `state(filmId)` is the TYPED, non-throwing per-Film answer: `present`, `conflict`, `absent`, `redirected`, `unknown_film`, `unknown`, or `{route:'legacy',handled:false}`. A failed, moved or unprovable read is `unknown`, never
//    `absent`, and never answered from the other authority (no fallback on unknown).
//  * Exact binding: a `present` answer is only returned when the pointer, the version row, the payload and the bound generation agree on Film, version, generation id, fingerprint hash and schema version. The fingerprint
//    the consumer sees is the independent current usable generation (`currentGeneration`), with its own generation id and the one-way `invalidatedAt`; the prediction is the exact version, bound to its own generation.
//    The two are reported side by side, never merged, so a consumer can tell "the prediction's fingerprint" (`bound`) from "the current fingerprint" (`fingerprint`).
//  * `stateByStorageId(id)` accepts a canonical `film:*` id directly; any other spelling (a Letterboxd id, `tmdb_<n>`) is resolved ONLY through the injected `resolveFilmId` (the trusted canonical identity bridge), and
//    only under the `film_id` route. An absent, retired, conflicting or unreadable identity is typed and never guessed from a title, a slug or an alias.
//  * `readLegacyShape(storageId)` is the external contract boundary for callers that still consume the legacy `{fingerprint, predictions}` shape. `{handled:false}` means the legacy route (read the old
//    authority yourself); a served answer is `{handled:true,value}`; everything the legacy shape cannot express honestly (`conflict`, `redirected`, `unknown_film`, `unknown`) throws `FilmStateError`, which an existing
//    caller already treats as "unavailable" and never as "no prediction". `predictions.history` is deliberately not part of this adapter: the replaced versions are the lineage reads of the facade (history API), and the shape says so with `historyOmitted:true`. The one caller that
//    reads it, the legacy submit writer (P6, src/enrichment.js), fails closed on that marker (docs/evidence/prediction/air-918-p17b-readfilmstate-2026-12-10.md).
const ROUTE_LEGACY='legacy';
export const LEGACY_ROUTE=Object.freeze({handled:false,route:ROUTE_LEGACY});
export class FilmStateError extends Error{constructor(code,state,detail){super(code+(detail?': '+detail:''));this.name='FilmStateError';this.code=code;this.state=state??null;}}

const text=value=>typeof value==='string'&&value.length>0;
const unknown=(reason,extra={})=>({state:'unknown',reason,...extra});
const FILM_ID=/^film:.+/;
const BRIDGE_UNKNOWN={absent:'no_canonical_film',retired:'identity_retired',conflict:'identity_conflict'};
const isBudget=error=>error?.code==='budget_exceeded'||error?.cause?.code==='budget_exceeded';

// The legacy adapter handed to the facade: the sentinel only. The legacy route is fenced like any other (route read before and after), and answers "not served here".
const SENTINEL={state:async()=>({state:'legacy_route'})};

function parseFeatures(content){
 try{
  const body=JSON.parse(content.features_json);
  return body&&typeof body==='object'&&!Array.isArray(body)?body:null;
 }catch{return null;}
}

// The typed state of a `present` Film from the repository's addressed read, or `unknown` with the reason the binding failed.
function presentState(filmId,answer){
 const {current,version,boundGeneration,currentGeneration}=answer;
 const row=version?.row,payload=version?.payload;
 if(!payload||typeof payload!=='object'||payload.filmId!==filmId)return unknown('binding_mismatch',{detail:'payload_film'});
 if(!boundGeneration||boundGeneration.state!=='present')return unknown('bound_generation_unreadable');
 const g=boundGeneration.row;
 if(row.film_id!==filmId||row.version_id!==current.versionId)return unknown('binding_mismatch',{detail:'version_row'});
 if(row.bound_fingerprint_generation_id!==current.boundGenerationId||g.generation_event_id!==current.boundGenerationId)return unknown('binding_mismatch',{detail:'bound_generation'});
 if(g.fingerprint_hash!==current.boundFingerprintHash||payload.fingerprintHash!==g.fingerprint_hash)return unknown('binding_mismatch',{detail:'fingerprint_hash'});
 if(Number(g.schema_version)!==Number(current.boundSchemaVersion)||Number(payload.fingerprintSchemaVersion)!==Number(g.schema_version))return unknown('binding_mismatch',{detail:'fingerprint_schema'});
 const bound={generationId:g.generation_event_id,fingerprintHash:g.fingerprint_hash,schemaVersion:Number(g.schema_version),promptVersion:Number(g.prompt_version),invalidatedAt:g.invalidated_at??null};
 const prediction={versionId:current.versionId,payload,boundGenerationId:current.boundGenerationId,generatedAt:current.generatedAt??null,payloadSha256:current.payloadSha256??null};
 return {state:'present',filmId,prediction,bound,...fingerprintOf(filmId,current,currentGeneration)};
}

// The current usable generation (independent of the bound one) with its parsed content; null when the pointer names none.
function fingerprintOf(filmId,current,generation){
 if(!current.currentGenerationId)return {fingerprint:null,currentGenerationId:null};
 if(!generation||generation.state!=='present'||generation.row.generation_event_id!==current.currentGenerationId)return {fingerprintProblem:'current_generation_unreadable'};
 const body=parseFeatures(generation.content);
 if(!body||body.fingerprintHash!==generation.row.fingerprint_hash||generation.content.fingerprint_hash!==generation.row.fingerprint_hash)return {fingerprintProblem:'current_content_unreadable'};
 return {currentGenerationId:current.currentGenerationId,fingerprint:{
  generationId:current.currentGenerationId,fingerprintHash:generation.row.fingerprint_hash,schemaVersion:Number(generation.row.schema_version),promptVersion:Number(generation.row.prompt_version),
  invalidatedAt:generation.row.invalidated_at??null,body}};
}

function typedFrom(filmId,answer){
 const current=answer?.current;
 if(!current)return unknown('state_missing');
 switch(current.state){
  case 'absent':return {state:'absent',filmId};
  case 'redirected':return {state:'redirected',filmId,to:current.to};
  case 'unknown_film':return {state:'unknown_film',filmId,reason:current.reason};
  case 'unknown':return unknown(current.reason||'read_failed',{filmId,...(current.detail?{detail:current.detail}:{})});
  case 'conflict':{
   const out={state:'conflict',filmId,reason:current.reason??null};
   const f=fingerprintOf(filmId,current,answer.currentGeneration);
   if(f.fingerprintProblem)return unknown(f.fingerprintProblem,{filmId});
   return {...out,...f};
  }
  case 'present':{
   const out=presentState(filmId,answer);
   if(out.state==='unknown')return {...out,filmId};
   if(out.fingerprintProblem)return unknown(out.fingerprintProblem,{filmId});
   return out;
  }
  default:return unknown('state_invalid',{filmId});
 }
}

export function createFilmStateReader({facade,resolveFilmId=null}={}){
 if(!facade||typeof facade.state!=='function'||typeof facade.route!=='function')throw new FilmStateError('facade_required');
 // The one addressed read of a canonical Film. `facade` is built with the repository for `film_id` and `legacySentinel` for `legacy`.
 async function state(filmId){
  if(!text(filmId)||!FILM_ID.test(filmId))return {state:'unknown_film',filmId,reason:'not_a_film_id'};
  const result=await facade.state(filmId);
  if(result.route===ROUTE_LEGACY)return {...LEGACY_ROUTE};
  const answer=result.state;
  if(answer?.state==='legacy_route')return {...LEGACY_ROUTE};
  if(result.route===null||answer?.state==='unknown'&&!answer.current)return {...(answer||unknown('route_unreadable')),filmId,route:result.route};
  return {...typedFrom(filmId,answer),route:result.route,token:result.token};
 }

 // A storage spelling resolved to its canonical Film, only when the film_id route serves.
 async function stateByStorageId(storageId){
  if(!text(storageId))throw new FilmStateError('storage_id_required');
  if(FILM_ID.test(storageId))return state(storageId);
  const route=await facade.route();
  if(route.problem)return unknown(route.problem,{storageId});
  if(route.route===ROUTE_LEGACY)return {...LEGACY_ROUTE};
  if(typeof resolveFilmId!=='function')return unknown('identity_resolver_unavailable',{storageId,route:route.route});
  let bridge;
  try{bridge=await resolveFilmId(storageId);}
  catch(error){if(isBudget(error))throw error;return unknown('identity_unreadable',{storageId,route:route.route,detail:typeof error?.code==='string'?error.code:undefined});}
  if(bridge?.state!=='ok'||!text(bridge.filmId)||!FILM_ID.test(bridge.filmId))return unknown(BRIDGE_UNKNOWN[bridge?.state]??'identity_unknown',{storageId,route:route.route});
  const typed=await state(bridge.filmId);
  return typed.handled===false?typed:{...typed,storageId};
 }

 // The external contract boundary: the legacy `{fingerprint, predictions}` shape, only for a state it can express.
 // `readFilmState` and `readFilmStateCurrent` read the same bounded state (neither carries the replaced versions). `fingerprint` is the independent current usable generation as the legacy fingerprint record (its body, hash, schema, prompt version and the one-way `invalidatedAt`); `predictions.current` is the exact version payload.
 async function readLegacyShape(storageId){
  const typed=await stateByStorageId(storageId);
  if(typed.handled===false)return typed;
  if(typed.state==='absent')return {handled:true,value:{fingerprint:null,predictions:null}};
  if(typed.state!=='present')throw new FilmStateError('film_state_'+typed.state,typed.state,typed.reason);
  const f=typed.fingerprint;
  const fingerprint=f?{...f.body,fingerprintHash:f.fingerprintHash,fingerprintSchemaVersion:f.schemaVersion,fingerprintPromptVersion:f.promptVersion,...(f.invalidatedAt?{invalidatedAt:f.invalidatedAt}:{})}:null;
  return {handled:true,value:{fingerprint,predictions:{current:typed.prediction.payload,historyOmitted:true}}};
 }

 return {state,stateByStorageId,readLegacyShape};
}

// The `legacy` adapter to give the P17a facade next to the repository: it makes the legacy route answer "not served here" inside the facade's own route fence.
export const legacySentinel=SENTINEL;
