// Read-only prediction queue diagnostics. AIR-98.
// Callers pass objects already loaded from storage. Nothing here writes, lists a
// bucket, or starts a run. Eligibility matches queueReadyIds, including its
// comparison of a numeric retryAt with the supplied clock.
const PREDICTION_DIAGNOSTIC_PAGE_MAX=20;

// AIR-657 (ADR 0216 G1). The typed canonical identity of the requested spelling, through the shared read-only resolver (AIR-646) and the shared candidate coverage (AIR-647, `readRatings`: link index, seeds, settlement and their
// before/after tokens): never a title, a year or a slug, and a storage key is never changed. `status` is `present` only for one survivor, a complete alias set, a requested spelling inside it and complete coverage; `partial` when the alias
// set is capped or the coverage is incomplete (absence, uniqueness and parity are then not established); `none`, `conflict` or `unavailable` otherwise. `attribution` says what a stored fact may be called:
// `canonical` (complete), `canonical_partial` (authorized aliases, incomplete coverage) or `raw_spelling` (the requested key alone, an observation of that key and not of the Film).
const PREDICTION_DIAGNOSTIC_IDENTITY_STATUS={found:'present',redirected:'present',absent:'none',retired:'none'};
function predictionDiagnosticRawIdentity(filmId,status,reason,extra={}){
 return {status,reason,attribution:'raw_spelling',survivor:null,redirectedFrom:[],storageIds:[filmId],coverage:null,...extra};
}
async function predictionDiagnosticIdentity(env,filmId){
 if(typeof FilmAggregateResolver==='undefined'||typeof FilmAggregate==='undefined'||typeof FilmPersonAuthority==='undefined')return predictionDiagnosticRawIdentity(filmId,'unavailable','resolver_unavailable');
 const budget=FilmAggregateResolver.createStatementBudget(FilmAggregateResolver.REQUEST_STATEMENT_BUDGET);
 if(!budget.reserve(FilmAggregateResolver.IDENTITY_FENCE_STATEMENTS))return predictionDiagnosticRawIdentity(filmId,'unavailable','budget_exceeded');
 let resolution;
 try{resolution=await FilmAggregateResolver.resolveFilmIdentity(env,filmId,{budget});}catch{return predictionDiagnosticRawIdentity(filmId,'unavailable','identity_unreadable');}
 if(resolution.http!==200){
  const status=PREDICTION_DIAGNOSTIC_IDENTITY_STATUS[resolution.verdict]||(resolution.verdict==='unavailable'||resolution.verdict==='invalid'?'unavailable':'conflict');
  return predictionDiagnosticRawIdentity(filmId,status,resolution.reason||resolution.verdict);
 }
 const set=FilmAggregate.aliases(resolution),survivor=resolution.filmId,redirectedFrom=resolution.redirectedFrom||[];
 if(!set.storageIds.includes(filmId)&&filmId!==survivor)return predictionDiagnosticRawIdentity(filmId,set.overflow?'partial':'conflict',set.overflow?'requested_outside_read_alias_set':'requested_outside_authorized_set',{survivor,redirectedFrom});
 let ratings;
 try{ratings=await FilmAggregate.readRatings(FilmAggregate.countedDatabase(FilmPersonAuthority.database(env),budget),budget,resolution,set);}catch{ratings={state:'unavailable',reason:'ratings_unavailable'};}
 const coverage=ratings.state==='open'?ratings.coverage:{status:'incomplete',reason:ratings.state==='budget'?'budget_exceeded':ratings.reason||'ratings_evidence_unavailable'};
 const complete=!set.overflow&&coverage.status==='complete';
 return {status:complete?'present':'partial',reason:complete?null:set.overflow?'alias_set_capped':coverage.reason,attribution:complete?'canonical':'canonical_partial',survivor,redirectedFrom,storageIds:[...set.storageIds],
  coverage:{status:coverage.status,reason:coverage.reason??null,candidates:coverage.candidates??null},resolution,budget,ratings};
}
// The final capture, after the complete canonical read-set (every record, queue and membership read): the identity read-set and the ratings coverage must be what they were at the first read.
async function predictionDiagnosticFence(env,identity){
 if(!identity?.resolution)return null;
 const fence=await FilmAggregateResolver.fenceFilmIdentity(env,identity.resolution,identity.budget);
 if(!fence.ok)return fence.reason||'identity_moved';
 if(identity.ratings?.state==='open'){let same=false;try{same=await identity.ratings.after();}catch{same=false;}if(!same)return 'coverage_moved';}
 return null;
}
// The storage ids that hold a record or a queue entry decide the pointer. One holder is the pointer, no holder keeps the requested spelling, several are never resolved by picking one.
function predictionDiagnosticStorage(filmId,identity,records,queue){
 const laneOf=id=>predictionDiagnosticLane(queue,id);
 const holders=identity.storageIds.filter(id=>records[id]&&records[id].status!=='unavailable'&&(records[id].fingerprint||records[id].predictions));
 const unreadable=identity.storageIds.filter(id=>records[id]?.status==='unavailable');
 // A retry record is a queue holder too: an exhausted retry is deliberately absent from the pending lanes, and it must not vanish for another spelling of the Film.
 const inQueue=identity.storageIds.filter(id=>{const lane=laneOf(id);return (lane!=='none'&&lane!=='unknown')||(queue?.retries&&typeof queue.retries[id]==='object'&&queue.retries[id]!==null);});
 return {recordId:holders.length===1?holders[0]:filmId,queueId:inQueue.length===1?inQueue[0]:filmId,candidates:identity.storageIds,holders,unreadable,inQueue,multipleRecords:holders.length>1,multipleQueue:inQueue.length>1};
}
// `direct`: the caller already runs inside a pinned operation, so the record is read by the UNROUTED legacy read (no route or token of its own is selected inside the outer pin).
async function predictionDiagnosticReadRecord(env,id,direct=false){
 try{const state=await (direct?readFilmStateLegacy(env,id):readFilmState(env,id));return {status:'recorded',fingerprint:state?.fingerprint??null,predictions:state?.predictions??null};}
 catch{return {status:'unavailable',fingerprint:null,predictions:null};}
}
// One Film's identity, storage pointers and (optionally) rebuild membership, then the final fence over all of it. A moved or unreadable fence drops every canonical claim: only the requested spelling is reported, as a raw observation.
async function predictionDiagnosticLegacyFilmRead(env,filmId,{queue,programme,profile,filmMembership,now}){
 // Under a defined `PredictionFilmState` this composition only ever runs inside the reader's pin: every record read is the pin's own legacy read.
 const direct=typeof PredictionFilmState!=='undefined';
 let identity=await predictionDiagnosticIdentity(env,filmId);
 const records={};
 for(const id of identity.storageIds)records[id]=await predictionDiagnosticReadRecord(env,id,direct);
 let storage=predictionDiagnosticStorage(filmId,identity,records,queue);
 // Known conflicts and unreadable evidence are settled before anything is compared with them.
 if(storage.multipleRecords||storage.multipleQueue)identity={...identity,status:'conflict',reason:storage.multipleRecords?'multiple_pointers':'multiple_queue_entries'};
 else if(storage.unreadable.length&&identity.status==='present')identity={...identity,status:'partial',reason:'unreadable_record',attribution:'canonical_partial'};
 let membership=filmMembership?await predictionDiagnosticMembership(env,{identity,storage,queue,programme,profile,now}):null;
 const moved=await predictionDiagnosticFence(env,identity).catch(()=>'identity_unreadable');
 if(moved){
  identity=predictionDiagnosticRawIdentity(filmId,'unavailable',moved);
  if(!records[filmId])records[filmId]=await predictionDiagnosticReadRecord(env,filmId,direct);
  storage=predictionDiagnosticStorage(filmId,identity,records,queue);
  if(membership)membership={status:'not_comparable',reason:moved,filmContext:'unknown',expectedLane:null,storedLane:null,parity:'not_comparable',notComparableReason:moved};
 }
 const unproved=identity.attribution==='canonical_partial';
 const stored=records[storage.recordId];
 const record=storage.multipleRecords||(storage.unreadable.length&&!storage.holders.length)?{status:'unavailable',fingerprint:null,predictions:null}:{...stored,...(unproved?{partial:true}:{})};
 const {resolution,budget,ratings,...identityView}=identity;
 return {identity:identityView,storage,membership,record};
}
// AIR-918 (ADR 0245 node P17b): under `film_id` ONE spelling is ONE canonical Film (the trusted identity bridge, fenced): no alias set, no holder voting, no Ratings coverage, typed absence / conflict / unknown.
// The queue-specific facts are P17d (AIR-920): `storage.queueComputation` names it, `inQueue` is empty and a requested membership is `not_comparable` with reason `queue_computation_p17d`; `addressed` carries the typed Film state.
async function predictionDiagnosticAddressedFilmRead(reader,addressed,filmId,options){
 const {identity:found,state}=await addressed(filmId);
 const target=found.filmId||filmId;
 const identity=found.status==='present'?{status:'present',reason:null,attribution:'canonical',survivor:found.filmId,redirectedFrom:found.redirectedFrom||[],storageIds:[found.filmId],coverage:null}:predictionDiagnosticRawIdentity(filmId,found.status,found.reason);
 // The typed record keeps the exact version when only the CURRENT fingerprint evidence failed (`partial` + `fingerprintProblem`); what cannot be proved is `unavailable`, never an absence.
 const record=reader.record(state);
 const storage={recordId:target,queueId:target,candidates:[target],holders:state.state==='present'||state.state==='conflict'?[target]:[],unreadable:state.state==='unknown'?[target]:[],inQueue:[],multipleRecords:false,multipleQueue:false,queueComputation:'p17d'};
 const membership=options.filmMembership?{status:'not_comparable',reason:'queue_computation_p17d',filmContext:'unknown',expectedLane:null,storedLane:null,parity:'not_comparable',notComparableReason:'queue_computation_p17d'}:null;
 return {identity,storage,membership,record,addressed:{state:state.state,reason:state.reason??null,fingerprintProblem:state.fingerprintProblem??null,queueComputation:'p17d'}};
}
// The route-pinned per-Film SNAPSHOT of the diagnostics (`loadPredictionDiagnosticSnapshot` with a Film). Unwired (global undefined): the old composition, unchanged. Defined: the WHOLE load runs inside ONE pin.
//   `legacy`  the old composition, whose record reads are the pin's own unrouted legacy reads;
//   `film_id` the addressed Film state; the legacy queue, the view index and every other legacy Prediction document are NOT read (the queue-specific facts are P17d, the bulk views P17c);
//   a refusal (route moved or unreadable, missing reader) carries no claim from either authority.
// The queue-derived facts of an addressed or refused snapshot are `unknown`/`not_comparable` in `predictionFilmDiagnostic`, never an absence.
async function predictionDiagnosticPinnedSnapshot(env,filmId,options,{legacy}){
 if(typeof PredictionFilmState==='undefined')return null;
 const reader=PredictionFilmState.readerFor(env);
 if(!reader)return predictionDiagnosticRefusedSnapshot(filmId,'reader_unavailable',options);
 try{
  return await reader.operation({
   legacy:()=>legacy(),
   filmId:(pin,addressed)=>predictionDiagnosticAddressedSnapshot(env,reader,addressed,filmId,options),
  });
 }catch(error){
  if(error?.name==='FilmStateError')return predictionDiagnosticRefusedSnapshot(filmId,error.code,options);
  throw error;
 }
}
// A snapshot that holds no claim: identity unavailable with the reason, no record, every queue and index source `unavailable`.
function predictionDiagnosticRefusedSnapshot(filmId,reason,options){
 const identity=predictionDiagnosticRawIdentity(filmId,'unavailable',reason);
 const membership=options?.filmMembership?{status:'not_comparable',reason,filmContext:'unknown',expectedLane:null,storedLane:null,parity:'not_comparable',notComparableReason:reason}:null;
 return predictionDiagnosticAddressedShape({identity,storage:{recordId:filmId,queueId:filmId,candidates:[filmId],holders:[],unreadable:[filmId],inQueue:[],multipleRecords:false,multipleQueue:false,queueComputation:'p17d'},membership,
  record:{status:'unavailable',fingerprint:null,predictions:null},addressed:{state:'unknown',reason,fingerprintProblem:null,queueComputation:'p17d'}},filmId,{profile:null,programme:null,catalog:null,publishedGeneration:null},{});
}
// The snapshot shape every consumer of `predictionFilmDiagnostic` reads, for an addressed or refused read: the sources it did not read are `unavailable` (never `not_recorded`).
function predictionDiagnosticAddressedShape(filmRead,filmId,docs,freshnessParts){
 const status=doc=>doc==null?'unavailable':doc.status;
 return {
  identity:filmRead.identity,storage:filmRead.storage,membership:filmRead.membership,addressed:filmRead.addressed,
  freshness:freshnessParts.freshness||null,filmsById:new Map(freshnessParts.catalogFilms||[]),admissionFilmsById:null,registryDigest:freshnessParts.freshness?.registryDigest??null,target:freshnessParts.freshness?.target??null,
  queue:null,queueStatus:'unavailable',computedFilm:filmRead.computedFilm??null,profile:docs.profile?.value??null,profileStatus:status(docs.profile),index:null,indexStatus:'unavailable',
  programme:docs.programme?.value??null,programmeStatus:status(docs.programme),catalog:docs.catalog?.value??null,catalogStatus:status(docs.catalog),
  publishedGeneration:docs.publishedGeneration?.value??null,publishedGenerationStatus:status(docs.publishedGeneration),films:{[filmId]:filmRead.record},completedOnly:false,
 };
}
// The addressed branch: the typed Film state under the pin, plus the Film-independent documents the currency verdict needs (profile, programme, catalog, published generation). Never the queue, the view index or the sync document.
async function predictionDiagnosticAddressedSnapshot(env,reader,addressed,filmId,options){
 let pinned=env;
 try{pinned=await pinEpg(env);}catch{pinned=env;}
 const read=async key=>{
  try{const value=await loadJSON(pinned,key);return {status:value==null?'not_recorded':'recorded',value};}
  catch{return {status:'unavailable',value:null};}
 };
 const [profile,programme,catalog,publishedGeneration]=await Promise.all([read(profileKey),read('programme.json'),read('epg/discovered-films.json'),read(EPG_GENERATION_KEY)]);
 const filmRead=await predictionDiagnosticAddressedFilmRead(reader,addressed,filmId,options||{});
 // Queue facts of this Film are computed inside the same pin (AIR-920). No second route read, and no queue document. An unwired global leaves the P17b marker.
 if(typeof PredictionComputedDiagnostics!=='undefined'){
  const diagnostics=PredictionComputedDiagnostics.readerFor(env);
  if(!diagnostics)filmRead.computedFilm={unavailable:'reader_unavailable'};
  else if(filmRead.identity?.status==='present'&&typeof filmRead.identity.survivor==='string')filmRead.computedFilm=await diagnostics.filmFacts(filmRead.identity.survivor);
  else filmRead.computedFilm={unavailable:filmRead.identity?.reason||'identity_unavailable',found:false};
 }
 // The legacy recovery overlay is a second authority of currency (recovery tokens and keys of the old pointer/fingerprint tables): it is NOT read under `film_id`.
 const freshness=await predictionFreshness(env,profile.value,{recovery:'excluded'}),catalogFilms=allEnrichmentFilms(programme.value?.films?programme.value:{films:[]},catalog.value);
 return predictionDiagnosticAddressedShape(filmRead,filmId,{profile,programme,catalog,publishedGeneration},{freshness,catalogFilms:catalogFilms.map(film=>[String(film.id),film])});
}
// AIR-657. The queue membership of one Film by the queue rebuild's own contract: `buildPredictionQueue` run in memory (the recovery overlay, the Watchlist membership outside the programme, the lid-only deferral and the
// stored retry records included), never a second copy of the rules. Read only: nothing is persisted, no model is called. It is compared with the stored queue only for a complete canonical identity; the queue revision, the live published
// generation, the assigned shows and the recovery revision are fenced around the evaluation as `predictionHotParity` does. Anything unreadable, moved, partial or not comparable is `unavailable` / `not_comparable`, never a match.
async function predictionDiagnosticMembership(env,{identity,storage,queue,programme,profile,now}){
 const at=Number.isFinite(now)?now:Date.now(),blank=(status,reason,extra={})=>({status,reason,filmContext:'unknown',expectedLane:null,storedLane:null,parity:status==='not_comparable'?'not_comparable':'unknown',...(status==='not_comparable'?{notComparableReason:reason}:{}),...extra});
 if(!profile)return blank('unavailable','profile_not_recorded');
 if(!programme||!Array.isArray(programme.films)||!programme.runId)return blank('unavailable','programme_not_recorded');
 if(!queue||!queueShapeValid(queue))return blank('unavailable',queue?'queue_shape_invalid':'queue_not_recorded');
 if(storage.multipleQueue)return blank('not_comparable','multiple_queue_entries');
 // The lanes are compared as ids: a duplicate or an id in both lanes would be hidden, so such a queue is malformed, never compared.
 {const hot=new Set(queue.hotPending),cold=new Set(queue.coldPending);if(hot.size!==queue.hotPending.length||cold.size!==queue.coldPending.length||queue.hotPending.some(id=>cold.has(id)))return blank('unavailable','queue_shape_invalid');}
 const snapshot=async pinned=>{
  const [head,live,shows,overlay]=await Promise.all([readQueueHead(env),typeof PublishedEpg!=='undefined'?PublishedEpg.currentGeneration(env):null,currentShowsSignature(pinned,programme),predictionRecoveryOverlay(env)]);
  return {head,revision:head.head?.queueGeneration??null,generation:live?`${live.programmeRunId}|${live.fence??''}|${live.generation??''}`:null,shows,recovery:overlay.revision??null};
 };
 let pinned,expected,why,before,after,pinKey;const capture={};
 try{
  pinned=await queuePin(env,programme);
  const pin=pinned?.epgPin;
  if(pin?.authority!=='d1'||pin.programmeRunId!==programme.runId)return blank('not_comparable','epg_authority_not_d1');
  pinKey=`${pin.programmeRunId}|${pin.fence??''}|${pin.generation??''}`;
  before=await snapshot(pinned);
  if(before.generation!==pinKey)return blank('not_comparable',before.generation?'generation_changed_during_read':'generation_unreadable');
  // The queue compared is the live head, and it is the very document the diagnostic's storage pointers were read from.
  if(JSON.stringify(before.head.current)!==JSON.stringify(queue))return blank('not_comparable','queue_changed_during_read');
  if(before.shows.applicable===false)return blank('not_comparable','shows_signature_not_applicable');
  if(before.shows.unreadable)return blank('unavailable','shows_signature_unreadable');
  why=queueAdvanceGate(queue,programme,profile,(await fingerprintRegistryDigests()).registry,before.recovery);
  expected=await buildPredictionQueue(pinned,programme,'diagnostic',queue,capture,{now:at});
  after=await snapshot(pinned);
 }catch{return blank('unavailable','source_unreadable');}
 if(!expected||!Array.isArray(capture.films))return blank('unavailable','snapshot_incomplete');
 if(capture.catalog==null)return blank('unavailable','catalog_not_recorded');
 const moved=after.generation!==pinKey?'generation_changed_during_read':after.revision!==before.revision||JSON.stringify(after.head.current)!==JSON.stringify(queue)?'queue_changed_during_read':after.shows.unreadable||after.shows.signature!==before.shows.signature?'shows_changed_during_read':after.recovery!==before.recovery?'recovery_changed_during_read':null;
 if(moved)return blank('not_comparable',moved);
 const known=new Set(capture.films.map(film=>String(film.id))),deferred=new Set(capture.lidDeferred||[]),ids=storage.candidates;
 const carried=ids.filter(id=>known.has(id)),lidDeferred=ids.filter(id=>deferred.has(id));
 const laneOf=id=>expected.hotPending.includes(id)?'hot':expected.coldPending.includes(id)?'cold':'none';
 const lanes=[...new Set(carried.map(laneOf))];
 const filmContext=carried.length?'present':lidDeferred.length?'lid_only_deferred':'film_context_missing';
 const expectedLane=carried.length?(lanes.length===1?lanes[0]:'conflict'):lidDeferred.length?'none':null;
 const storedLane=storage.inQueue.length?predictionDiagnosticLane(queue,storage.queueId):'none';
 const subject=carried.length===1?carried[0]:null,work=subject?capture.work?.[subject]:null;
 const reason=filmContext==='lid_only_deferred'?'lid_only_deferred':filmContext==='film_context_missing'?'film_context_missing':expectedLane==='conflict'?'multiple_carried_ids':expectedLane==='none'?(retryBudgetExhausted(expected.retries?.[subject])?'prediction_retry_exhausted':'prediction_current'):(work?.reason||work?.class||'outstanding');
 const canonical=identity.status==='present'&&identity.attribution==='canonical';
 const rebuildBasis=expected.priorityBasis!=='completed'||expected.programmeRunId!==programme.runId?'rebuild_basis_not_completed':expected.profileVersion!==profile.version||expected.profileHash!==profile.profileHash?'rebuild_profile_differs':(expected.recoveryRevision??null)!==(before.recovery??null)?'rebuild_recovery_differs':null;
 const blocker=!canonical?'identity_'+(identity.status==='present'?'not_canonical':identity.status):rebuildBasis?rebuildBasis:why?String(why).replace(/[^a-z_]/g,''):queue.programmeRunId!==programme.runId?'queue_programme_differs':queue.priorityBasis!=='completed'?'queue_basis_not_completed':filmContext==='film_context_missing'?'film_context_missing':expectedLane==='conflict'?'multiple_carried_ids':null;
 return {status:'evaluated',reason,filmContext,expectedLane,storedLane,expectedStorageIds:carried,
  work:work?{class:work.class??null,requiredWork:work.requiredWork??null,reason:work.reason??null}:null,
  recoveryRevision:expected.recoveryRevision??null,parity:blocker?'not_comparable':storedLane===expectedLane?'match':'differs',...(blocker?{notComparableReason:blocker}:{})};
}
async function loadPredictionDiagnosticSnapshot(env,filmId,options=null){
 if(filmId&&typeof PredictionFilmState!=='undefined')return predictionDiagnosticPinnedSnapshot(env,filmId,options,{legacy:()=>predictionDiagnosticLegacySnapshot(env,filmId,options)});
 if(!filmId&&typeof PredictionComputedDiagnostics!=='undefined')return predictionDiagnosticComputedOverview(env,options);
 return predictionDiagnosticLegacySnapshot(env,filmId,options);
}
function predictionDiagnosticRefusedOverview(reason){
 return {identity:null,storage:null,membership:null,addressed:null,freshness:null,filmsById:new Map(),admissionFilmsById:null,registryDigest:null,target:null,queue:null,queueStatus:'unavailable',computed:null,overviewCause:reason,profile:null,profileStatus:'unavailable',index:null,indexStatus:'unavailable',programme:null,programmeStatus:'unavailable',catalog:null,catalogStatus:'unavailable',publishedGeneration:null,publishedGenerationStatus:'unavailable',films:{},completedOnly:false};
}
async function predictionDiagnosticComputedOverview(env,options){
 const reader=PredictionComputedDiagnostics.readerFor(env);
 if(!reader)return predictionDiagnosticRefusedOverview('reader_unavailable');
 try{
  return await reader.operation({
   legacy:()=>predictionDiagnosticLegacySnapshot(env,null,options),
   filmId:async()=>{
    const snap=await predictionDiagnosticLegacySnapshot(env,null,{...(options||{}),omitQueue:true});
    return {...snap,queue:null,queueStatus:'computed',computed:await reader.counts()};
   },
  });
 }catch(error){
  if(error?.name==='ComputedDiagnosticsError')return predictionDiagnosticRefusedOverview(error.code);
  throw error;
 }
}
async function predictionDiagnosticLegacySnapshot(env,filmId,options=null){
 let pinned=env;
 try{pinned=await pinEpg(env);}catch{pinned=env;}
 const read=async key=>{
  try{const value=await loadJSON(pinned,key);return {status:value==null?'not_recorded':'recorded',value};}
  catch{return {status:'unavailable',value:null};}
 };
 const omitQueue=options?.omitQueue===true;
 const [queue,profile,index,programme,catalog,publishedGeneration]=await Promise.all([
  omitQueue?Promise.resolve({status:'unavailable',value:null}):read(predictionQueueKey),read(profileKey),read(ENRICHMENT_KEY+'view-index.json'),read('programme.json'),read('epg/discovered-films.json'),read(EPG_GENERATION_KEY),
 ]);
 const films={};
 let filmRead=null;
 if(filmId){filmRead=await predictionDiagnosticLegacyFilmRead(env,filmId,{queue:queue.value,programme:programme.value,profile:profile.value,filmMembership:!!(options?.filmMembership),now:options?.now});films[filmId]=filmRead.record;}
 // The same freshness rule (mode and profile snapshot) as the queue and the readers; strict unless switched.
 const freshness=await predictionFreshness(env,profile.value),catalogFilms=allEnrichmentFilms(programme.value?.films?programme.value:{films:[]},catalog.value);
 // AIR-478 (ADR 0186, ADR 0201): the recovery preview admits against the membership the queue rebuild uses (the live D1 watchlist snapshot over the completed programme,
 // ADR 0186), not the published programme: a film that left the watchlist stays in the published programme under its Letterboxd id and would hide its current
 // catalogue key through the tmdb dedupe. Read only; an unreadable membership is thrown, never read as an empty one.
 let admissionFilmsById=null;
 if(options?.queueMembership){
  const sync=await read('sync.json');
  const source=programme.value&&Array.isArray(programme.value.films)?programme.value:{runId:programme.value?.runId||null,films:[]};
  if(sync.status==='unavailable')throw Object.assign(new Error('prediction_admission_unavailable'),{code:'prediction_admission_unavailable'});
  const authoritative=showsAuthoritative(sync.value,source);
  const current=authoritative&&typeof watchlistQueueMembership==='function'?await watchlistQueueMembership(pinned,source):null;
  admissionFilmsById=new Map(allEnrichmentFilms(authoritative?(current||source):source,catalog.value).map(film=>[String(film.id),film]));
 }
 return {
  identity:filmRead?filmRead.identity:null,storage:filmRead?filmRead.storage:null,membership:filmRead?filmRead.membership:null,addressed:filmRead?filmRead.addressed??null:null,
  freshness,filmsById:new Map(catalogFilms.map(film=>[String(film.id),film])),admissionFilmsById,registryDigest:freshness.registryDigest??null,target:freshness.target??null,
  queue:queue.value,queueStatus:queue.status,profile:profile.value,profileStatus:profile.status,index:index.value,indexStatus:index.status,
  programme:programme.value,programmeStatus:programme.status,catalog:catalog.value,catalogStatus:catalog.status,
  publishedGeneration:publishedGeneration.value,publishedGenerationStatus:publishedGeneration.status,films,
  completedOnly:pinned?.epgPin?.authority==='d1',
 };
}
// AIR-579. The stored queue and nothing else, for the one diagnostic that reads nothing else: `predictionPendingPage` takes only `queue` and `queueStatus` of a snapshot (every
// helper it calls is a function of the queue and the clock). The full snapshot above also reads the profile, the view index, the programme, the whole Discovery catalog
// (`readCatalog`, a 12 k-row read of every admission payload) and the published generation, none of which a pending page consumes. The queue is read the same way as in the full
// snapshot (the same pin, the same key, the same `recorded` / `not_recorded` / `unavailable` status), so the page is identical for the same stored queue.
async function loadPredictionQueueSnapshot(env){
 if(typeof PredictionComputedDiagnostics!=='undefined'){
  const reader=PredictionComputedDiagnostics.readerFor(env);
  if(!reader)return {queue:null,queueStatus:'unavailable',cause:'reader_unavailable'};
  // The page itself opens the pin. A route read here would close before the planner and retry reads.
  return {queue:null,queueStatus:'computed',reader,env};
 }
 return loadPredictionQueueSnapshotLegacy(env);
}
async function loadPredictionQueueSnapshotLegacy(env){
 let pinned=env;
 try{pinned=await pinEpg(env);}catch{pinned=env;}
 try{const value=await loadJSON(pinned,predictionQueueKey);return {queue:value,queueStatus:value==null?'not_recorded':'recorded'};}
 catch{return {queue:null,queueStatus:'unavailable'};}
}
function predictionDiagnosticOutstanding(queue){
 if(!Array.isArray(queue?.hotPending)||!Array.isArray(queue?.coldPending))return null;
 const seen=new Set(),ids=[];
 for(const id of [...queue.hotPending,...queue.coldPending]){if(seen.has(id))continue;seen.add(id);ids.push(id);}
 return ids;
}
function predictionDiagnosticRetryExhausted(record){
 return Number.isInteger(record?.attempts)&&record.attempts>=10;
}
function predictionDiagnosticLaneIds(queue){
 const hot=(queue.hotPending||[]).filter(id=>!predictionDiagnosticRetryExhausted(queue.retries?.[id]));
 if(hot.length)return hot;
 return (queue.coldPending||queue.pending||[]).filter(id=>!predictionDiagnosticRetryExhausted(queue.retries?.[id]));
}
function predictionDiagnosticReadyIds(queue,now){
 if(!queue)return [];
 return predictionDiagnosticLaneIds(queue).filter(id=>!(queue.retries?.[id]?.retryAt>now));
}
function predictionDiagnosticExhaustedIds(queue){
 return Object.entries(queue?.retries||{}).filter(([,record])=>predictionDiagnosticRetryExhausted(record)).map(([id])=>id);
}
function predictionDiagnosticRetryAt(value){
 const ms=typeof value==='number'?value:typeof value==='string'?Date.parse(value):NaN;
 return Number.isFinite(ms)?new Date(ms).toISOString():null;
}
function predictionDiagnosticClassification(kind){
 if(kind==null||kind==='')return 'not_recorded';
 if(typeof kind!=='string')return 'unknown';
 if(kind==='parse_error'||kind==='validation_error'||kind==='storage_error')return kind;
 const safe=safePredictionReason(kind);
 return safe||'not_recorded';
}
// AIR-152: the stored validation summary is re-checked against the closed vocabulary before it is
// returned; a path or code outside it is dropped, so a tampered retry record cannot leak text.
const PREDICTION_VALIDATION_STAGES=['caller_reported','fingerprint_schema','fingerprint_missing','prediction_schema'];
function predictionDiagnosticValidation(validation){
 if(!validation||typeof validation!=='object')return null;
 const issues=Array.isArray(validation.issues)?validation.issues.filter(issue=>issue&&typeof issue==='object'&&typeof issue.path==='string'&&/^(fingerprint|prediction)(\.[A-Za-z0-9_]{1,40}){0,3}$/.test(issue.path)&&ISSUE_CODES.includes(issue.code)).slice(0,MAX_ISSUES).map(issue=>({path:issue.path,code:issue.code})):[];
 const out={stage:PREDICTION_VALIDATION_STAGES.includes(validation.stage)?validation.stage:'unknown',reportedBy:validation.reportedBy==='caller'||validation.reportedBy==='worker'?validation.reportedBy:null,issues};
 const claim=predictionDiagnosticClaim(validation.claimed);
 if(claim&&out.stage==='caller_reported'&&out.reportedBy==='caller')out.claimed=claim;
 return out;
}
// AIR-472: a caller-supplied failure reason and echoed preflight issues, re-checked against the closed vocabulary. It is a client claim, never Worker telemetry, and says nothing about whether a preflight ran.
const CALLER_CLAIM_REASONS=['preflight_validation_failed','insufficient_evidence','json_unparseable','request_too_large'];
function predictionDiagnosticClaim(claimed){
 if(!claimed||typeof claimed!=='object')return null;
 const reason=CALLER_CLAIM_REASONS.includes(claimed.reason)?claimed.reason:null;
 const issues=Array.isArray(claimed.preflightIssues)?claimed.preflightIssues.filter(issue=>issue&&typeof issue==='object'&&callerFailurePathAllowed(issue.path)&&ISSUE_CODES.includes(issue.code)).slice(0,MAX_ISSUES).map(issue=>({path:issue.path,code:issue.code})):null;
 if(!reason&&!issues)return null;
 return {provenance:'caller_claim',reason,preflightIssues:issues};
}
function predictionDiagnosticRetry(queue,filmId){
 const retry=queue?.retries?.[filmId];
 if(!retry||typeof retry!=='object')return {classification:'not_recorded',scope:null,attempts:null,failedAt:null,retryAt:null,lastRunId:null,validation:null};
 const failedAt=predictionDiagnosticRetryAt(retry.failedAt);
 return {
  classification:predictionDiagnosticClassification(retry.kind),
  scope:retry.scope==='item'||retry.scope==='run'?retry.scope:'unknown',
  attempts:Number.isInteger(retry.attempts)&&retry.attempts>=0?retry.attempts:null,
  failedAt,retryAt:predictionDiagnosticRetryAt(retry.retryAt),
  lastRunId:typeof retry.lastRunId==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(retry.lastRunId)?retry.lastRunId:null,
  validation:predictionDiagnosticValidation(retry.validation),
 };
}
function predictionDiagnosticLane(queue,filmId){
 if(!queue)return 'unknown';
 if(!Array.isArray(queue.hotPending)||!Array.isArray(queue.coldPending))return 'unknown';
 if(queue.hotPending.includes(filmId))return 'hot';
 if(queue.coldPending.includes(filmId))return 'cold';
 if(Array.isArray(queue.pending)&&queue.pending.includes(filmId))return 'pending';
 return 'none';
}
function predictionDiagnosticEligibility(queue,filmId,now){
 if(predictionDiagnosticRetryExhausted(queue?.retries?.[filmId]))return {eligibleNow:false,cause:'prediction_retry_exhausted'};
 const lane=predictionDiagnosticLane(queue,filmId);
 if(lane==='unknown')return {eligibleNow:null,cause:'unknown'};
 if(lane==='none')return {eligibleNow:false,cause:'not_in_queue'};
 const deferred=!!(queue.retries?.[filmId]&&queue.retries[filmId].retryAt>now);
 if(deferred)return {eligibleNow:false,cause:'retry_backoff'};
 if(predictionDiagnosticReadyIds(queue,now).includes(filmId))return {eligibleNow:true,cause:'ready'};
 if(lane==='cold'&&queue.priorityCount)return {eligibleNow:false,cause:'waiting_behind_hot'};
 return {eligibleNow:false,cause:'not_ready'};
}
// A bounded reading of optional fingerprint evidence. Sources named here were declared by the writer. A declaration
// is not an independent check. A fingerprint without the key stays legacy, and a missing fingerprint stays unknown.
// Neither case invents claims.
function predictionDiagnosticEvidence(fingerprint){
 const note='declared_source_not_verified';
 if(!fingerprint||typeof fingerprint!=='object'||Array.isArray(fingerprint))return {status:'unknown',note};
 if(!Object.hasOwn(fingerprint,'evidence'))return {status:'legacy',note};
 const evidence=fingerprint.evidence;
 if(!evidence||typeof evidence!=='object'||Array.isArray(evidence))return {status:'unknown',note};
 const claims=[],token=/^[a-z0-9_]{1,40}$/;
 const take=(group,dimension,value,raw)=>{
  if(!token.test(dimension)||!Array.isArray(raw)||claims.length>=32)return;
  const items=[];
  for(const item of raw){
   if(items.length>=EVIDENCE_MAX_ITEMS||!item||typeof item!=='object'||Array.isArray(item))continue;
   if(!EVIDENCE_BASIS.includes(item.basis)||!CONFIDENCE.includes(item.confidence)||!Array.isArray(item.refs))continue;
   const refs=[];
   for(const ref of item.refs){if(refs.length>=EVIDENCE_MAX_REFS||typeof ref!=='string')continue;if(ref==='model_knowledge'||METADATA_REFS.includes(ref)||evidenceUrlOk(ref))refs.push(ref);}
   if(refs.length)items.push({basis:item.basis,refs,confidence:item.confidence});
  }
  if(items.length)claims.push({group,dimension,value:typeof value==='string'&&token.test(value)?value:null,items});
 };
 const mechanics=[];
 if(Array.isArray(fingerprint.plotMechanics))for(const key of fingerprint.plotMechanics)if(typeof key==='string'&&!mechanics.includes(key))mechanics.push(key);
 const plot=evidence.plotMechanics;
 if(plot&&typeof plot==='object'&&!Array.isArray(plot))for(const key of mechanics)if(plot[key])take('mechanic',key,key,plot[key]);
 const block=evidence.execution,execution=fingerprint.execution&&typeof fingerprint.execution==='object'&&!Array.isArray(fingerprint.execution)?fingerprint.execution:{};
 if(block&&typeof block==='object'&&!Array.isArray(block))for(const key of [...GENERAL_EXECUTION,...GENRE_EXECUTION])if(block[key])take('execution',key,execution[key],block[key]);
 return {status:'recorded',note,claims};
}
// `current` is the exact schema match of today; `usable` is the verdict in force (exact, or exact or compatible under the
// transition rule) with its reason and migration class; the provenance fields come from the stored pointer.
function predictionDiagnosticFingerprint(record,freshness=null,film=null){
 const mode=freshness?.fingerprintMode??'strict';
 const unknownEvidence={status:'unknown',note:'declared_source_not_verified'};
 if(!record||record.status==='unavailable')return {presence:'unknown',schemaVersion:null,promptVersion:null,current:null,usable:null,invalidated:null,reason:null,migration:null,mode,evidence:unknownEvidence};
 if(!record.fingerprint&&record.partial)return {presence:'unknown',schemaVersion:null,promptVersion:null,current:null,usable:null,invalidated:null,reason:null,migration:null,mode,evidence:unknownEvidence};
 if(!record.fingerprint)return {presence:'not_recorded',schemaVersion:null,promptVersion:null,current:false,usable:false,invalidated:false,reason:'fingerprint_missing',migration:'full',mode,evidence:unknownEvidence};
 const fingerprint=record.fingerprint,verdict=freshness?.fingerprintVerdict?freshness.fingerprintVerdict(fingerprint,film?.genres):null;
 return {presence:'recorded',schemaVersion:fingerprint.fingerprintSchemaVersion??null,promptVersion:fingerprint.fingerprintPromptVersion??1,produced:fingerprint.produced??'generated',previous:fingerprint.previous??null,current:fingerprintCurrent(fingerprint),usable:verdict?fingerprintCompatibilityFresh(verdict):fingerprintCurrent(fingerprint),invalidated:!!fingerprint.invalidatedAt,reason:verdict?.reason??null,migration:verdict?.migration??null,mode,evidence:predictionDiagnosticEvidence(fingerprint)};
}
function predictionDiagnosticPrediction(record,profile,freshness=strictFreshness(profile),film=null){
 if(!record||record.status==='unavailable')return {presence:'unknown',current:null,stale:'unknown',profileMatch:null,cause:'unknown'};
 const prediction=record.predictions?.current;
 if(record.partial&&(!record.predictions||!prediction))return {presence:'unknown',current:null,stale:'unknown',profileMatch:null,cause:'unknown'};
 if(!record.predictions||!prediction)return {presence:record.predictions?'recorded_without_current':'not_recorded',current:false,stale:'unknown',profileMatch:null,cause:'not_recorded'};
 if(!profile)return {presence:'recorded',current:false,stale:'unknown',profileMatch:null,cause:'profile_not_recorded'};
 if(record.partial&&!record.fingerprint)return {presence:'recorded',current:null,stale:'unknown',profileMatch:prediction.tasteProfileVersion===profile.version&&prediction.tasteProfileHash===profile.profileHash,cause:'fingerprint_unproved'};
 const filmId=film?.id==null?undefined:String(film.id),current=!!freshness.state(prediction,record.fingerprint,film?.genres,filmId),genres=film?.genres;
 const profileMatch=prediction.tasteProfileVersion===profile.version&&prediction.tasteProfileHash===profile.profileHash;
 const usable=typeof freshness.fingerprintUsable==='function'?!!freshness.fingerprintUsable(record.fingerprint,genres,filmId):fingerprintCurrent(record.fingerprint);
 const verdict=typeof freshness.work==='function'?freshness.work(prediction,record.fingerprint,genres):null;
 // A prediction kept under another profile version or fingerprint version by a selective rule is 'compatible'; its record
 // keeps its own provenance. `reason` and `requiredWork` are the shared verdict's, the same the queue records.
 // Recovery intents can only deny: a pure "not current" is final, a pure "current" is only compatible while the recovery authority is not consulted (unknown, never asserted current).
 if(current&&freshness.recoveryExcluded)return {presence:'recorded',current:null,stale:'unknown',compatible:true,profileMatch,cause:'recovery_unread',currency:'compatibility_only',reason:verdict?.reason??null,requiredWork:verdict?.requiredWork??null,mode:freshness.mode,fingerprintMode:freshness.fingerprintMode??'strict'};
 const cause=current?(profileMatch&&(!verdict||verdict.outcome==='current')?'current':'compatible'):!usable?'fingerprint_not_current':!profileMatch?'profile_changed':'stale';
 return {presence:'recorded',current,stale:!current,profileMatch,cause,reason:verdict?.reason??null,requiredWork:verdict?.requiredWork??null,mode:freshness.mode,fingerprintMode:freshness.fingerprintMode??'strict'};
}
function predictionDiagnosticIndex(snapshot,filmId,record,context=undefined){
 if(snapshot.indexStatus==='unavailable'||snapshot.profileStatus==='unavailable'||!record||record.status==='unavailable'||(record.partial&&(!record.fingerprint||!record.predictions)))return 'unknown';
 if(snapshot.indexStatus!=='recorded'||!snapshot.profile)return 'unknown';
 const item=snapshot.index?.[filmId];
 if(!item)return record.partial?'unknown':'not_recorded';
 const freshness=snapshot.freshness||strictFreshness(snapshot.profile),film=context??snapshot.filmsById?.get(filmId)??null;
 const indexCurrent=!!freshness.indexed(item,film);
 const fileCurrent=!!freshness.state(record.predictions?.current,record.fingerprint,film?.genres,film?.id==null?undefined:String(film.id));
 return indexCurrent===fileCurrent?'agreed':'inconsistent';
}
function predictionDiagnosticSources(snapshot){
 const queue=snapshot.queue,programme=snapshot.programme,profile=snapshot.profile,published=snapshot.publishedGeneration;
 return {
  queue:{status:snapshot.queueStatus,refreshedAt:queue?.refreshedAt||null,programmeRunId:queue?.programmeRunId||null},
  programme:{status:snapshot.programmeStatus,programmeRunId:programme?.runId||null},
  publishedGeneration:{status:snapshot.publishedGenerationStatus,programmeRunId:published?.programmeRunId||null,phase:published?.phase||null},
  profile:{status:snapshot.profileStatus,version:profile?.version??null,updatedAt:profile?.updatedAt||null},
  viewIndex:{status:snapshot.indexStatus},
  catalog:{status:snapshot.catalogStatus},
 };
}
function predictionDiagnosticReasons(snapshot,outstanding){
 const reasons=[];
 const missing={queue:snapshot.queueStatus,programme:snapshot.programmeStatus,profile:snapshot.profileStatus,view_index:snapshot.indexStatus,catalog:snapshot.catalogStatus,published_generation:snapshot.publishedGenerationStatus};
 for(const [name,status] of Object.entries(missing)){if(status!=='recorded')reasons.push(name+'_'+status);}
 const queue=snapshot.queue,programme=snapshot.programme,profile=snapshot.profile,published=snapshot.publishedGeneration;
 if(queue&&!Array.isArray(queue.hotPending)||queue&&!Array.isArray(queue.coldPending))reasons.push('queue_shape_unknown');
 if(queue?.programmeRunId&&programme?.runId&&queue.programmeRunId!==programme.runId)reasons.push('queue_programme_differs');
 if(published?.programmeRunId&&programme?.runId&&published.programmeRunId!==programme.runId)reasons.push('published_generation_differs');
 if(published?.phase&&published.phase!=='published')reasons.push('generation_not_published');
 if(queue?.profileVersion!=null&&profile?.version!=null&&queue.profileVersion!==profile.version)reasons.push('profile_version_differs');
 if(queue?.profileHash&&profile?.profileHash&&queue.profileHash!==profile.profileHash)reasons.push('profile_hash_differs');
 // A queue built under other fingerprint schema, prompt versions or transition registry than the Worker's (a deploy since
 // its refresh) is a disagreement like a profile change.
 const target=snapshot.target;
 if(target&&queue?.fingerprintSchemaVersion!=null&&queue.fingerprintSchemaVersion!==target.fingerprintSchemaVersion)reasons.push('fingerprint_schema_differs');
 if(target&&queue?.fingerprintPromptVersion!=null&&queue.fingerprintPromptVersion!==target.fingerprintPromptVersion)reasons.push('fingerprint_prompt_differs');
 if(target&&queue?.predictionPromptVersion!=null&&queue.predictionPromptVersion!==target.predictionPromptVersion)reasons.push('prediction_prompt_differs');
 if(snapshot.registryDigest&&queue?.fingerprintCompatibility?.registryDigest&&queue.fingerprintCompatibility.registryDigest!==snapshot.registryDigest)reasons.push('fingerprint_registry_differs');
 if(Array.isArray(outstanding)&&snapshot.indexStatus==='recorded'&&snapshot.profileStatus==='recorded'&&profile&&outstanding.some(id=>(snapshot.freshness||strictFreshness(profile)).indexed(snapshot.index?.[id],snapshot.filmsById?.get(id)||null)))reasons.push('index_ahead_of_queue');
 return reasons;
}
function predictionDiagnosticCoverage(snapshot,now){
 if(snapshot.programmeStatus!=='recorded'||snapshot.profileStatus!=='recorded'||snapshot.indexStatus==='unavailable'||!snapshot.profile)return {status:'unknown',current:null,total:null,percent:null,windowCurrent:null,windowTotal:null,windowPercent:null};
 const summary=canonicalCoverageSummary(snapshot.programme,snapshot.catalogStatus==='recorded'?snapshot.catalog:null,snapshot.index||{},snapshot.profile,now,snapshot.freshness||strictFreshness(snapshot.profile),snapshot.completedOnly===true);
 const complete=snapshot.catalogStatus==='recorded'&&snapshot.indexStatus==='recorded';
 return {
  status:complete?'recorded':'partial',current:summary.currentPredictionsTotal,total:summary.confirmedFilmsTotal,
  percent:summary.confirmedFilmsTotal?coveragePercent(summary.currentPredictionsTotal,summary.confirmedFilmsTotal):null,
  windowCurrent:summary.windowCurrentPredictions,windowTotal:summary.windowFilmsTotal,
  windowPercent:summary.windowFilmsTotal?coveragePercent(summary.windowCurrentPredictions,summary.windowFilmsTotal):null,
 };
}
// The fingerprint rule in force and what the stored queue recorded for it (classes and migration counts; the per-film map stays in the queue object).
function predictionDiagnosticFingerprintSummary(snapshot){
 const freshness=snapshot.freshness||strictFreshness(snapshot.profile),block=snapshot.queue?.fingerprintCompatibility||null;
 return {mode:freshness.fingerprintMode??'strict',target:snapshot.target??null,registryDigest:snapshot.registryDigest??null,
  queue:block?{mode:block.mode??null,registryDigest:block.registryDigest??null,target:block.target??null,unindexed:block.unindexed??null,classes:block.classes??null,migration:block.migration??null,wouldKeep:block.wouldKeep??null,wouldRequeue:block.wouldRequeue??null,strictDisagreements:block.strictDisagreements??null}:null};
}
function predictionDiagnosticSnapshotId(queue){
 return {refreshedAt:queue?.refreshedAt||null,programmeRunId:queue?.programmeRunId||null};
}
function predictionQueueOverviewComputed(snapshot,now){
 const counts=snapshot.computed;
 if(!counts)return {...predictionQueueOverview({...snapshot,queue:null,queueStatus:'unavailable'},now),cause:snapshot.overviewCause||'queue_unavailable',state:'unavailable'};
 const unclassified=counts.unclassified||0,eligible=counts.eligibleNow,deferred=counts.deferredByRetry||0,exhausted=counts.retryExhausted||0,recovery=counts.recoveryWaiting||0;
 let state,cause;
 if(unclassified>0){state='unknown';cause='frontier_unknown';}
 else if(eligible>0){state='eligible';cause='ready';}
 else if(deferred>0){state='temporarily_ineligible';cause='retry_backoff';}
 else if(exhausted>0){state='temporarily_ineligible';cause='prediction_retry_exhausted';}
 else if(recovery>0){state='temporarily_ineligible';cause='recovery_waiting';}
 else {state='drained';cause='drained';}
 const reasons=unclassified>0?['frontier_unknown']:[];
 return {
  atomic:false,state,cause,
  snapshot:{refreshedAt:null,programmeRunId:counts.programmeRunId??null,profileVersion:counts.profileVersion??snapshot.profile?.version??null,consistent:reasons.length===0,partial:reasons.length>0,reasons,sources:predictionDiagnosticSources(snapshot),fingerprint:predictionDiagnosticFingerprintSummary(snapshot)},
  pending:{total:eligible===null?null:eligible+deferred,hot:counts.hotRemaining,cold:counts.coldRemaining,eligibleNow:eligible,deferredByRetry:deferred,retryExhausted:exhausted,nextRetryAt:counts.nextRetryAt??null,recoveryWaiting:recovery},
  frontier:counts.frontier,coverage:predictionDiagnosticCoverage(snapshot,now),
 };
}
function predictionQueueOverview(snapshot,now){
 if(snapshot.queueStatus==='computed')return predictionQueueOverviewComputed(snapshot,now);
 const outstanding=predictionDiagnosticOutstanding(snapshot.queue);
 const reasons=predictionDiagnosticReasons(snapshot,outstanding);
 const ready=snapshot.queue?predictionDiagnosticReadyIds(snapshot.queue,now):[];
 const exhausted=snapshot.queue?predictionDiagnosticExhaustedIds(snapshot.queue):[];
 const active=Array.isArray(outstanding)?outstanding.filter(id=>!predictionDiagnosticRetryExhausted(snapshot.queue.retries?.[id])):[];
 const deferred=active.filter(id=>snapshot.queue.retries?.[id]?.retryAt>now);
 const nextMs=deferred.map(id=>snapshot.queue.retries[id].retryAt).filter(value=>typeof value==='number').sort((a,b)=>a-b)[0];
 let state='unavailable',cause='queue_not_recorded';
 if(snapshot.queueStatus==='unavailable')cause='queue_unavailable';
 else if(snapshot.queueStatus==='recorded'&&!Array.isArray(outstanding))cause='queue_shape_unknown';
 else if(snapshot.queueStatus==='recorded'&&active.length===0&&exhausted.length===0){state='drained';cause='drained';}
 else if(snapshot.queueStatus==='recorded'&&active.length===0){state='temporarily_ineligible';cause='prediction_retry_exhausted';}
 else if(snapshot.queueStatus==='recorded'&&ready.length===0){state='temporarily_ineligible';cause=deferred.length?'retry_backoff':'waiting_behind_hot';}
 else if(snapshot.queueStatus==='recorded'){state='eligible';cause='ready';}
 return {
  atomic:false,state,cause,
  snapshot:{...predictionDiagnosticSnapshotId(snapshot.queue),profileVersion:snapshot.profile?.version??snapshot.queue?.profileVersion??null,consistent:reasons.length===0,partial:reasons.length>0,reasons,sources:predictionDiagnosticSources(snapshot),fingerprint:predictionDiagnosticFingerprintSummary(snapshot)},
  pending:{total:Array.isArray(outstanding)?active.length:null,hot:Array.isArray(snapshot.queue?.hotPending)?snapshot.queue.hotPending.filter(id=>!predictionDiagnosticRetryExhausted(snapshot.queue.retries?.[id])).length:null,cold:Array.isArray(snapshot.queue?.coldPending)?snapshot.queue.coldPending.filter(id=>!predictionDiagnosticRetryExhausted(snapshot.queue.retries?.[id])).length:null,eligibleNow:snapshot.queueStatus==='recorded'&&Array.isArray(outstanding)?ready.length:null,deferredByRetry:Array.isArray(outstanding)?deferred.length:null,retryExhausted:snapshot.queueStatus==='recorded'?exhausted.length:null,nextRetryAt:Number.isFinite(nextMs)?new Date(nextMs).toISOString():null},
  coverage:predictionDiagnosticCoverage(snapshot,now),
 };
}
// The film context of the requested Film: the catalog film under the record pointer, the queue pointer or any authorized storage id (a Film stored under its Letterboxd id is carried by the catalog as tmdb_<n>).
function predictionDiagnosticFilmContext(snapshot,filmId){
 const storage=snapshot.storage;
 for(const id of [...new Set([storage?.recordId,storage?.queueId,filmId,...(storage?.candidates||[])])]){const film=id==null?null:snapshot.filmsById?.get(id);if(film)return film;}
 return null;
}
// The per-Film diagnostic of an ADDRESSED or REFUSED snapshot (AIR-918, P17b). The record facts (identity, the exact version, the fingerprint, currency) are the canonical Film's. Every queue-derived fact (lane, eligibility,
// cause, queue pointer, retry, snapshot consistency, the view index) is P17d / P17c work and is NOT computed here and NOT read from the legacy queue: each is `unknown` / `not_comparable`, never a false absence,
// and the snapshot says so (`reasons`). `addressed` names the typed state and the deferred interface.
function predictionFilmDiagnosticAddressed(snapshot,filmId){
 const storage=snapshot.storage,addressed=snapshot.addressed,record=snapshot.films?.[filmId];
 const refused=addressed.state==='unknown'&&(String(addressed.reason||'').startsWith('route_')||addressed.reason==='reader_unavailable');
 const reasons=[refused?addressed.reason:'queue_computation_p17d'];
 const film=predictionDiagnosticFilmContext(snapshot,filmId),freshness=snapshot.freshness||strictFreshness(snapshot.profile);
 const base={
  atomic:false,filmId,...(storage?.recordId&&storage.recordId!==filmId?{storageId:storage.recordId}:{}),lane:'unknown',eligibleNow:null,cause:refused?addressed.reason:'queue_computation_p17d',
  snapshot:{...predictionDiagnosticSnapshotId(null),consistent:false,partial:true,reasons},
  identity:{status:snapshot.identity.status,reason:snapshot.identity.reason??null,attribution:snapshot.identity.attribution,coverage:snapshot.identity.coverage??null,survivor:snapshot.identity.survivor??null,redirectedFrom:snapshot.identity.redirectedFrom||[],storageIds:snapshot.identity.storageIds||[],pointer:{record:storage?.holders?.length===1?storage.holders[0]:storage?.unreadable?.length?'unknown':'none',queue:'unknown'}},
  ...(snapshot.membership?{membership:snapshot.membership}:{}),
  addressed:{state:addressed.state,reason:addressed.reason??null,fingerprintProblem:addressed.fingerprintProblem??null,queueComputation:'p17d'},
  fingerprint:predictionDiagnosticFingerprint(record,freshness,film),prediction:predictionDiagnosticPrediction(record,snapshot.profile,freshness,film),
  index:'unknown',retry:{...predictionDiagnosticRetry(null,filmId),classification:'unknown'},
 };
 return snapshot.computedFilm?predictionFilmDiagnosticComputed(base,snapshot.computedFilm):base;
}
function predictionFilmDiagnosticComputed(base,facts){
 if(facts.unavailable)return {...base,lane:'unknown',eligibleNow:null,cause:facts.unavailable,snapshot:{...base.snapshot,consistent:false,partial:true,reasons:[facts.unavailable]},retry:{...base.retry,classification:'unknown'},identity:{...base.identity,pointer:{...base.identity.pointer,queue:'unknown'}}};
 const queuePointer=facts.outstanding===true?'computed':facts.outstanding===false?'none':'unknown';
 const reasons=facts.found&&!facts.workUnknown?[]:[facts.found?'frontier_unknown':'not_in_admission'];
 return {...base,lane:facts.lane,eligibleNow:facts.eligibleNow,cause:facts.cause,
  snapshot:{...base.snapshot,consistent:reasons.length===0,partial:reasons.length>0,reasons},
  identity:{...base.identity,pointer:{...base.identity.pointer,queue:queuePointer}},
  ...(base.membership?{membership:{status:'not_comparable',reason:'no_queue_document',filmContext:facts.found?'present':'unknown',expectedLane:facts.lane==='hot'||facts.lane==='cold'||facts.lane==='none'?facts.lane:null,storedLane:null,parity:'not_comparable',notComparableReason:'no_queue_document'}}:{}),
  addressed:{...base.addressed,queueComputation:'computed'},index:'unknown',retry:facts.retry||base.retry};
}
function predictionFilmDiagnostic(snapshot,filmId,now){
 if(snapshot.addressed)return predictionFilmDiagnosticAddressed(snapshot,filmId);
 const storage=snapshot.storage,recordId=storage?.recordId??filmId,queueId=storage?.queueId??filmId;
 const record=snapshot.films?.[filmId];
 const queueConflict=!!storage?.multipleQueue;
 const partial=snapshot.identity?.attribution==='canonical_partial'&&!queueConflict;
 const rawLane=queueConflict?'unknown':predictionDiagnosticLane(snapshot.queue,queueId),unprovedNone=partial&&rawLane==='none'&&!snapshot.queue?.retries?.[queueId];
 const eligibility=queueConflict?{eligibleNow:null,cause:'identity_conflict'}:unprovedNone?{eligibleNow:null,cause:'identity_partial'}:predictionDiagnosticEligibility(snapshot.queue,queueId,now);
 const reasons=predictionDiagnosticReasons(snapshot,predictionDiagnosticOutstanding(snapshot.queue));
 const film=predictionDiagnosticFilmContext(snapshot,filmId),freshness=snapshot.freshness||strictFreshness(snapshot.profile);
 return {
  atomic:false,filmId,...(recordId!==filmId?{storageId:recordId}:{}),lane:unprovedNone?'unknown':rawLane,eligibleNow:eligibility.eligibleNow,cause:eligibility.cause,
  snapshot:{...predictionDiagnosticSnapshotId(snapshot.queue),consistent:reasons.length===0,partial:reasons.length>0,reasons},
  ...(snapshot.identity?{identity:{status:snapshot.identity.status,reason:snapshot.identity.reason??null,attribution:snapshot.identity.attribution,coverage:snapshot.identity.coverage??null,survivor:snapshot.identity.survivor??null,redirectedFrom:snapshot.identity.redirectedFrom||[],storageIds:snapshot.identity.storageIds||[],pointer:{record:storage?.holders?.length===1?storage.holders[0]:storage?.holders?.length?'multiple':(snapshot.identity.attribution==='canonical_partial'||storage?.unreadable?.length)?'unknown':'none',queue:storage?.inQueue?.length===1?storage.inQueue[0]:storage?.inQueue?.length?'multiple':unprovedNone||rawLane==='unknown'?'unknown':'none'}}}:{}),
  ...(snapshot.membership?{membership:snapshot.membership}:{}),
  fingerprint:predictionDiagnosticFingerprint(record,freshness,film),prediction:predictionDiagnosticPrediction(record,snapshot.profile,freshness,film),
  index:predictionDiagnosticIndex(snapshot,recordId,record,film),retry:queueConflict||!snapshot.queue||partial&&!snapshot.queue?.retries?.[queueId]?{...predictionDiagnosticRetry(null,queueId),classification:'unknown'}:predictionDiagnosticRetry(snapshot.queue,queueId),
 };
}
function predictionDiagnosticDecodeCursor(cursor){
 if(typeof cursor!=='string'||!cursor.startsWith('pd1.'))return null;
 try{
  const value=JSON.parse(decodeURIComponent(cursor.slice(4)));
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  if(Object.keys(value).some(key=>key!=='offset'&&key!=='refreshedAt'&&key!=='programmeRunId'))return null;
  if(!Number.isInteger(value.offset)||value.offset<0||value.offset>100000)return null;
  if(value.refreshedAt!=null&&typeof value.refreshedAt!=='string')return null;
  if(value.programmeRunId!=null&&typeof value.programmeRunId!=='string')return null;
  return {offset:value.offset,refreshedAt:value.refreshedAt??null,programmeRunId:value.programmeRunId??null};
 }catch{return null;}
}
function predictionDiagnosticEncodeCursor(value){
 return 'pd1.'+encodeURIComponent(JSON.stringify({offset:value.offset,refreshedAt:value.refreshedAt??null,programmeRunId:value.programmeRunId??null}));
}
function predictionPendingCursorAccepted(cursor){
 if(predictionDiagnosticDecodeCursor(cursor))return true;
 return typeof cursor==='string'&&cursor.startsWith('pd2.')&&cursor.length<=500;
}
function predictionPendingQuery(query){
 const filter=query.filter||'all';
 if(filter!=='all'&&filter!=='eligible'&&filter!=='deferred'&&filter!=='exhausted')return {error:'"filter" must be all, eligible, deferred or exhausted.'};
 if(!Number.isInteger(query.limit)||query.limit<1||query.limit>PREDICTION_DIAGNOSTIC_PAGE_MAX)return {error:'"limit" must be an integer from 1 to 20.'};
 if(query.cursor!==undefined&&!predictionPendingCursorAccepted(query.cursor))return {error:'"cursor" does not match this queue page.'};
 return {filter,limit:query.limit,cursor:query.cursor};
}
function predictionPendingPage(snapshot,query,now){
 if(snapshot?.queueStatus==='computed')return predictionPendingPageComputed(snapshot,query,now);
 const parsed=predictionPendingQuery(query);
 if(parsed.error)return parsed;
 if(snapshot.queueStatus!=='recorded'||!Array.isArray(predictionDiagnosticOutstanding(snapshot.queue))){
  const cause=snapshot.queueStatus==='unavailable'?'queue_unavailable':snapshot.queueStatus==='recorded'?'queue_shape_unknown':'queue_not_recorded';
  return {atomic:false,status:snapshot.queueStatus==='recorded'?'partial':'unavailable',cause,filter:parsed.filter,items:[],nextCursor:null};
 }
 const identity=predictionDiagnosticSnapshotId(snapshot.queue);
 const cursor=parsed.cursor?predictionDiagnosticDecodeCursor(parsed.cursor):{offset:0,refreshedAt:identity.refreshedAt,programmeRunId:identity.programmeRunId};
 if(!cursor)return {error:'"cursor" does not match this queue page.'};
 if(cursor.refreshedAt!==identity.refreshedAt||cursor.programmeRunId!==identity.programmeRunId)return {atomic:false,status:'snapshot_changed',cause:'snapshot_changed',filter:parsed.filter,snapshot:identity,items:[],nextCursor:null};
 const ready=new Set(predictionDiagnosticReadyIds(snapshot.queue,now));
 const exhausted=new Set(predictionDiagnosticExhaustedIds(snapshot.queue));
 const sourceIds=parsed.filter==='exhausted'?[...exhausted]:predictionDiagnosticOutstanding(snapshot.queue).filter(id=>!exhausted.has(id));
 const rows=sourceIds.map(filmId=>{
  const eligibility=predictionDiagnosticEligibility(snapshot.queue,filmId,now);
  const retry=predictionDiagnosticRetry(snapshot.queue,filmId);
  return {filmId,lane:predictionDiagnosticLane(snapshot.queue,filmId),eligibleNow:eligibility.eligibleNow,cause:eligibility.cause,retryAt:retry.retryAt,classification:retry.classification,attempts:retry.attempts,lastRunId:retry.lastRunId};
 }).filter(row=>parsed.filter==='all'||parsed.filter==='exhausted'||(parsed.filter==='eligible'?ready.has(row.filmId):!ready.has(row.filmId)));
 const items=rows.slice(cursor.offset,cursor.offset+parsed.limit);
 const nextCursor=cursor.offset+items.length<rows.length?predictionDiagnosticEncodeCursor({...identity,offset:cursor.offset+items.length}):null;
 return {atomic:false,status:'recorded',filter:parsed.filter,snapshot:identity,items,nextCursor};
}
async function predictionPendingPageComputed(snapshot,query,now){
 const parsed=predictionPendingQuery(query);
 if(parsed.error)return parsed;
 const reader=snapshot.reader;
 if(!reader||typeof reader.operation!=='function'||typeof reader.pending!=='function')return {atomic:false,status:'unavailable',cause:snapshot.cause||'reader_unavailable',filter:parsed.filter,items:[],nextCursor:null};
 try{
  return await reader.operation({
   legacy:async()=>{
    if(typeof parsed.cursor==='string'&&parsed.cursor.startsWith('pd2.'))return {atomic:false,status:'snapshot_changed',cause:'snapshot_changed',filter:parsed.filter,items:[],nextCursor:null};
    return predictionPendingPage(await loadPredictionQueueSnapshotLegacy(snapshot.env),query,now);
   },
   filmId:async pin=>{
    if(typeof parsed.cursor==='string'&&parsed.cursor.startsWith('pd1.'))return {atomic:false,status:'snapshot_changed',cause:'snapshot_changed',filter:parsed.filter,items:[],nextCursor:null};
    return reader.pending(parsed,now,pin);
   },
  });
 }catch(error){
  if(error?.name==='ComputedDiagnosticsError')return {atomic:false,status:'unavailable',cause:error.code,filter:parsed.filter,items:[],nextCursor:null};
  throw error;
 }
}

