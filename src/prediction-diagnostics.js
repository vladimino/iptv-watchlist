// Read-only prediction diagnostics. AIR-98.
// Callers pass objects already loaded from storage. Nothing here writes, lists a
// bucket, or starts a run. Queue facts come from the computed reader only: the stored
// queue document is frozen and read on no route (AIR-892), so without that reader
// every queue-derived fact is unknown.
const PREDICTION_DIAGNOSTIC_PAGE_MAX=20;
// The retry answer where no computed reader speaks: nothing is claimed.
const PREDICTION_DIAGNOSTIC_NO_RETRY={classification:'unknown',scope:null,attempts:null,failedAt:null,retryAt:null,lastRunId:null,validation:null};

// AIR-657 (ADR 0216 G1). The typed canonical identity of the requested spelling, through the shared read-only resolver (AIR-646) and the shared coverage (`claimCoverage` once the Stage A flip is recorded; before it there is no
// ratings evidence, AIR-1039): never a title, a year or a slug, and a storage key is never changed. `status` is `present` only for one survivor, a complete alias set, a requested spelling inside it and complete coverage; `partial` when the alias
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
 // AIR-996: once the Stage A flip is recorded (held or unreadable included) the Film's own claims are the alias set and the identity fence covers them. AIR-1039: before it the coverage is incomplete and no ratings document is read.
 const flipped=typeof PersonalStageA!=='undefined'&&(await PersonalStageA.stageAMarker(env)).authority!=='legacy';
 const coverage=flipped?FilmAggregate.claimCoverage(set):{status:'incomplete',reason:'ratings_evidence_unavailable'};
 const complete=!set.overflow&&coverage.status==='complete';
 return {status:complete?'present':'partial',reason:complete?null:set.overflow?'alias_set_capped':coverage.reason,attribution:complete?'canonical':'canonical_partial',survivor,redirectedFrom,storageIds:[...set.storageIds],
  coverage:{status:coverage.status,reason:coverage.reason??null,candidates:coverage.candidates??null},resolution,budget};
}
// The final capture, after the complete canonical read-set (every record, queue and membership read): the identity read-set must be what it was at the first read.
async function predictionDiagnosticFence(env,identity){
 if(!identity?.resolution)return null;
 const fence=await FilmAggregateResolver.fenceFilmIdentity(env,identity.resolution,identity.budget);
 if(!fence.ok)return fence.reason||'identity_moved';
 return null;
}
// The storage ids that hold a record decide the pointer. One holder is the pointer, no holder keeps the requested spelling, several are never resolved by picking one.
function predictionDiagnosticStorage(filmId,identity,records){
 const holders=identity.storageIds.filter(id=>records[id]&&records[id].status!=='unavailable'&&(records[id].fingerprint||records[id].predictions));
 const unreadable=identity.storageIds.filter(id=>records[id]?.status==='unavailable');
 return {recordId:holders.length===1?holders[0]:filmId,candidates:identity.storageIds,holders,unreadable,multipleRecords:holders.length>1};
}
// `direct`: the caller already runs inside a pinned operation, so the record is read by the UNROUTED legacy read (no route or token of its own is selected inside the outer pin).
async function predictionDiagnosticReadRecord(env,id,direct=false){
 try{const state=await (direct?readFilmStateLegacy(env,id):readFilmState(env,id));return {status:'recorded',fingerprint:state?.fingerprint??null,predictions:state?.predictions??null};}
 catch{return {status:'unavailable',fingerprint:null,predictions:null};}
}
// One Film's identity, storage pointers and (optionally) rebuild membership, then the final fence over all of it. A moved or unreadable fence drops every canonical claim: only the requested spelling is reported, as a raw observation.
async function predictionDiagnosticLegacyFilmRead(env,filmId,{filmMembership}){
 // Under a defined `PredictionFilmState` this composition only ever runs inside the reader's pin: every record read is the pin's own legacy read.
 const direct=typeof PredictionFilmState!=='undefined';
 let identity=await predictionDiagnosticIdentity(env,filmId);
 const records={};
 for(const id of identity.storageIds)records[id]=await predictionDiagnosticReadRecord(env,id,direct);
 let storage=predictionDiagnosticStorage(filmId,identity,records);
 // Known conflicts and unreadable evidence are settled before anything is compared with them.
 if(storage.multipleRecords)identity={...identity,status:'conflict',reason:'multiple_pointers'};
 else if(storage.unreadable.length&&identity.status==='present')identity={...identity,status:'partial',reason:'unreadable_record',attribution:'canonical_partial'};
 // no queue is rebuilt to compare with (AIR-892): a requested membership is answered as not comparable
 let membership=filmMembership?{status:'not_comparable',reason:'no_queue_document',filmContext:'unknown',expectedLane:null,storedLane:null,parity:'not_comparable',notComparableReason:'no_queue_document'}:null;
 const moved=await predictionDiagnosticFence(env,identity).catch(()=>'identity_unreadable');
 if(moved){
  identity=predictionDiagnosticRawIdentity(filmId,'unavailable',moved);
  if(!records[filmId])records[filmId]=await predictionDiagnosticReadRecord(env,filmId,direct);
  storage=predictionDiagnosticStorage(filmId,identity,records);
  if(membership)membership={status:'not_comparable',reason:moved,filmContext:'unknown',expectedLane:null,storedLane:null,parity:'not_comparable',notComparableReason:moved};
 }
 const unproved=identity.attribution==='canonical_partial';
 const stored=records[storage.recordId];
 const record=storage.multipleRecords||(storage.unreadable.length&&!storage.holders.length)?{status:'unavailable',fingerprint:null,predictions:null}:{...stored,...(unproved?{partial:true}:{})};
 const {resolution,budget,ratings,...identityView}=identity;
 return {identity:identityView,storage,membership,record};
}
// AIR-918 (ADR 0245 node P17b): under `film_id` ONE spelling is ONE canonical Film (the trusted identity bridge, fenced): no alias set, no holder voting, no Ratings coverage, typed absence / conflict / unknown.
// The queue-specific facts are P17d (AIR-920): `storage.queueComputation` names it and a requested membership is `not_comparable` with reason `queue_computation_p17d`; `addressed` carries the typed Film state.
async function predictionDiagnosticAddressedFilmRead(reader,addressed,filmId,options){
 const {identity:found,state}=await addressed(filmId);
 const target=found.filmId||filmId;
 const identity=found.status==='present'?{status:'present',reason:null,attribution:'canonical',survivor:found.filmId,redirectedFrom:found.redirectedFrom||[],storageIds:[found.filmId],coverage:null}:predictionDiagnosticRawIdentity(filmId,found.status,found.reason);
 // The typed record keeps the exact version when only the CURRENT fingerprint evidence failed (`partial` + `fingerprintProblem`); what cannot be proved is `unavailable`, never an absence.
 const record=reader.record(state);
 const storage={recordId:target,candidates:[target],holders:state.state==='present'||state.state==='conflict'?[target]:[],unreadable:state.state==='unknown'?[target]:[],multipleRecords:false,queueComputation:'p17d'};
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
 return predictionDiagnosticAddressedShape({identity,storage:{recordId:filmId,candidates:[filmId],holders:[],unreadable:[filmId],multipleRecords:false,queueComputation:'p17d'},membership,
  record:{status:'unavailable',fingerprint:null,predictions:null},addressed:{state:'unknown',reason,fingerprintProblem:null,queueComputation:'p17d'}},filmId,{profile:null,programme:null,catalog:null,publishedGeneration:null},{});
}
// The snapshot shape every consumer of `predictionFilmDiagnostic` reads, for an addressed or refused read: the sources it did not read are `unavailable` (never `not_recorded`).
function predictionDiagnosticAddressedShape(filmRead,filmId,docs,freshnessParts){
 const status=doc=>doc==null?'unavailable':doc.status;
 return {
  identity:filmRead.identity,storage:filmRead.storage,membership:filmRead.membership,addressed:filmRead.addressed,
  freshness:freshnessParts.freshness||null,filmsById:new Map(freshnessParts.catalogFilms||[]),registryDigest:freshnessParts.freshness?.registryDigest??null,target:freshnessParts.freshness?.target??null,
  queueStatus:'unavailable',computedFilm:filmRead.computedFilm??null,profile:docs.profile?.value??null,profileStatus:status(docs.profile),index:null,indexStatus:'unavailable',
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
async function loadPredictionDiagnosticSnapshot(env,filmId,options=null){
 if(filmId&&typeof PredictionFilmState!=='undefined')return predictionDiagnosticPinnedSnapshot(env,filmId,options,{legacy:()=>predictionDiagnosticLegacySnapshot(env,filmId,options)});
 if(!filmId&&typeof PredictionComputedDiagnostics!=='undefined')return predictionDiagnosticComputedOverview(env,options);
 return predictionDiagnosticLegacySnapshot(env,filmId,options);
}
function predictionDiagnosticRefusedOverview(reason){
 return {identity:null,storage:null,membership:null,addressed:null,freshness:null,filmsById:new Map(),registryDigest:null,target:null,queueStatus:'unavailable',computed:null,overviewCause:reason,profile:null,profileStatus:'unavailable',index:null,indexStatus:'unavailable',programme:null,programmeStatus:'unavailable',catalog:null,catalogStatus:'unavailable',publishedGeneration:null,publishedGenerationStatus:'unavailable',films:{},completedOnly:false};
}
async function predictionDiagnosticComputedOverview(env,options){
 const reader=PredictionComputedDiagnostics.readerFor(env);
 if(!reader)return predictionDiagnosticRefusedOverview('reader_unavailable');
 try{
  return await reader.operation({
   legacy:()=>predictionDiagnosticLegacySnapshot(env,null,options),
   filmId:async()=>{
    // The legacy recovery overlay refuses at this route (`prediction_legacy_route_closed`): it is not read here.
    const snap=await predictionDiagnosticLegacySnapshot(env,null,{...(options||{}),recovery:'excluded'});
    const summary=typeof queueSummaryForStatus==='function'?await queueSummaryForStatus(env):null;
    return {...snap,queueStatus:'computed',computed:summary?reader.summaryCounts(summary.view,summary):await reader.counts()};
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
 const [profile,index,programme,catalog,publishedGeneration]=await Promise.all([
  read(profileKey),read(ENRICHMENT_KEY+'view-index.json'),read('programme.json'),read('epg/discovered-films.json'),read(EPG_GENERATION_KEY),
 ]);
 const films={};
 let filmRead=null;
 if(filmId){filmRead=await predictionDiagnosticLegacyFilmRead(env,filmId,{filmMembership:!!(options?.filmMembership)});films[filmId]=filmRead.record;}
 // The same freshness rule (mode and profile snapshot) as the readers; strict unless switched.
 const freshness=await predictionFreshness(env,profile.value,options?.recovery?{recovery:options.recovery}:undefined),catalogFilms=allEnrichmentFilms(programme.value?.films?programme.value:{films:[]},catalog.value);
 return {
  identity:filmRead?filmRead.identity:null,storage:filmRead?filmRead.storage:null,membership:filmRead?filmRead.membership:null,addressed:filmRead?filmRead.addressed??null:null,
  freshness,filmsById:new Map(catalogFilms.map(film=>[String(film.id),film])),registryDigest:freshness.registryDigest??null,target:freshness.target??null,
  queueStatus:'not_recorded',profile:profile.value,profileStatus:profile.status,index:index.value,indexStatus:index.status,
  programme:programme.value,programmeStatus:programme.status,catalog:catalog.value,catalogStatus:catalog.status,
  publishedGeneration:publishedGeneration.value,publishedGenerationStatus:publishedGeneration.status,films,
  completedOnly:pinned?.epgPin?.authority==='d1',
  showsByTmdb:pinned?.epgPin?.authority==='d1'?await coverageShowings(pinned,options?.now??Date.now()).catch(()=>null):null,
 };
}
// AIR-579 / AIR-892. A pending page takes only queue facts: the computed reader, or nothing. The stored queue document is not read on any route.
async function loadPredictionQueueSnapshot(env){
 if(typeof PredictionComputedDiagnostics!=='undefined'){
  const reader=PredictionComputedDiagnostics.readerFor(env);
  if(!reader)return {queueStatus:'unavailable',cause:'reader_unavailable'};
  // The page itself opens the pin. A route read here would close before the planner and retry reads.
  return {queueStatus:'computed',reader,env};
 }
 return {queueStatus:'not_recorded'};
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
 const programme=snapshot.programme,profile=snapshot.profile,published=snapshot.publishedGeneration;
 return {
  queue:{status:snapshot.queueStatus,refreshedAt:null,programmeRunId:null},
  programme:{status:snapshot.programmeStatus,programmeRunId:programme?.runId||null},
  publishedGeneration:{status:snapshot.publishedGenerationStatus,programmeRunId:published?.programmeRunId||null,phase:published?.phase||null},
  profile:{status:snapshot.profileStatus,version:profile?.version??null,updatedAt:profile?.updatedAt||null},
  viewIndex:{status:snapshot.indexStatus},
  catalog:{status:snapshot.catalogStatus},
 };
}
function predictionDiagnosticReasons(snapshot){
 const reasons=[];
 const missing={queue:snapshot.queueStatus,programme:snapshot.programmeStatus,profile:snapshot.profileStatus,view_index:snapshot.indexStatus,catalog:snapshot.catalogStatus,published_generation:snapshot.publishedGenerationStatus};
 for(const [name,status] of Object.entries(missing)){if(status!=='recorded')reasons.push(name+'_'+status);}
 const programme=snapshot.programme,published=snapshot.publishedGeneration;
 if(published?.programmeRunId&&programme?.runId&&published.programmeRunId!==programme.runId)reasons.push('published_generation_differs');
 if(published?.phase&&published.phase!=='published')reasons.push('generation_not_published');
 return reasons;
}
function predictionDiagnosticCoverage(snapshot,now){
 if(snapshot.programmeStatus!=='recorded'||snapshot.profileStatus!=='recorded'||snapshot.indexStatus==='unavailable'||!snapshot.profile)return {status:'unknown',current:null,total:null,percent:null,windowCurrent:null,windowTotal:null,windowPercent:null};
 const summary=canonicalCoverageSummary(snapshot.programme,snapshot.catalogStatus==='recorded'?snapshot.catalog:null,snapshot.index||{},snapshot.profile,now,snapshot.freshness||strictFreshness(snapshot.profile),snapshot.completedOnly===true,false,null,snapshot.showsByTmdb||null);
 if(!summary)return {status:'unknown',current:null,total:null,percent:null,windowCurrent:null,windowTotal:null,windowPercent:null};
 const complete=snapshot.catalogStatus==='recorded'&&snapshot.indexStatus==='recorded';
 return {
  status:complete?'recorded':'partial',current:summary.currentPredictionsTotal,total:summary.confirmedFilmsTotal,
  percent:summary.confirmedFilmsTotal?coveragePercent(summary.currentPredictionsTotal,summary.confirmedFilmsTotal):null,
  windowCurrent:summary.windowCurrentPredictions,windowTotal:summary.windowFilmsTotal,
  windowPercent:summary.windowFilmsTotal?coveragePercent(summary.windowCurrentPredictions,summary.windowFilmsTotal):null,
 };
}
// The fingerprint rule in force.
function predictionDiagnosticFingerprintSummary(snapshot){
 const freshness=snapshot.freshness||strictFreshness(snapshot.profile);
 return {mode:freshness.fingerprintMode??'strict',target:snapshot.target??null,registryDigest:snapshot.registryDigest??null,queue:null};
}
function predictionQueueOverviewComputed(snapshot,now){
 const counts=snapshot.computed;
 if(!counts)return {...predictionQueueOverview({...snapshot,queueStatus:'unavailable'},now),cause:snapshot.overviewCause||'queue_unavailable',state:'unavailable'};
 const unclassified=counts.unclassified||0,eligible=counts.eligibleNow,deferred=counts.deferredByRetry||0,exhausted=counts.retryExhausted||0,recovery=counts.recoveryWaiting||0;
 let state,cause;
 // ADR 0315: a stored row that may not be served is unknown, never drained; `summary` and `computedAt` say which numbers these are.
 const marks=counts.summary?{computedAt:counts.computedAt,approximate:true,summary:counts.summary}:{};
 if(counts.summary&&counts.unclassified===null){state='unknown';cause=counts.summary.computedAt===null?'summary_unreadable':counts.summary.stale?'summary_stale':'summary_other_profile';}
 else if(unclassified>0){state='unknown';cause='frontier_unknown';}
 else if(eligible>0){state='eligible';cause='ready';}
 else if(deferred>0){state='temporarily_ineligible';cause='retry_backoff';}
 else if(exhausted>0){state='temporarily_ineligible';cause='prediction_retry_exhausted';}
 else if(recovery>0){state='temporarily_ineligible';cause='recovery_waiting';}
 else {state='drained';cause='drained';}
 const reasons=counts.summary&&counts.unclassified===null?[cause]:unclassified>0?['frontier_unknown']:[];
 return {
  atomic:false,state,cause,...marks,
  snapshot:{refreshedAt:null,programmeRunId:counts.programmeRunId??null,profileVersion:counts.profileVersion??snapshot.profile?.version??null,consistent:reasons.length===0,partial:reasons.length>0,reasons,sources:predictionDiagnosticSources(snapshot),fingerprint:predictionDiagnosticFingerprintSummary(snapshot)},
  pending:{total:eligible===null?null:eligible+deferred,...(counts.summary?{provenEligible:counts.provenEligible,unclassified:counts.unclassified}:{}),hot:counts.hotRemaining,cold:counts.coldRemaining,eligibleNow:eligible,deferredByRetry:counts.summary?counts.deferredByRetry:deferred,retryExhausted:counts.summary?counts.retryExhausted:exhausted,nextRetryAt:counts.nextRetryAt??null,recoveryWaiting:counts.summary?counts.recoveryWaiting:recovery},
  frontier:counts.frontier,coverage:predictionDiagnosticCoverage(snapshot,now),
 };
}
function predictionQueueOverview(snapshot,now){
 if(snapshot.queueStatus==='computed')return predictionQueueOverviewComputed(snapshot,now);
 const reasons=predictionDiagnosticReasons(snapshot);
 return {
  atomic:false,state:'unavailable',cause:snapshot.queueStatus==='unavailable'?'queue_unavailable':'queue_not_recorded',
  snapshot:{refreshedAt:null,programmeRunId:null,profileVersion:snapshot.profile?.version??null,consistent:reasons.length===0,partial:reasons.length>0,reasons,sources:predictionDiagnosticSources(snapshot),fingerprint:predictionDiagnosticFingerprintSummary(snapshot)},
  pending:{total:null,hot:null,cold:null,eligibleNow:null,deferredByRetry:null,retryExhausted:null,nextRetryAt:null},
  coverage:predictionDiagnosticCoverage(snapshot,now),
 };
}
// The film context of the requested Film: the catalog film under the record pointer or any authorized storage id (a Film stored under its Letterboxd id is carried by the catalog as tmdb_<n>).
function predictionDiagnosticFilmContext(snapshot,filmId){
 const storage=snapshot.storage;
 for(const id of [...new Set([storage?.recordId,filmId,...(storage?.candidates||[])])]){const film=id==null?null:snapshot.filmsById?.get(id);if(film)return film;}
 return null;
}
// The per-Film diagnostic of an ADDRESSED or REFUSED snapshot (AIR-918, P17b). The record facts (identity, the exact version, the fingerprint, currency) are the canonical Film's. Every queue-derived fact (lane, eligibility,
// cause, queue pointer, retry, snapshot consistency, the view index) is P17d / P17c work and is NOT computed here: each is `unknown` / `not_comparable`, never a false absence,
// and the snapshot says so (`reasons`). `addressed` names the typed state and the deferred interface.
function predictionFilmDiagnosticAddressed(snapshot,filmId){
 const storage=snapshot.storage,addressed=snapshot.addressed,record=snapshot.films?.[filmId];
 const refused=addressed.state==='unknown'&&(String(addressed.reason||'').startsWith('route_')||addressed.reason==='reader_unavailable');
 const reasons=[refused?addressed.reason:'queue_computation_p17d'];
 const film=predictionDiagnosticFilmContext(snapshot,filmId),freshness=snapshot.freshness||strictFreshness(snapshot.profile);
 const base={
  atomic:false,filmId,...(storage?.recordId&&storage.recordId!==filmId?{storageId:storage.recordId}:{}),lane:'unknown',eligibleNow:null,cause:refused?addressed.reason:'queue_computation_p17d',
  snapshot:{refreshedAt:null,programmeRunId:null,consistent:false,partial:true,reasons},
  identity:{status:snapshot.identity.status,reason:snapshot.identity.reason??null,attribution:snapshot.identity.attribution,coverage:snapshot.identity.coverage??null,survivor:snapshot.identity.survivor??null,redirectedFrom:snapshot.identity.redirectedFrom||[],storageIds:snapshot.identity.storageIds||[],pointer:{record:storage?.holders?.length===1?storage.holders[0]:storage?.unreadable?.length?'unknown':'none',queue:'unknown'}},
  ...(snapshot.membership?{membership:snapshot.membership}:{}),
  addressed:{state:addressed.state,reason:addressed.reason??null,fingerprintProblem:addressed.fingerprintProblem??null,queueComputation:'p17d'},
  fingerprint:predictionDiagnosticFingerprint(record,freshness,film),prediction:predictionDiagnosticPrediction(record,snapshot.profile,freshness,film),
  index:'unknown',retry:{...PREDICTION_DIAGNOSTIC_NO_RETRY},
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
function predictionFilmDiagnostic(snapshot,filmId){
 if(snapshot.addressed)return predictionFilmDiagnosticAddressed(snapshot,filmId);
 const storage=snapshot.storage,recordId=storage?.recordId??filmId;
 const record=snapshot.films?.[filmId];
 const reasons=predictionDiagnosticReasons(snapshot);
 const film=predictionDiagnosticFilmContext(snapshot,filmId),freshness=snapshot.freshness||strictFreshness(snapshot.profile);
 return {
  atomic:false,filmId,...(recordId!==filmId?{storageId:recordId}:{}),lane:'unknown',eligibleNow:null,cause:'no_queue_document',
  snapshot:{refreshedAt:null,programmeRunId:null,consistent:reasons.length===0,partial:reasons.length>0,reasons},
  ...(snapshot.identity?{identity:{status:snapshot.identity.status,reason:snapshot.identity.reason??null,attribution:snapshot.identity.attribution,coverage:snapshot.identity.coverage??null,survivor:snapshot.identity.survivor??null,redirectedFrom:snapshot.identity.redirectedFrom||[],storageIds:snapshot.identity.storageIds||[],pointer:{record:storage?.holders?.length===1?storage.holders[0]:storage?.holders?.length?'multiple':(snapshot.identity.attribution==='canonical_partial'||storage?.unreadable?.length)?'unknown':'none',queue:'unknown'}}}:{}),
  ...(snapshot.membership?{membership:snapshot.membership}:{}),
  fingerprint:predictionDiagnosticFingerprint(record,freshness,film),prediction:predictionDiagnosticPrediction(record,snapshot.profile,freshness,film),
  index:predictionDiagnosticIndex(snapshot,recordId,record,film),retry:{...PREDICTION_DIAGNOSTIC_NO_RETRY},
 };
}
// A cursor of the retired stored-queue page (`pd1.`) is still accepted in shape, not refused as a malformed argument: the computed page answers `snapshot_changed` for it,
// and a page without the computed reader answers `unavailable` as for any request.
function predictionPendingCursorAccepted(cursor){
 return typeof cursor==='string'&&/^pd[12]\./.test(cursor)&&cursor.length<=500;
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
 return {atomic:false,status:'unavailable',cause:snapshot.queueStatus==='unavailable'?'queue_unavailable':'queue_not_recorded',filter:parsed.filter,items:[],nextCursor:null};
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
    return predictionPendingPage({queueStatus:'not_recorded'},query,now);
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

