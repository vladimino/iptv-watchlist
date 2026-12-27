// AIR-918 (ADR 0245 node P17b, Accepted). The DORMANT addressed per-Film state adapter of Predictions: what `readFilmState` / `readFilmStateCurrent` and the ordinary per-Film consumers (per-film diagnostics, the admin
// recovery read side) ask, answered from the P17a read facade by canonical `film.id`. Not in the Worker bundle: P17e wires it, P11 flips the route. P5 owns freshness and selection, P6 the runner and the writer, P17d the
// queue-specific diagnostics; this adapter only reports facts and never decides whether a Film is current, due or queued.
//
// ONE AUTHORITY PER OPERATION. A consumer operation is pinned to the route and token observed at its start (`pinned`): the identity bridge, the addressed read AND the caller's own actual legacy read all run inside the pin,
// the route is read again at the end, and a route that moved, changed token, cannot be read or is invalid refuses the whole operation (`FilmStateError route_moved|route_unreadable`). Nothing is answered from the other
// authority, a stale answer is never returned, and a failed read or branch is never read as "legacy": the legacy branch is taken only when the pinned route IS `legacy`.
//   * route `legacy`  : the caller's own unchanged read of the old authority runs inside the pin; this module neither reads, wraps nor compares it.
//   * route `film_id` : the typed state of ONE Film from the relational tables through `facade.state` (one coherent D1 batch: pointer, exact version, bound and current generation).
//
// Contract:
//  * `state(filmId)` is the TYPED, non-throwing per-Film answer: `present`, `conflict`, `absent`, `redirected`, `unknown_film`, `unknown`, or `{handled:false}` ONLY when the facade explicitly answered the legacy sentinel.
//    A failed, moved or unprovable read is `unknown`, never `absent`, and never answered from the other authority.
//  * Exact binding: `present` is returned only when the pointer, the version row, its payload and the bound generation agree on Film, version, generation id, fingerprint hash and schema version. The prediction is the exact
//    version bound to its own generation; the fingerprint is the independent current usable generation, reported side by side (`bound` / `fingerprint`, `sameGeneration`), never merged. The generation occurrence keeps its
//    own provenance (`generatedAt`, `origin`, `produced`, `invalidatedAt` from the generation row, not from the content). A failure of the CURRENT generation evidence withdraws that fact alone
//    (`fingerprintProblem`), never the prediction. A Film with no pointer is `absent`: no current generation is guessed from history.
//  * Storage spellings (a Letterboxd id, `tmdb_<n>`) are resolved ONLY through the injected trusted canonical identity bridge, only under the `film_id` route, and the identity is fenced (resolved again after the read).
//    An absent, retired, conflicting or unreadable identity is typed. No Ratings coverage, alias set or holder voting is consulted: one spelling resolves to one canonical Film.
//  * `serve(storageId, legacyRead)` is the external contract boundary for callers that consume the legacy `{fingerprint, predictions}` shape; `conflict`, `redirected`, `unknown_film`, `unknown` and a withdrawn
//    fingerprint throw `FilmStateError` (the callers' existing "unavailable" path), never an empty state. `predictions.history` is not part of this adapter (the replaced versions are the lineage reads of the facade):
//    the shape says so with `historyOmitted:true` and the legacy submit writer (P6) fails closed on it.
const ROUTE_LEGACY='legacy',ROUTE_FILM_ID='film_id';
export const LEGACY_ROUTE=Object.freeze({handled:false,route:ROUTE_LEGACY});
export class FilmStateError extends Error{constructor(code,state,detail){super(code+(detail?': '+detail:''));this.name='FilmStateError';this.code=code;this.state=state??null;}}

const text=value=>typeof value==='string'&&value.length>0;
const unknown=(reason,extra={})=>({state:'unknown',reason,...extra});
const FILM_ID=/^film:.+/;
const BRIDGE_UNKNOWN={absent:'no_canonical_film',retired:'identity_retired',conflict:'identity_conflict'};
const BRIDGE_IDENTITY={absent:'none',retired:'none',conflict:'conflict'};
const isBudget=error=>error?.code==='budget_exceeded'||error?.cause?.code==='budget_exceeded';