// Read-only parity of the actual hot outstanding work against the persisted hot queue (AIR-536).
// One cutoff (`now`) and one pinned published generation. The expected side is the queue builder itself, `buildPredictionQueue`, run in memory on a fresh read of the
// pinned D1 programme, catalog admissions, Prediction facts and recovery intents, with the stored queue passed as `previous` (its retry records are the one retry authority). Nothing
// is persisted, settled, refreshed or sent to a model, and the stored queue is never touched: there is no second copy of the window, freshness, retry or eligibility rules.
// A source that cannot be read, a generation or queue revision that moves during the read, or a basis the comparison cannot judge is `unknown`, never a match and never zero.
const PARITY_EXAMPLE_LIMIT=10;
const PARITY_SAFE_CODE=/^[a-z][a-z0-9_]{0,59}$/;
function parityExamples(ids){return {ids:ids.slice(0,PARITY_EXAMPLE_LIMIT),total:ids.length,truncated:ids.length>PARITY_EXAMPLE_LIMIT};}
async function predictionHotParity(env,now=Date.now()){
 if(typeof PredictionComputedDiagnostics==='undefined')return predictionHotParityLegacy(env,now);
 const reader=PredictionComputedDiagnostics.readerFor(env);
 const started=Date.now();
 if(!reader)return {schemaVersion:1,verdict:'unknown',reasons:['reader_unavailable'],atomic:false,cutoff:new Date(now).toISOString(),elapsedMs:Date.now()-started};
 try{
  return await reader.operation({
   legacy:()=>predictionHotParityLegacy(env,now),
   filmId:async()=>({...reader.hotParity(now),elapsedMs:Date.now()-started}),
  });
 }catch(error){
  if(error?.name==='ComputedDiagnosticsError')return {schemaVersion:1,verdict:'unknown',reasons:[error.code],atomic:false,cutoff:new Date(now).toISOString(),elapsedMs:Date.now()-started};
  throw error;
 }
}
async function predictionHotParityLegacy(env,now=Date.now()){
 const started=Date.now();
 const answer=(verdict,reasons,extra={})=>({schemaVersion:1,verdict,reasons,cutoff:new Date(now).toISOString(),atomic:false,elapsedMs:Date.now()-started,...extra});
 const unknown=(reason,error=null,extra={})=>answer('unknown',[reason],{...(error?{errorCode:PARITY_SAFE_CODE.test(error?.code||'')?error.code:'read_failed'}:{}),...extra});
 let read;
 try{read=await readQueueHead(env);}catch(error){return unknown('queue_unreadable',error);}
 const stored=read.current,revision=read.head?.queueGeneration??null;
 if(!stored)return unknown('queue_not_recorded');
 if(!queueShapeValid(stored))return unknown('queue_shape_invalid');
 // The lanes are compared as sets, so a duplicate id or an id in both lanes would be hidden by the comparison. Such a queue is malformed: reported as such, never deduplicated into a match.
 {const hotIds=new Set(stored.hotPending),coldIds=new Set(stored.coldPending);
  if(hotIds.size!==stored.hotPending.length||coldIds.size!==stored.coldPending.length||stored.hotPending.some(id=>coldIds.has(id)))return unknown('queue_shape_invalid');}
 let programme,profile;
 try{[programme,profile]=await Promise.all([loadJSON(env,'programme.json'),loadJSON(env,profileKey)]);}catch(error){return unknown('source_unreadable',error);}
 if(!profile)return unknown('profile_not_recorded');
 if(!programme||!Array.isArray(programme.films)||!programme.runId)return unknown('programme_not_recorded');
 let pinned;
 try{pinned=await queuePin(env,programme);}catch(error){return unknown('generation_unreadable',error);}
 const pin=pinned?.epgPin;
 if(pin?.authority!=='d1'||!pin.programmeRunId)return unknown('epg_authority_not_d1');
 if(pin.programmeRunId!==programme.runId)return unknown('programme_generation_mismatch');
 const generation={authority:'d1',programmeRunId:pin.programmeRunId,generation:pin.generation??null,fence:pin.fence??null,phase:pin.phase??null};
 const builtAt=Date.parse(stored.refreshedAt||''),exhausted=id=>retryBudgetExhausted(stored.retries?.[id]);
 const queueIdentity={revision,programmeRunId:stored.programmeRunId??null,priorityBasis:stored.priorityBasis??null,refreshedAt:stored.refreshedAt??null,ageSeconds:Number.isFinite(builtAt)?Math.max(0,Math.round((now-builtAt)/1000)):null,nextChangeAt:stored.priorityNextChangeAt??null};
 const storedHot=stored.hotPending.filter(id=>!exhausted(id)),storedCold=stored.coldPending.filter(id=>!exhausted(id));
 const base={generation,queue:{...queueIdentity,hotPending:storedHot.length,coldPending:storedCold.length,declaredHot:Number.isInteger(stored.priorityCount)?stored.priorityCount:null}};
 let why;
 try{why=queueAdvanceGate(stored,programme,profile,(await fingerprintRegistryDigests()).registry,(await predictionRecoveryOverlay(env)).revision);}catch(error){return unknown('source_unreadable',error,base);}
 if(why)return unknown('queue_not_comparable_'+why,null,base);
 if(stored.priorityBasis!=='completed')return unknown('queue_basis_'+String(stored.priorityBasis||'unknown').replace(/[^a-z_]/g,''),null,base);
 // A queue ranked on an earlier generation is waiting for its own natural refresh: its hot lane says nothing about this generation, so it is reported, not compared.
 // The fence re-reads the generation, the queue revision and (when a signature was read) the assigned shows after the evaluation. A change during this call is `unknown`, whichever verdict was about to be stated.
 const fence=async before=>{
  try{
   const [again,live,after]=await Promise.all([readQueueHead(env),typeof PublishedEpg!=='undefined'?PublishedEpg.currentGeneration(env):null,before?currentShowsSignature(pinned,programme):null]);
   if(!live||live.programmeRunId!==pin.programmeRunId||(live.fence??null)!==generation.fence||(live.generation??null)!==generation.generation)return {reason:'generation_changed_during_read'};
   if(revision!==null?again.head?.queueGeneration!==revision:again.current?.refreshedAt!==stored.refreshedAt)return {reason:'queue_changed_during_read'};
   if(before){if(after.unreadable)return {reason:'shows_signature_unreadable'};if(after.signature!==before.signature)return {reason:'shows_changed_during_read'};}
   return null;
  }catch(error){return {reason:'fence_unverifiable',error};}
 };
 if(stored.programmeRunId!==programme.runId){const broken=await fence(null);return broken?unknown(broken.reason,broken.error,base):answer('degraded',['generation_rollover_pending'],base);}
 const signature=await currentShowsSignature(pinned,programme);
 if(signature.applicable===false)return unknown('shows_signature_not_applicable',null,base);
 if(signature.unreadable)return unknown('shows_signature_unreadable',null,base);
 const capture={};let expected;
 try{expected=await buildPredictionQueue(pinned,programme,'parity',stored,capture,{now});}catch(error){return unknown('source_unreadable',error,base);}
 if(!expected||!Array.isArray(capture.films))return unknown('snapshot_incomplete',null,base);
 if(capture.catalog==null)return unknown('catalog_not_recorded',null,base);
 // Fence: the generation, the queue revision and the assigned shows must be what they were before the evaluation, or the two sides are not one snapshot.
 {const broken=await fence(signature);if(broken)return unknown(broken.reason,broken.error,base);}
 const storedHotSet=new Set(storedHot),expectedHot=expected.hotPending.filter(id=>!exhausted(id)),expectedHotSet=new Set(expectedHot),expectedCold=expected.coldPending.filter(id=>!exhausted(id));
 const storedKnown=new Set([...stored.hotPending,...stored.coldPending]),filmsById=new Map(capture.films.map(film=>[String(film.id),film]));
 const signatureMatches=stored.showsSignature===signature.signature;
 // A difference is clock-only when the Film, with the shows it has now, was classified at the queue's own build instant as the queue classified it: only the window moved.
 const clockOnly=id=>{const film=filmsById.get(id);return !!film&&Number.isFinite(builtAt)&&predictionPriority(film,builtAt).hot===storedHotSet.has(id);};
 const missing=expectedHot.filter(id=>!storedHotSet.has(id)).map(id=>({id,cause:!storedKnown.has(id)?'absent_from_queue':clockOnly(id)?'window_transition':signatureMatches?'reclassified_hot':'shows_signature_changed'}));
 const extra=storedHot.filter(id=>!expectedHotSet.has(id)).map(id=>({id,cause:!expected.priority?.[id]?'no_longer_outstanding':clockOnly(id)?'window_transition':'reclassified_cold'}));
 const causes={};for(const item of [...missing,...extra])causes[item.cause]=(causes[item.cause]||0)+1;
 const withinCap=Number.isFinite(builtAt)&&now-builtAt<PRIORITY_WINDOW_REEVAL_MS,onlyClock=missing.length+extra.length>0&&(causes.window_transition||0)===missing.length+extra.length;
 const verdict=!missing.length&&!extra.length?'match':onlyClock&&withinCap?'degraded':'mismatch';
 const reasons=verdict==='match'?[]:verdict==='degraded'?['window_transition_deferred']:Object.entries(causes).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).map(([cause])=>cause);
 const hotDeferred=ids=>ids.filter(id=>stored.retries?.[id]?.retryAt>now).length;
 let staged=null;
 try{const stage=await loadJSON(env,BATCH_STAGE_KEY);staged=Array.isArray(stage?.items)?stage.items.length:0;}catch{staged=null;}
 return answer(verdict,reasons,{
  ...base,
  showsSignature:{stored:stored.showsSignature??null,current:signature.signature,matches:signatureMatches},
  rateCap:{seconds:PRIORITY_WINDOW_REEVAL_MS/1000,withinCap},
  expected:{hotOutstanding:expectedHot.length,coldOutstanding:expectedCold.length,hotDeferredByRetry:hotDeferred(expectedHot),actionableNow:queueReadyIds(expected,now).length},
  queueCounts:{hotOutstanding:storedHot.length,coldOutstanding:storedCold.length,hotDeferredByRetry:hotDeferred(storedHot),actionableNow:queueReadyIds(stored,now).length,retryExhausted:[...stored.hotPending,...stored.coldPending].filter(exhausted).length,staged},
  diff:{missingFromQueueHot:missing.length,extraInQueueHot:extra.length,causes},
  examples:{missingFromQueueHot:parityExamples(missing.map(item=>item.id)),extraInQueueHot:parityExamples(extra.map(item=>item.id))},
  evaluated:{films:capture.films.length},
 });
}
