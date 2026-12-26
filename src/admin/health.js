// Owner-only data health read: GET /api/admin/health. One request builds the health snapshot the pure evaluator
// (DataHealth, src/domain/data-health.js) expects from bounded reads and returns the evaluation,
// aggregated into groups the health page can list. The Films are the programme of the current published run, read live from the owning D1 facts
// (`AdminLiveReader`, ADR 0273 slice S6): no snapshot, pin or programme document. It also reads the view index, the taste profile, the prediction queue, the small Discovery records through
// the shared reader (AIR-598: one consistent snapshot of status, continuation, Workflow record and lease row, read only)
// and the canonical poster coverage from D1 (AIR-816, `CanonicalPosterRead`, src/admin/posters.js). It never lists the bucket, never takes a lease, never reads the resolution
// ledger, never writes, never starts work and never calls another service; a source it cannot read in a bounded
// way is passed as "not supplied" so the evaluator reports it as unknown instead of healthy.
const ADMIN_HEALTH_SAMPLE=10;
const ADMIN_HEALTH_UNBOUNDED={
 observations:'The unresolved observations live in the resolution ledger, which this read does not open; the limb inventory is their bounded view.',
 letterboxd:'The baseline import leaves per-chunk receipts under letterboxd/imports/<sha256>/ and no summary object; finding the latest one would list the bucket.',
};