// The `legacy` adapter handed to the facade next to the repository: the route fence of the facade then also covers the "not served here" answer of the typed `state()`.
export const legacySentinel=Object.freeze({state:async()=>({state:'legacy_route'})});

function parseFeatures(content){
 try{
  const body=JSON.parse(content.features_json);
  return body&&typeof body==='object'&&!Array.isArray(body)?body:null;
 }catch{return null;}
}
const generationFacts=row=>({generationId:row.generation_event_id,fingerprintHash:row.fingerprint_hash,schemaVersion:Number(row.schema_version),promptVersion:Number(row.prompt_version),origin:row.origin??null,produced:row.produced??null,generatedAt:row.generated_at??null,invalidatedAt:row.invalidated_at??null});

// The current usable generation (independent of the bound one) with its parsed content. A failure of this evidence is the fingerprint's alone.
function currentFingerprintOf(current,generation){
 if(!current.currentGenerationId)return {fingerprint:null,currentGenerationId:null};
 const problem=fingerprintProblem=>({fingerprint:null,currentGenerationId:current.currentGenerationId,fingerprintProblem});
 if(!generation||generation.state==='missing')return problem('current_generation_unreadable');
 if(generation.state!=='present'||generation.row.generation_event_id!==current.currentGenerationId)return problem('current_generation_unreadable');
 if(generation.contentProblem)return problem(generation.contentProblem==='content_too_large'?'current_content_too_large':'current_content_unreadable');
 const body=parseFeatures(generation.content);
 if(!body||body.fingerprintHash!==generation.row.fingerprint_hash||generation.content.fingerprint_hash!==generation.row.fingerprint_hash)return problem('current_content_unreadable');
 const occurrence=occurrenceOf(generation.row);
 if(occurrence.problem)return problem(occurrence.problem);
 // The body is content; what produced THIS occurrence is the generation row's own provenance. Body keys that name provenance never stand for it.
 // generatedAt / invalidatedAt are occurrence facts of the generation row too: a body date (verified content identity, not occurrence provenance) never stands for an absent row value.
 const {produced:_p,fields:_f,previous:_v,generatedAt:_g,invalidatedAt:_i,evidence:inline,...content}=body;
 const evidence=occurrence.evidence!==undefined?occurrence.evidence:inline;
 return {currentGenerationId:current.currentGenerationId,fingerprint:{...generationFacts(generation.row),...occurrence.facts,body:{...content,...(evidence!==undefined?{evidence}:{})}}};
}

// The authoritative current-occurrence provenance and evidence of the generation row: bounded by the same allowance as every body, a malformed or oversize value withdraws the current fact alone.
function occurrenceOf(row){
 const parse=(name,kind)=>{
  const bytes=row[name+'_bytes'];
  if(row[name]==null)return bytes!=null&&Number(bytes)>0?{problem:'current_provenance_too_large'}:{value:undefined};
  try{
   const value=JSON.parse(row[name]);
   if(kind==='array'&&!Array.isArray(value))return {problem:'current_provenance_unreadable'};
   if(kind==='object'&&(!value||typeof value!=='object'||Array.isArray(value)))return {problem:'current_provenance_unreadable'};
   return {value};
  }catch{return {problem:'current_provenance_unreadable'};}
 };
 const ev=parse('evidence_json'),pf=parse('produced_fields_json','array'),lr=parse('legacy_record_json','object');
 const problem=ev.problem||pf.problem||lr.problem;
 if(problem)return {problem};
 const facts={promptVersionSource:row.prompt_version_source??null,producedFields:pf.value??null,legacyRecord:lr.value??null,previous:lr.value?.previous??null};
 return {facts,evidence:ev.value};
}