function adminHealthIso(ms){return new Date(ms).toISOString();}
function adminHealthPresent(object){return object.present&&object.body&&typeof object.body==='object'?object.body:null;}
// The fingerprint and prediction envelopes of one programme film, derived from the view index with the same
// freshness rule every other reader uses. Without the index or the profile nothing is derived.
// `ownerKey` (the `film_id` route only) names the public key whose proved canonical owner the recovery adapter checks; the legacy route keeps its unkeyed fingerprint rule.
function adminHealthDimensions(storedId,film,index,freshness,ownerKey=undefined){
 const item=index[storedId];
 const fingerprintRecord=indexedFingerprintRecord(item);
 const fingerprint=!item?.fingerprintHash?{status:'missing',updatedAt:null}
  :fingerprintRecord&&freshness.fingerprintUsable(fingerprintRecord,film.genres,ownerKey)?{status:'current',updatedAt:null}
  :{status:'stale',updatedAt:null,failureReason:fingerprintRecord?.invalidatedAt?'invalidated':null};
 const generatedAt=typeof item?.prediction?.generatedAt==='string'?item.prediction.generatedAt:null;
 const prediction=!item?.prediction?{status:'missing',updatedAt:null}
  :freshness.indexed(item,ownerKey===undefined?film:{...film,id:ownerKey})?{status:'current',updatedAt:generatedAt}
  :{status:'stale',updatedAt:generatedAt};
 return {fingerprint,prediction};
}
// The prediction queue keyed by the record ids of the programme films, so the evaluator's membership test meets the
// same identifiers as the Film records. Catalog-only ids stay as stored.
function adminHealthQueue(raw,recordIdOf,observedAt){
 if(!raw||typeof raw!=='object')return raw===null?null:undefined;
 if(raw.computed===true)return {...raw,observedAt};
 const map=list=>Array.isArray(list)?list.map(id=>recordIdOf(String(id))):[];
 const retries={};
 for(const [id,entry] of Object.entries(raw.retries&&typeof raw.retries==='object'?raw.retries:{}))retries[recordIdOf(String(id))]=entry;
 return {programmeRunId:typeof raw.programmeRunId==='string'?raw.programmeRunId:null,hotPending:map(raw.hotPending),coldPending:map(raw.coldPending),pending:map(raw.pending),retries,lastCheckAt:raw.lastCheckAt??null,lastBatch:raw.lastBatch??null,refreshedAt:raw.refreshedAt??null,observedAt};
}
// AIR-598: the continuation of the shared Discovery read (the authoritative record, D1 at its authority) with that read's one classification attached, so the
// health model judges owed work and emptiness exactly as the footer, the Monitor, the Events report and the operational status do.
function adminHealthDiscovery(raw,observedAt,queue=null){
 if(!raw||typeof raw!=='object')return raw===null?null:undefined;
 const compact=queue&&typeof queue==='object'?{state:queue.state??null,reason:queue.reason??null,owed:queue.owed??null,eligible:queue.eligible??null,proof:queue.proof??null,provenAt:queue.provenAt??null}:null;
 return {stage:raw.stage??null,reason:raw.reason??null,at:raw.at??null,retryAt:raw.retryAt??null,nextCatchUpAt:raw.nextCatchUpAt??null,remainingChunks:raw.remainingChunks??null,programmeRunId:raw.programmeRunId??null,hopId:raw.hopId??null,observedAt,...(compact?{queue:compact}:{})};
}
// The canonical coverage as the evaluator's `posters` projection. An unreadable coverage carries no number, so the evaluator reports it as unknown.
function adminHealthPosters(coverage,observedAt){
 if(!coverage?.complete)return {observedAt};
 return {films:coverage.films,awaitingCore:coverage.awaitingCore,noPosterAtSource:coverage.noPosterAtSource,unproved:coverage.unproved,sample:[...coverage.sample.unproved,...coverage.sample.awaitingCore].map(item=>item.filmId),observedAt};
}
// The canonical poster of each programme film, by the Letterboxd id the programme carries. The programme document's own copy is not read: no surface shows it.
// Without a proved owner, or when the read failed, the film carries no `poster` field and is not observed.
async function adminHealthFilmPosters(env,storedIds,gaps){
 if(!gaps)return new Map();
 let read=null;
 try{read=await CanonicalPosterRead.readLetterboxdPosters(env,storedIds);}catch{read=null;}
 const out=new Map();
 for(const [lid,item] of read||[]){
  const gap=item.poster?null:gaps.get(item.filmId);
  if(item.poster)out.set(lid,{poster:item.poster});
  else if(gap)out.set(lid,{poster:null,posterGap:gap.kind});
 }
 return out;
}
function adminHealthBounds(current,value){
 if(!value)return current;
 const ms=Date.parse(value);
 if(!Number.isFinite(ms))return current;
 return {earliest:current.earliest===null||ms<current.earliest?ms:current.earliest,latest:current.latest===null||ms>current.latest?ms:current.latest};
}
function adminHealthBoundsIso(bounds){return {earliest:bounds.earliest===null?null:adminHealthIso(bounds.earliest),latest:bounds.latest===null?null:adminHealthIso(bounds.latest)};}
// Issues with one subsystem, category, reason, severity and action describe one kind of problem; the page lists the
// kinds with their counts and a bounded sample of subjects. The sorted issue order is kept, so the groups are ranked.
function adminHealthGroups(issues){
 const groups=new Map();
 for(const item of issues){
  const key=[item.subsystem,item.category,item.reason,item.severity,item.subject.kind,item.action.suggested,item.action.code,String(item.action.eligible),item.action.reason].join('|');
  let group=groups.get(key);
  if(!group){
   group={key,subsystem:item.subsystem,category:item.category,reason:item.reason,severity:item.severity,subjectKind:item.subject.kind,action:{...item.action},threshold:item.threshold??null,issues:0,affected:0,sample:[],evidence:{complete:0,partial:0,missing:0},missing:{},anomalies:{},freshness:{},progress:{},observedAt:{earliest:null,latest:null},lastProgressAt:{earliest:null,latest:null},retryAt:{earliest:null,latest:null},rules:{},ids:[]};
   groups.set(key,group);
  }
  group.issues++;
  group.affected+=item.affected?.count??0;
  if(group.sample.length<ADMIN_HEALTH_SAMPLE)group.sample.push(item.subject.id);
  if(group.ids.length<ADMIN_HEALTH_SAMPLE)group.ids.push(item.id);
  group.evidence[item.evidence.completeness]++;
  for(const name of item.evidence.missing||[])group.missing[name]=(group.missing[name]||0)+1;
  for(const name of item.evidence.anomalies||[])group.anomalies[name]=(group.anomalies[name]||0)+1;
  group.freshness[item.freshness.status]=(group.freshness[item.freshness.status]||0)+1;
  group.progress[item.progress.status]=(group.progress[item.progress.status]||0)+1;
  group.observedAt=adminHealthBounds(group.observedAt,item.observedAt);
  group.lastProgressAt=adminHealthBounds(group.lastProgressAt,item.lastProgressAt);
  group.retryAt=adminHealthBounds(group.retryAt,item.progress.retryAt);
  group.rules[item.provenance?.rule||'unknown']=(group.rules[item.provenance?.rule||'unknown']||0)+1;
 }
 return [...groups.values()].map(group=>({...group,observedAt:adminHealthBoundsIso(group.observedAt),lastProgressAt:adminHealthBoundsIso(group.lastProgressAt),retryAt:adminHealthBoundsIso(group.retryAt)}));
}
// A sample id of a film group is a record id; the card link needs the stored key of the same record (ADR 0273 S0, see
// limboLinks). `sampleKeys` is parallel to `sample`; a subject that is no programme record keeps its own id.
function adminHealthLinkKeys(groups,films){
 const stored=new Map(films.map(record=>[record.id,record.storedId]));
 return groups.map(group=>group.subjectKind==='film'?{...group,sampleKeys:group.sample.map(id=>stored.get(id)||id)}:group);
}
// The health Film record of one live Admin record. Identity is the domain rule over the trusted claims; a member without a Film is unresolved and nothing else is observed.
// The metadata age is not evaluated (D1 keeps no fetch time). A `needs_attention` enrichment state is a failed, terminal metadata dimension, as the `metadata-failed` queue reads it.
function adminHealthRecord(record,now){
 const proven=scheme=>record.state?null:record.externalIds?.find(item=>item.scheme===scheme&&item.trusted&&!item.conflicting)?.value??null;
 const film={id:record.id,storedId:record.storedId,filmId:record.state==='not_found'?null:record.filmId,identity:identityState({letterboxdId:proven('letterboxd'),tmdbId:proven('tmdb'),tmdbTvId:proven('tmdb_tv'),now})};
 if(record.filmId===null||record.state)return film;
 const stored=record.stored;
 const metadata=metadataState({present:!!stored,ageUnevaluated:true,peopleVersion:stored?.peopleVersion??(stored?.creditsPresent?1:null),synopsisPresent:stored?.synopsisPresent===true,failure:record.metadata.failed?'needs_attention':null,now});
 return {...film,externalIds:record.externalIds,metadata:record.metadata.failed?{...metadata,terminalReason:'needs_attention'}:metadata,...(record.localizationConflicts?{localizationConflicts:record.localizationConflicts}:{})};
}
async function adminHealthRoute(request,env,url){
 if(request.method!=='GET')return adminError('method_not_allowed',405);
 // There is no pin: a `pin` sent by an older page is ignored.
 let live;
 try{live=await AdminLiveReader.readAdminLiveProgramme(env,{kind:'film',health:true});}
 catch(error){const refused=adminStorageRefusal(error);if(refused)return refused;return adminError(error?.code==='programme_unavailable'?'programme_unavailable':'storage_unavailable',503);}
 const run=live.runId,bucket=env.BUCKET,reads=[],members=adminLiveDistinct(live.items);
 // AIR-921 (ADR 0245 P17e): at the `film_id` route the dimensions read the programme records' public keys through the view scope (shared identity proof, 0064 tables by canonical film.id) and the population
 // is the named canonical sets, not a legacy key count. The scope closes (identity, recovery, route) before any dimension is derived; movement is a 503, never a mixed answer.
 let viewScope=null;
 try{viewScope=typeof PredictionViewRead==='undefined'?null:await PredictionViewRead.select(env);}
 catch(error){return adminError('storage_unavailable',503);}
 const canonical=!!viewScope&&!viewScope.legacy;
 const read=async key=>{
  reads.push(key);
  if(key===ENRICHMENT_KEY+'view-index.json'&&canonical){
   const keys=[...new Set(members.map(record=>record.storedId))];
   const [answer,population]=await Promise.all([viewScope.read(keys,null),PredictionWiring.repositoryFor(env).readPopulation()]);
   const body={};
   for(const id of keys){const entry=answer.byKey[id]?.entry;if(entry)body[id]=entry;}
   return {present:true,body,version:'film_id:'+viewScope.token,etag:null,population};
  }
  // ADR 0183 / AIR-558: the view index is always derived from D1; the displayed version is the D1 token, not an ETag.
  if(key===ENRICHMENT_KEY+'view-index.json')return {present:true,body:await derivedViewIndex(env),version:await viewIndexD1Version(env),etag:null};
  if(key===predictionQueueKey&&typeof PredictionComputedDiagnostics!=='undefined'){
   const reader=PredictionComputedDiagnostics.readerFor(env);
   if(!reader){const error=new Error('prediction_computed_diagnostics_unavailable');error.code='prediction_computed_diagnostics_unavailable';throw error;}
   const programme=members.map(record=>({recordId:record.id,storedId:record.storedId}));
   return reader.operation({
    legacy:async()=>{
     if(typeof PredictionD1!=='undefined'&&PredictionD1.predictionMutableKey(key)){
      const routed=await PredictionD1.routeRead(env,key);
      if(routed.handled)return {present:routed.value!=null,body:routed.value,etag:null};
     }
     return adminReadObject(bucket,key,null);
    },
    filmId:async()=>({present:true,body:await reader.healthOverlay(programme),etag:null,computed:true}),
   });
  }
  if(typeof PredictionD1!=='undefined'&&PredictionD1.predictionMutableKey(key)){
   const routed=await PredictionD1.routeRead(env,key);
   if(routed.handled)return {present:routed.value!=null,body:routed.value,etag:null};
  }
  return adminReadObject(bucket,key,null);
 };
 // Every read settles before the answer, so a failed read never leaves another one half-open in the background.
 // AIR-598: the Discovery continuation comes from the shared bounded reader (`readDiscoveryQueue`: one consistent snapshot of the small Discovery records, D1 at its
 // authority, never the ledger), not from the R2 object, which is frozen once Discovery is D1-authoritative. It never throws; an unreadable source is unknown.
 const readDiscovery=async()=>{reads.push('discovery_records');const result=await readDiscoveryQueue(env);const body=result.evidence?.records?.continuation??null;return {present:!!body,body,queue:result.queue,source:result.evidence?.source??null};};
 // AIR-816: the coverage never throws; an unreadable one is `complete:false` and becomes an unknown subsystem, not a failed page.
 const readPosters=async()=>{reads.push('film_metadata');const {coverage,gaps}=await adminPosterCoverage(env);return {coverage,films:await adminHealthFilmPosters(env,members.map(record=>record.storedId),gaps)};};
 const settled=await Promise.allSettled([read(ENRICHMENT_KEY+'view-index.json'),read(profileKey),read(predictionQueueKey),readDiscovery(),readPosters()]);
 if(settled.some(item=>item.status==='rejected'))return adminError('storage_unavailable',503);
 const [viewIndex,profile,queue,continuation,posters]=settled.map(item=>item.value);
 const nowMs=Date.now(),now=adminHealthIso(nowMs);
 const index=adminHealthPresent(viewIndex),profileBody=adminHealthPresent(profile);
 let freshness=null;
 if(index&&profileBody){try{freshness=canonical?await predictionFreshnessWith(await viewScope.recovery(),profileBody):await predictionFreshness(env,profileBody);}catch{freshness=null;}}
 if(viewScope){try{await viewScope.still();}catch{return adminError('storage_unavailable',503);}}
 const recordIdByStored=new Map(members.map(record=>[record.storedId,record.id]));
 const recordIdOf=id=>recordIdByStored.get(id)??id;
 const films=members.map(record=>{
  const dimensions=freshness&&record.filmId!==null&&!record.state?adminHealthDimensions(record.storedId,{id:record.storedId,genres:record.stored?.genres},index,freshness,canonical?record.storedId:undefined):{};
  return {...adminHealthRecord(record,now),programmeRunId:run,observedAt:now,...(posters.films.get(record.storedId)||{}),...dimensions};
 });
 const published={programmeRunId:run,phase:'published',publishedAt:live.publishedAt,observedAt:now};
 const input={
  now,coverage:{films:'complete'},metadataAge:'unevaluated',published,films,
  predictionQueue:adminHealthQueue(queue.present?queue.body:null,recordIdOf,now),
  discovery:adminHealthDiscovery(continuation.present?continuation.body:null,now,continuation.queue),
  posters:adminHealthPosters(posters.coverage,now),
 };
 const result=DataHealth.evaluateDataHealth(input);
 if(result.error)return adminError('health_unavailable',503);
 const subsystems={...result.subsystems};
 // The fingerprint and prediction dimensions are derived from the view index and the profile. Without either the
 // films carry no such envelope, so the subsystems are unknown, not clear.
 if(!freshness)for(const name of ['fingerprint','prediction'])subsystems[name]={...subsystems[name],evidence:index===null||profileBody===null?'object_missing':'not_supplied',status:'unknown',derived:'view_index'};
 // The `film_id` route reads no queue census on a page load, so the queue as a whole is unknown, never clear.
 const censusSkipped=queue.present&&queue.body?.census==='not_read';
 if(censusSkipped)subsystems.prediction_queue={...subsystems.prediction_queue,evidence:'not_supplied',status:'unknown'};
 // A fact domain the live read could not answer is unknown, never clear (the records then carry nothing about it).
 for(const [code,name] of [['localization-conflict','localization'],['metadata-failed','metadata']])if(live.unavailable[code])subsystems[name]={...subsystems[name],evidence:'unreadable',status:'unknown'};
 const groups=adminHealthLinkKeys(adminHealthGroups(result.issues),films);
 const whole=result.issues.filter(item=>item.subject.kind!=='film'&&item.subject.kind!=='observation');
 return json({
  filmRead:{runId:run,readAt:live.readAt},catalogPosters:posters.coverage,
  health:{schemaVersion:result.schemaVersion,now:result.now,clock:result.clock,published:result.published,scope:{programmeRunId:result.scope.programmeRunId,coverage:result.scope.coverage,sources:result.scope.sources,subjects:{films:result.scope.subjects.films.length,observations:result.scope.subjects.observations.length}},subsystems,counts:result.counts,thresholds:result.thresholds,groups,issues:whole},
  sources:{
   published:{key:'published_epg_authority',evidence:'observed',observedAt:now},
   films:{key:'published_epg_member',evidence:'observed',count:films.length,coverage:'complete',observedAt:now},
   viewIndex:{key:ENRICHMENT_KEY+'view-index.json',evidence:index?'observed':'object_missing',present:!!index,entries:viewIndex.population?viewIndex.population.pointers:index?Object.keys(index).length:0,version:viewIndex.version,...(viewIndex.population?{population:viewIndex.population}:{}),observedAt:now},
   profile:{key:profileKey,evidence:profileBody?'observed':'object_missing',present:!!profileBody,version:profileBody?.version??null,observedAt:now},
   predictionQueue:{key:censusSkipped?'computed_queue':predictionQueueKey,evidence:censusSkipped?'not_supplied':queue.present?'observed':'object_missing',...(censusSkipped?{reason:'census_not_read_on_page_load'}:{}),present:queue.present,refreshedAt:queue.present?queue.body?.refreshedAt??null:null,observedAt:now},
   discovery:{key:'discovery_records',source:continuation.source,evidence:continuation.present?'observed':'object_missing',present:continuation.present,queue:continuation.queue?{state:continuation.queue.state,reason:continuation.queue.reason}:null,observedAt:now},
   posters:{key:'film_metadata',evidence:posters.coverage?.complete?'observed':'unreadable',...(posters.coverage?.complete?{}:{reason:posters.coverage?.problems[0]??'module_unavailable'}),films:posters.coverage?.films??null,observedAt:now},
   observations:{evidence:'not_supplied',reason:ADMIN_HEALTH_UNBOUNDED.observations},
   letterboxd:{evidence:'not_supplied',reason:ADMIN_HEALTH_UNBOUNDED.letterboxd},
  },
  reads:['published_epg_authority','published_epg_member','film_facts',...reads],
 });
}