// The typed state of a `present` Film from the repository's addressed read, or `unknown` with the reason the binding failed.
function presentState(filmId,answer){
 const {current,version,boundGeneration,currentGeneration}=answer;
 const payload=version?.payload;
 if(!payload||typeof payload!=='object')return unknown('binding_mismatch',{detail:'payload_film'});
 if(!boundGeneration||boundGeneration.state!=='present')return unknown('bound_generation_unreadable');
 const g=boundGeneration.row;
 // A native (submit) payload names its own canonical Film, hash and schema exactly. A historical import keeps its ORIGINAL hashed payload (never rewritten): the Film is owned by the row (the version and its bound
 // generation are rows of this Film, bound by the foreign key) and a payload fact is compared only where the payload carries it; a payload spelling of the Film that is not the canonical id needs the trusted identity proof.
 const imported=g.origin==='legacy_import';
 let proof=null;
 if(payload.filmId!==filmId){
  if(!imported||(payload.filmId!==undefined&&(typeof payload.filmId!=='string'||!payload.filmId||FILM_ID.test(payload.filmId))))return unknown('binding_mismatch',{detail:'payload_film'});
  if(payload.filmId!==undefined)proof=payload.filmId;
 }
 if(version.versionId!==current.versionId)return unknown('binding_mismatch',{detail:'version_row'});
 if(g.generation_event_id!==current.boundGenerationId)return unknown('binding_mismatch',{detail:'bound_generation'});
 const lacks=value=>imported&&value===undefined;
 if(g.fingerprint_hash!==current.boundFingerprintHash||(!lacks(payload.fingerprintHash)&&payload.fingerprintHash!==g.fingerprint_hash))return unknown('binding_mismatch',{detail:'fingerprint_hash'});
 if(Number(g.schema_version)!==Number(current.boundSchemaVersion)||(!lacks(payload.fingerprintSchemaVersion)&&Number(payload.fingerprintSchemaVersion)!==Number(g.schema_version)))return unknown('binding_mismatch',{detail:'fingerprint_schema'});
 const prediction={versionId:current.versionId,payload,boundGenerationId:current.boundGenerationId,generatedAt:current.generatedAt??null,payloadSha256:current.payloadSha256??null};
 const f=currentFingerprintOf(current,currentGeneration);
 return {state:'present',filmId,prediction,bound:generationFacts(g),sameGeneration:current.currentGenerationId===current.boundGenerationId,...f,...(proof?{payloadFilmSpelling:proof}:{})};
}

function typedFrom(filmId,answer){
 const current=answer?.current;
 if(!current)return unknown('state_missing',{filmId});
 const cost=answer.cost?{cost:answer.cost}:{};
 switch(current.state){
  case 'absent':return {state:'absent',filmId,...cost};
  case 'redirected':return {state:'redirected',filmId,to:current.to,...cost};
  case 'unknown_film':return {state:'unknown_film',filmId,reason:current.reason,...cost};
  case 'unknown':return unknown(current.reason||'read_failed',{filmId,...(current.detail?{detail:current.detail}:{}),...cost});
  case 'conflict':return {state:'conflict',filmId,reason:current.reason??null,...currentFingerprintOf(current,answer.currentGeneration),...cost};
  case 'present':{const out=presentState(filmId,answer);return {...out,filmId,...cost};}
  default:return unknown('state_invalid',{filmId});
 }
}

// The pure legacy-shape conversion of a typed state; throws for what the legacy shape cannot express honestly.
export function legacyShapeOf(typed){
 if(typed.state==='absent')return {fingerprint:null,predictions:null};
 if(typed.state!=='present')throw new FilmStateError('film_state_'+typed.state,typed.state,typed.reason);
 if(typed.fingerprintProblem)throw new FilmStateError('film_state_unknown','unknown',typed.fingerprintProblem);
 const f=typed.fingerprint;
 // generatedAt is the occurrence's own provenance (the generation row), the one the recovery fingerprint token names; equal content regenerated later is a different occurrence.
 const fingerprint=f?{...f.body,...(f.produced!=null?{produced:f.produced}:{}),...(f.producedFields?{fields:f.producedFields}:{}),...(f.previous?{previous:f.previous}:{}),fingerprintHash:f.fingerprintHash,fingerprintSchemaVersion:f.schemaVersion,fingerprintPromptVersion:f.promptVersion,...(f.generatedAt?{generatedAt:f.generatedAt}:{}),...(f.invalidatedAt?{invalidatedAt:f.invalidatedAt}:{})}:null;
 return {fingerprint,predictions:{current:typed.prediction.payload,historyOmitted:true}};
}

// The typed facts a per-Film DIAGNOSTIC needs (the legacy shape cannot express them): the exact version stays available when only the CURRENT fingerprint evidence failed, and that failure is typed as `partial` with its reason,
// never as an absent fingerprint. A state that cannot be proved (conflict, unknown, redirected) is `unavailable` with its reason; a Film with no pointer is a genuinely empty record.
export function recordOf(typed){
 if(typed.state==='absent')return {status:'recorded',fingerprint:null,predictions:null};
 if(typed.state!=='present')return {status:'unavailable',fingerprint:null,predictions:null,reason:'film_state_'+typed.state};
 const shape=legacyShapeOf({...typed,fingerprintProblem:undefined,fingerprint:typed.fingerprintProblem?null:typed.fingerprint});
 return {status:'recorded',fingerprint:shape.fingerprint,predictions:shape.predictions,...(typed.fingerprintProblem?{partial:true,fingerprintProblem:typed.fingerprintProblem}:{})};
}

export function createFilmStateReader({facade,resolveFilmId=null}={}){
 if(!facade||typeof facade.state!=='function'||typeof facade.route!=='function')throw new FilmStateError('facade_required');

 // The pin: the route and token of the whole operation. `branches[route](pin)` runs inside it; the route is read again afterwards.
 async function pinned(branches){
  const first=await facade.route();
  if(first.problem)throw new FilmStateError('route_unreadable','unknown',first.problem);
  const branch=branches[first.route];
  if(typeof branch!=='function')throw new FilmStateError('route_branch_unavailable','unknown',first.route);
  const value=await branch(first);
  const second=await facade.route();
  if(second.problem||second.route!==first.route||second.token!==first.token)throw new FilmStateError('route_moved','unknown');
  return value;
 }

 // The addressed read of a canonical Film (no pin of its own).
 async function stateOf(filmId,pin){
  if(!text(filmId)||!FILM_ID.test(filmId))return {state:'unknown_film',filmId,reason:'not_a_film_id'};
  const result=await facade.state(filmId);
  if(result.route!==ROUTE_FILM_ID||result.token!==pin.token||(result.state?.state==='unknown'&&result.state.reason==='route_moved'))throw new FilmStateError('route_moved','unknown');
  const typed={...typedFrom(filmId,result.state),route:result.route,token:result.token};
  return typed.payloadFilmSpelling?proveSpelling(typed,filmId):typed;
 }
 // A historical payload spelling of an imported version is proved by the injected trusted bridge, resolved twice (fenced): it must resolve to exactly this canonical Film. No resolver, an unreadable, absent,
 // retired, conflicting, foreign or moved identity leaves the version unproved (typed unknown); nothing is guessed from the spelling.
 async function proveSpelling(typed,filmId){
  const {payloadFilmSpelling:spelling,...rest}=typed;
  const withhold=detail=>unknown('payload_film_unproved',{filmId,detail,...(rest.cost?{cost:rest.cost}:{}),route:rest.route,token:rest.token});
  if(typeof resolveFilmId!=='function')return withhold('identity_resolver_unavailable');
  const first=await identityOf(spelling);
  if(first.problem)return withhold('identity_unreadable');
  if(first.bridge?.state!=='ok')return withhold(BRIDGE_UNKNOWN[first.bridge?.state]??'identity_unknown');
  if(first.bridge.filmId!==filmId)return withhold('identity_foreign');
  const again=await identityOf(spelling);
  if(again.problem||again.bridge?.state!=='ok'||again.bridge.filmId!==filmId)return withhold('identity_moved');
  return rest;
 }
 const identityOf=async storageId=>{
  try{return {bridge:await resolveFilmId(storageId)};}
  catch(error){if(isBudget(error))throw error;return {problem:typeof error?.code==='string'?error.code:'identity_unreadable'};}
 };
 // One storage spelling to its canonical Film and its typed state, under the pin. The identity is resolved before and after the read (fenced): a moved identity is unknown.
 async function addressedIn(storageId,pin){
  if(!text(storageId))throw new FilmStateError('storage_id_required');
  if(FILM_ID.test(storageId)){
   const state=await stateOf(storageId,pin);
   const identity=state.state==='unknown_film'?{status:'none',reason:state.reason,filmId:null}:state.state==='unknown'?{status:'unavailable',reason:state.reason,filmId:null}:{status:'present',reason:null,filmId:state.state==='redirected'?state.to:storageId,redirectedFrom:state.state==='redirected'?[storageId]:[]};
   return {identity,state};
  }
  if(typeof resolveFilmId!=='function')return {identity:{status:'unavailable',reason:'identity_resolver_unavailable',filmId:null},state:unknown('identity_resolver_unavailable',{storageId})};
  const first=await identityOf(storageId);
  const refuse=(status,reason)=>({identity:{status,reason,filmId:null},state:unknown(reason,{storageId})});
  if(first.problem)return refuse('unavailable','identity_unreadable');
  if(first.bridge?.state!=='ok'||!text(first.bridge.filmId)||!FILM_ID.test(first.bridge.filmId)){
   const reason=BRIDGE_UNKNOWN[first.bridge?.state]??'identity_unknown';
   return refuse(BRIDGE_IDENTITY[first.bridge?.state]??'unavailable',reason);
  }
  const filmId=first.bridge.filmId;
  const state=await stateOf(filmId,pin);
  const again=await identityOf(storageId);
  if(again.problem||again.bridge?.state!=='ok'||again.bridge.filmId!==filmId)return refuse('unavailable','identity_moved');
  return {identity:{status:'present',reason:null,filmId,redirectedFrom:[]},state:{...state,storageId}};
 }

 // `addressedIn` for a LIST of spellings at a bounded statement cost: one identity batch before and one after (`resolveFilmId.many`, the same fence) around one set-wise current read. The state is only the
 // pointer's typed state (no payload, no fingerprint), for a consumer that reads its own facts. An identity batch that cannot be read leaves every stored spelling unreadable; a resolver without `many` is asked per id.
 async function addressedMany(storageIds,pin){
  if(typeof resolveFilmId?.many!=='function')return Promise.all(storageIds.map(id=>addressedIn(id,pin)));
  const stored=storageIds.filter(id=>!FILM_ID.test(id));
  const batch=async()=>{
   if(!stored.length)return {answers:new Map()};
   try{return {answers:await resolveFilmId.many(stored)};}
   catch(error){if(isBudget(error))throw error;return {problem:'identity_unreadable'};}
  };
  const first=await batch();
  const canonical=id=>FILM_ID.test(id)?id:first.answers?.get(id)?.state==='ok'&&FILM_ID.test(first.answers.get(id).filmId||'')?first.answers.get(id).filmId:null;
  const ids=[...new Set(storageIds.map(canonical).filter(Boolean))];
  let current={};
  if(ids.length){
   const read=await facade.current(ids);
   if(read.route!==ROUTE_FILM_ID||read.token!==pin.token||Object.values(read.films).some(f=>f?.state==='unknown'&&f.reason==='route_moved'))throw new FilmStateError('route_moved','unknown');
   current=read.films;
  }
  const again=await batch();
  return storageIds.map(id=>{
   const refuse=(status,reason)=>({identity:{status,reason,filmId:null},state:unknown(reason,{storageId:id})});
   const direct=FILM_ID.test(id),filmId=canonical(id);
   if(!direct){
    if(first.problem)return refuse('unavailable',first.problem);
    const answer=first.answers.get(id);
    if(!filmId)return refuse(BRIDGE_IDENTITY[answer?.state]??'unavailable',BRIDGE_UNKNOWN[answer?.state]??'identity_unknown');
    if(again.problem||again.answers.get(id)?.state!=='ok'||again.answers.get(id).filmId!==filmId)return refuse('unavailable','identity_moved');
   }
   const state=current[filmId]??{state:'unknown',reason:'state_missing'};
   const identity=!direct?{status:'present',reason:null,filmId,redirectedFrom:[]}
    :state.state==='unknown_film'?{status:'none',reason:state.reason,filmId:null}:state.state==='unknown'?{status:'unavailable',reason:state.reason,filmId:null}:{status:'present',reason:null,filmId:state.state==='redirected'?state.to:id,redirectedFrom:state.state==='redirected'?[id]:[]};
   return {identity,state:{state:state.state,reason:state.reason??null,to:state.to??null}};
  });
 }

 // The typed, non-throwing answer for a canonical Film. `{handled:false}` only for the explicit legacy sentinel; an unknown answer under any route is unknown.
 async function state(filmId){
  if(!text(filmId)||!FILM_ID.test(filmId))return {state:'unknown_film',filmId,reason:'not_a_film_id'};
  const result=await facade.state(filmId);
  if(result.state?.state==='legacy_route'&&result.route===ROUTE_LEGACY)return {...LEGACY_ROUTE};
  if(result.route===null)return unknown(result.state?.reason||'route_unreadable',{filmId,route:null});
  if(result.route!==ROUTE_FILM_ID)return unknown(result.state?.reason||'route_branch_unavailable',{filmId,route:result.route});
  const typed={...typedFrom(filmId,result.state),route:result.route,token:result.token};
  if(!typed.payloadFilmSpelling)return typed;
  // The historical spelling proof reads the identity bridge AFTER the facade's own closing route check: the route and token are read once more after the proof, and a moved route is unknown, never the earlier state.
  const proved=await proveSpelling(typed,filmId);
  const closing=await facade.route();
  if(closing.problem||closing.route!==ROUTE_FILM_ID||closing.token!==typed.token)return unknown('route_moved',{filmId,route:closing.problem?null:closing.route});
  return proved;
 }

 // The typed answer for any storage spelling, one pinned operation.
 async function stateByStorageId(storageId){
  try{return await pinned({[ROUTE_LEGACY]:async()=>({...LEGACY_ROUTE}),[ROUTE_FILM_ID]:async pin=>({...(await addressedIn(storageId,pin)).state,route:ROUTE_FILM_ID,token:pin.token})});}
  catch(error){if(error instanceof FilmStateError)return unknown(error.code,{storageId});throw error;}
 }

 // The external contract boundary for a consumer of the legacy shape. `legacyRead()` is the caller's own unchanged read of the old authority; it runs inside the pin, so a route that moved while it ran refuses the
 // operation instead of returning a stale answer. Under `film_id` it is never called.
 async function serve(storageId,legacyRead){
  if(typeof legacyRead!=='function')throw new FilmStateError('legacy_read_required');
  return pinned({
   [ROUTE_LEGACY]:()=>legacyRead(),
   [ROUTE_FILM_ID]:async pin=>{
    const {state:typed}=await addressedIn(storageId,pin);
    return legacyShapeOf(typed);
   },
  });
 }

 // The identity and prediction record of one spelling for a consumer that needs the typed facts (per-Film diagnostics): `legacy(pin)` and `filmId(pin, addressed)` run under ONE pin.
 // `addressed(storageId)` answers `{identity,state}`, `addressedAll(storageIds)` the list form; the legacy branch is the caller's own unchanged composition.
 async function operation({legacy,filmId}){
  return pinned({
   [ROUTE_LEGACY]:pin=>legacy(pin),
   [ROUTE_FILM_ID]:pin=>filmId(pin,storageId=>addressedIn(storageId,pin),storageIds=>addressedMany(storageIds,pin)),
  });
 }

 // ONE pin for a whole bulk operation: the route is read once before `work` and once after it, however many Films `work` reads through `read(storageId,legacyRead)`.
 async function session(work){
  return pinned({
   [ROUTE_LEGACY]:()=>work((storageId,legacyRead)=>legacyRead()),
   [ROUTE_FILM_ID]:pin=>work(async storageId=>legacyShapeOf((await addressedIn(storageId,pin)).state)),
  });
 }

 return {state,stateByStorageId,serve,session,operation,pinned,legacyShape:legacyShapeOf,record:recordOf};
}
