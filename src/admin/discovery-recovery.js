// Owner-only recovery of one discovery observation behind the existing Cloudflare Access application.
//   GET  /api/admin/discovery-recovery?key=<observation key>[&pin=]   read-only assessment and action preview
//   POST /api/admin/discovery-recovery/confirm                          server-issued confirmation of one exact scope
//   POST /api/admin/discovery-recovery/reconsider                       the guarded write discovery_reconsider@1
//   GET  /api/admin/discovery-recovery/receipt?idempotencyKey=<key>     the stored reconsider record and its receipt
//   POST /api/admin/discovery-recovery/identity-confirm                 confirmation of one assign or reject
//   POST /api/admin/discovery-recovery/identity-correct                 the guarded write discovery_identity_correct@1
//   An assign of a movie that is not in the catalogue adds it on the browser routes, and `added-film-remove` undoes that (ADR 0313, src/admin/limb-add-film.js).
//   GET  /api/admin/discovery-recovery/identity-receipt?idempotencyKey= the stored identity record and its receipt
//   GET  /api/admin/discovery-recovery/revoke-preview?key=&requestId=   ADR 0178: read-only preview of revoking one saved correction
//   POST /api/admin/discovery-recovery/revoke-confirm, revoke-execute    ADR 0178: the guarded write discovery_identity_revoke@1
// Every read of the observation comes from the generation-scoped observation index (src/domain/discovery-observation-index.js),
// never from the discovery ledger or the body of the resolution map; the GET routes get a bucket that has nothing but `get`
// and `head`, so they cannot write, list or delete. Nothing here calls TMDB, runs a chunk, starts a series or dispatches
// work. Two writes share that lease: discovery_reconsider lifts one terminal fence, and discovery_identity_correct
// assigns or rejects one movie id on one current decision. Each compare-and-swaps the resolution map on its etag and
// the decision's own digest. Neither calls TMDB nor starts a chunk.
// Contracts: docs/reference/api/admin.md (routes), docs/reference/api/admin-actions.md (the action),
// docs/reference/domain/discovery-recovery.md (the assessment).
const DR_RESOLUTION_KEY='epg/discovery-resolution.json',DR_STATUS_KEY='epg/discovery-status.json',DR_CONTINUATION_KEY='epg/resolver-continuation.json';
const DR_ACTION_PREFIX='admin/actions/discovery_reconsider/v1/';
const DI_ACTION_PREFIX='admin/actions/discovery_identity_correct/v1/';
const DI_CATALOG_KEY='epg/discovered-films.json';
const DR_PIN=/^D1\.[0-9a-f]{32}$/,DR_IDEMPOTENCY=/^[A-Za-z0-9_-]{16,80}$/,DR_BODY_MAX=16384;
const DR_CAPABILITY=AdminActions.defineCapability({
 id:'discovery_reconsider',version:1,title:'Reconsider one terminal discovery observation',
 subjectKinds:['observation'],healthActionCode:'discovery_reconsider',
 budget:{maxRecords:1,maxWritesPerRecord:1,externalCallsPerRecord:0},retry:{maxAttempts:1,backoffMs:0},
 compensation:{kind:'manual',guidance:'No automatic undo. The action record keeps the before-image of the decision; the next ordinary uncertain outcome on the same evidence makes the observation terminal again.'},
 confirmTtlMs:10*60000,
});
const DI_CAPABILITY=AdminActions.defineCapability({
 id:'discovery_identity_correct',version:1,title:'Correct the identity of one discovery observation',
 subjectKinds:['observation'],healthActionCode:'discovery_identity_correct',
 budget:{maxRecords:1,maxWritesPerRecord:1,externalCallsPerRecord:0},retry:{maxAttempts:1,backoffMs:0},
 compensation:{kind:'manual',guidance:'No automatic undo. The action record keeps the before-image of the one decision. Restoring it is a separate owner-approved write. A rejection blocks only that movie id on this observation.'},
 confirmTtlMs:10*60000,
});
const DV_CAPABILITY=AdminActions.defineCapability({
 id:'discovery_identity_revoke',version:1,title:'Revoke one saved identity correction of one discovery observation',
 subjectKinds:['observation'],healthActionCode:'discovery_identity_revoke',
 budget:{maxRecords:1,maxWritesPerRecord:1,externalCallsPerRecord:0},retry:{maxAttempts:1,backoffMs:0},
 compensation:{kind:'manual',guidance:'No automatic undo and no replay of a before-image. The revoke removes only the effect of the one original action. Undoing it is a new owner action. History and intents are never rewritten.'},
 confirmTtlMs:10*60000,
});
const PE_CAPABILITY=AdminActions.defineCapability({
 id:'catalog_policy_exclude',version:1,title:'Exclude one Documentary or concert-recording Film from Discovery admission',
 subjectKinds:['film'],healthActionCode:'catalog_policy_exclude',
 budget:{maxRecords:12,maxWritesPerRecord:3,externalCallsPerRecord:0},retry:{maxAttempts:1,backoffMs:0},
 compensation:{kind:'manual',guidance:'No automatic undo. The action record names the superseded admission and rejected observation keys. Restoring them is a separate owner-approved write. Ratings, fingerprints and immutable predictions are not deleted.'},
 confirmTtlMs:10*60000,
});
const DR_REGISTRY=AdminActions.createRegistry([DR_CAPABILITY,DI_CAPABILITY,DV_CAPABILITY,PE_CAPABILITY]);
const PE_ACTION_PREFIX='admin/actions/catalog_policy_exclude/v1/';
const PE_FILM_ID=/^tmdb_[1-9]\d{0,11}$/;

// A bucket with `get` and `head` only. Every key it serves is recorded with the version it showed, except the resolver
// lease: the lease is judged on its own (a live writer refuses the action), and the executor's own lease must not make
// the pin it compares stale.
function drReadOnly(bucket){
 const versions=new Map();
 const note=(key,version)=>{if(key===DISCOVERY_LEASE_KEY)return;const prior=versions.get(key);versions.set(key,prior==null||prior===version?version:prior+'|'+version);};
 return {versions,bucket:{
  async get(key){let object;try{object=await bucket.get(key);}catch(error){note(key,'unavailable');throw error;}note(key,object?String(object.etag??'present'):'absent');return object;},
  async head(key){let object;try{object=await bucket.head(key);}catch(error){note(key,'unavailable');throw error;}note(key,object?String(object.etag??'present'):'absent');return object;},
 }};
}
async function drStored(env,key,bucket){
 if(env&&typeof DiscoveryAuthority!=='undefined'&&DiscoveryAuthority.ownsKey(key)){
  const routed=await DiscoveryAuthority.routeRead(env,key);
  if(routed.handled)return {status:routed.value==null?'not_recorded':'recorded',value:routed.value??null,etag:null};
 }
 return drJson(bucket,key);
}
async function drJson(bucket,key){
 try{const object=await bucket.get(key);return object?{status:'recorded',value:await object.json(),etag:object.etag??null}:{status:'not_recorded',value:null,etag:null};}
 catch{return {status:'unavailable',value:undefined,etag:null};}
}
async function drPin(versions){
 const tuple=[...versions.entries()].sort(([left],[right])=>left.localeCompare(right,'en'));
 return 'D1.'+(await adminDigest(JSON.stringify(tuple))).slice(0,32);
}

// The published-EPG authority, when a D1 binding exists. No binding keeps today's R2 fence. Schema older than the
// published-EPG tables, or mode `r2`, also keeps it. Mode `d1`, a version that requires those tables and does not have
// them, or a marker that cannot be read, is unsupported: the caller writes nothing and does not trust a lagging R2 mirror.
const DI_PUBLISHED_EPG_TABLES=['published_epg_authority','published_epg_cas','published_epg_generation','published_epg_document','published_epg_member','published_epg_show','published_epg_stage','published_epg_stage_chunk','published_epg_stage_row'];
async function identityPublishedEpgSupport(env){
 if(typeof DiscoveryAuthority!=='undefined'){
  let discovery;
  try{discovery=await DiscoveryAuthority.readAuthority(env);}catch{return {supported:false,mode:null};}
  if(discovery.ready)return {supported:true,mode:'d1',discoveryAuthority:'d1',programmeRunId:discovery.programmeRunId??null};
 }
 const db=env?.DB;
 if(!db||typeof db.prepare!=='function')return {supported:true,mode:'r2'};
 const one=async sql=>{const row=await db.prepare(sql).bind().first();return row??null;};
 let version;
 try{version=(await one('SELECT version FROM schema_contract WHERE id=1'))?.version??null;}
 catch(error){
  if(/no such table/i.test(String(error?.message||error)))return {supported:true,mode:'r2'};
  return {supported:false,mode:null};
 }
 let names;
 try{
  const listed=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'published_epg%'").bind().all();
  const rows=Array.isArray(listed)?listed:listed?.results;
  names=Array.isArray(rows)?rows.map(row=>row?.name).filter(name=>typeof name==='string'):[];
 }catch{return {supported:false,mode:null};}
 const tables=DI_PUBLISHED_EPG_TABLES.every(name=>names.includes(name));
 if(!tables)return Number(version)>=8?{supported:false,mode:null}:{supported:true,mode:'r2'};
 if(!(Number(version)>=6))return {supported:true,mode:'r2'};
 let row;
 try{row=await one('SELECT mode, programme_run_id AS programmeRunId, mirror_programme_run_id AS mirrorProgrammeRunId FROM published_epg_authority WHERE id=1');}
 catch{return {supported:false,mode:null};}
 if(!row||(row.mode!=='r2'&&row.mode!=='d1'))return {supported:false,mode:null};
 if(row.mode==='d1')return {supported:false,mode:'d1',programmeRunId:row.programmeRunId??null,mirrorProgrammeRunId:row.mirrorProgrammeRunId??null};
 return {supported:true,mode:'r2'};
}

// One generation-scoped observation index as a reader sees it now. With `key`, only the shard that can hold that key
// is read; without it, every shard that has records. The resolution map and the generation ledger are compared by `head`.
async function readScopedObservationIndex(bucket,run,generation,scope,manifestKey,shardKey,options={}){
 const base={programmeRunId:run,manifest:null,manifestEtag:null,records:[],reasons:[],generation,indexScope:scope};
 const object=await bucket.get(manifestKey(run));
 const manifestEtag=object?String(object.etag??''):null;
 const cached=options.key===undefined&&options.cached&&options.cached.indexScope===scope&&options.cached.manifestEtag&&options.cached.manifestEtag===manifestEtag&&options.cached.manifest?.programmeRunId===run?options.cached:null;
 let manifest,records;
 if(cached){await adminDiscardBody(object);manifest=cached.manifest;records=cached.records;}
 else{
  const read=DiscoveryIndex.readObservationIndexManifest(object?await object.json():null,run,scope);
  if(!read.ok)return {...base,manifestEtag,state:read.state};
  manifest=read.manifest;
  records=[];
  const wanted=options.key!==undefined?[DiscoveryIndex.observationShard(options.key)]:manifest.shards.map((shard,index)=>shard.items>0?index:null).filter(index=>index!==null);
  for(const index of wanted){
   const shardObject=await bucket.get(shardKey(run,index));
   const shard=DiscoveryIndex.readObservationIndexShard(shardObject?await shardObject.json():null,manifest,index);
   if(!shard.ok)return {...base,manifest,manifestEtag,state:shard.state};
   records.push(...shard.items);
  }
 }
 const [resolution,ledger]=await Promise.all([bucket.head(DR_RESOLUTION_KEY),bucket.head(epgGenerationKey(run,'discovery-latest.json'))]);
 const freshness=DiscoveryIndex.observationIndexFreshness(manifest,{programmeRunId:run,resolutionEtag:resolution?.etag??null,ledgerEtag:ledger?.etag??null});
 return {...base,manifest,manifestEtag,records,state:freshness.state,reasons:freshness.reasons,resolutionEtag:resolution?.etag??null};
}
// The unresolved index, and, for one key that is not in it, the verified index of the same generation. When published
// EPG is open on D1, that generation comes from PublishedEpg.currentGeneration; otherwise it is the R2 pointer. A list
// read does not open the verified index. A keyed read never parses the ledger or the resolution map.
async function discoveryIndexRead(bucket,options={}){
 if(options.env&&typeof DiscoveryAuthority!=='undefined'){
  const unresolved=await DiscoveryAuthority.readObservationIndex(options.env,{key:options.key});
  if(unresolved.handled){
   if(options.key===undefined||unresolved.index.records.some(item=>item.key===options.key)||!['fresh','stale','missing','malformed','unavailable'].includes(unresolved.index.state))return unresolved.index;
   const verified=await DiscoveryAuthority.readObservationIndex(options.env,{key:options.key,scope:'current_verified'});
   if(verified.index?.records?.some(item=>item.key===options.key))return verified.index;
   return unresolved.index;
  }
 }
 let run=null,generation=null,authoritative=false;
 if(options.env&&typeof PublishedEpg!=='undefined'&&typeof PublishedEpg.currentGeneration==='function'){
  const live=await PublishedEpg.currentGeneration(options.env);
  if(live){authoritative=true;generation=live;run=live.phase==='published'&&typeof live.programmeRunId==='string'&&live.programmeRunId?live.programmeRunId:null;}
 }
 if(!authoritative){
  const pointer=await bucket.get(EPG_GENERATION_KEY);
  generation=pointer?await pointer.json():null;
  run=generation?.phase==='published'&&typeof generation.programmeRunId==='string'&&generation.programmeRunId?generation.programmeRunId:null;
 }
 const base={programmeRunId:run,manifest:null,manifestEtag:null,records:[],reasons:[],generation:generation&&typeof generation==='object'?generation:null,indexScope:DiscoveryIndex.OBSERVATION_INDEX_SCOPE};
 if(!run)return {...base,state:'unavailable',reasons:['no_published_generation']};
 const unresolved=await readScopedObservationIndex(bucket,run,generation&&typeof generation==='object'?generation:null,DiscoveryIndex.OBSERVATION_INDEX_SCOPE,DiscoveryIndex.observationIndexManifestKey,DiscoveryIndex.observationIndexShardKey,options);
 if(options.key===undefined||unresolved.records.some(item=>item.key===options.key)||!['fresh','stale','missing'].includes(unresolved.state))return unresolved;
 const verified=await readScopedObservationIndex(bucket,run,generation&&typeof generation==='object'?generation:null,DiscoveryIndex.OBSERVATION_VERIFIED_SCOPE,DiscoveryIndex.observationVerifiedManifestKey,DiscoveryIndex.observationVerifiedShardKey,{key:options.key});
 if(verified.state==='missing')return unresolved;
 if(verified.records.some(item=>item.key===options.key))return verified;
 if(verified.state==='fresh'&&verified.manifest?.coverage?.complete===true)return unresolved;
 return {...verified,records:[]};
}
function drIndexView(index){
 const manifest=index.manifest;
 return {state:index.state,reasons:index.reasons,programmeRunId:index.programmeRunId,writtenAt:manifest?.writtenAt??null,writer:manifest?.writer?.kind??null,coverage:manifest?.coverage??null,counts:manifest?.counts??null};
}

// The inventory already loaded these records and these three coordination objects. The same gates as one recovery read,
// with no further request. Reconsider wins when both gates are available. A film is never passed here. An unreadable
// continuation, status, lease or published-EPG marker is not a completed check. Mode `d1` is a completed check that
// refuses reconsider: Discovery still writes R2, and this read does not offer that write.
function observationOwnerAction(record,index,coordination,nowIso,nowMs){
 const continuation=coordination?.continuation,status=coordination?.status,lease=coordination?.lease,publishedEpg=coordination?.publishedEpg;
 const mode=publishedEpg?.mode;
 if(continuation?.status==='unavailable'||status?.status==='unavailable'||lease?.status==='unavailable'||(mode!=='r2'&&mode!=='d1'))return {now:false,checked:false,capability:null,reason:'not_checked'};
 const leaseValue=lease?.value;
 const health=continuation?.status==='recorded'&&leaseValue!==undefined?healthSummary(continuationHealth(continuation.value,leaseValue,status?.value,nowMs,index.programmeRunId)):null;
 const assessment=DiscoveryRecovery.assessObservationRecovery({
  now:nowIso,target:{key:record.key},published:{programmeRunId:index.programmeRunId},
  observation:DiscoveryIndex.observationAssessmentInput(record,screenedNonfilmReason(record,record.decision)),
  decision:record.decision,
  series:{record:continuation?.value,health,lease:leaseValue},
  index:{state:index.state},throttle:{retryAt:typeof status?.value?.retryAt==='string'?status.value.retryAt:null},
 });
 const identity=DiscoveryIdentity.identityOffer({
  record,index:{state:index.state,complete:index.manifest?.coverage?.complete===true,scope:index.indexScope||index.manifest?.coverage?.scope||null},
  generation:index.generation,series:assessment&&!assessment.error?assessment.series:null,publishedEpg,
 });
 if(assessment&&!assessment.error&&assessment.execute?.available===true){
  if(publishedEpg.supported===false&&mode==='d1')return {now:false,checked:true,capability:null,reason:'unknown_authority'};
  return {now:true,checked:true,capability:'discovery_reconsider',reason:'eligible'};
 }
 if(identity?.available===true)return {now:true,checked:true,capability:'discovery_identity',reason:'eligible'};
 return {now:false,checked:true,capability:null,reason:assessment?.execute?.reason||identity?.reason||'not_confirmed'};
}
// The index of each named key. D1 answers all keys by one keyed read (plus one verified read for the keys that are not unresolved); any answer that is
// not plainly fresh, and the R2 index, is read key by key, so one bad record never speaks for the others.
async function discoveryIndexReadMany(bucket,keys,env){
 const out=new Map(),has=(index,key)=>index.records.some(item=>item.key===key);
 if(keys.length>1&&env&&typeof DiscoveryAuthority!=='undefined'){
  const unresolved=await DiscoveryAuthority.readObservationIndex(env,{keys});
  if(unresolved.handled&&unresolved.index.state==='fresh'){
   const rest=keys.filter(key=>!has(unresolved.index,key));
   const verified=rest.length?await DiscoveryAuthority.readObservationIndex(env,{keys:rest,scope:'current_verified'}):null;
   if(!verified||verified.index.state==='fresh'){
    for(const key of keys)out.set(key,!has(unresolved.index,key)&&verified&&has(verified.index,key)?verified.index:unresolved.index);
    return out;
   }
  }
 }
 for(const key of keys)out.set(key,await discoveryIndexRead(bucket,{key,env}));
 return out;
}
// One observation judged now, from the index and the small coordination objects. `ownLeaseId` is the lease the executor
// holds: it is not another writer.
async function drObserve(bucket,versions,key,nowMs,ownLeaseId=null,env=null){
 return (await drObserveMany(bucket,versions,[key],nowMs,ownLeaseId,env)).get(key);
}
// The coordination objects and the published-EPG support are one read for all keys.
async function drObserveMany(bucket,versions,keys,nowMs,ownLeaseId=null,env=null){
 const indexes=await discoveryIndexReadMany(bucket,keys,env);
 const [continuation,status,lease]=await Promise.all([drStored(env,DR_CONTINUATION_KEY,bucket),drStored(env,DR_STATUS_KEY,bucket),drStored(env,DISCOVERY_LEASE_KEY,bucket)]);
 const leaseValue=lease.status==='unavailable'?undefined:ownLeaseId&&lease.value?.id===ownLeaseId?null:lease.value;
 const now=new Date(nowMs).toISOString();
 const publishedEpg=await identityPublishedEpgSupport(env),out=new Map();
 for(const key of keys){
 const index=indexes.get(key),run=index.programmeRunId;
 const record=index.records.find(item=>item.key===key)||null;
 let assessment=null;
 if(record){
  const health=continuation.status==='recorded'&&leaseValue!==undefined?healthSummary(continuationHealth(continuation.value,leaseValue,status.value,nowMs,run)):null;
  assessment=DiscoveryRecovery.assessObservationRecovery({
   now,target:{key},published:{programmeRunId:run},
   observation:DiscoveryIndex.observationAssessmentInput(record,screenedNonfilmReason(record,record.decision)),
   decision:record.decision,
   series:{record:continuation.status==='unavailable'?undefined:continuation.value,health,lease:leaseValue},
   index:{state:index.state},throttle:{retryAt:typeof status.value?.retryAt==='string'?status.value.retryAt:null},
  });
 }
 const pin=await drPin(versions);
 const issues=assessment&&!assessment.error?[DiscoveryRecovery.reconsiderIssue(assessment)]:[];
 const preview=AdminActions.previewAction(DR_REGISTRY,{capability:DR_CAPABILITY.id,version:DR_CAPABILITY.version,subject:{kind:'observation',id:key},pin,ids:[key]},{pin,now,records:record?[{id:key,version:record.decisionHash}]:[],issues});
 const identity=DiscoveryIdentity.identityOffer({record,index:{state:index.state,complete:index.manifest?.coverage?.complete===true,scope:index.indexScope||index.manifest?.coverage?.scope||null},generation:index.generation,series:assessment&&!assessment.error?assessment.series:null,publishedEpg});
 out.set(key,{pin,now,index,record,assessment,preview,identity,lease,continuation,status});
 }
 return out;
}
function drObservationView(record){
 if(!record)return null;
 return {key:record.key,title:record.title,normalizedTitle:record.normalizedTitle,year:record.year,durations:record.durations,shows:record.shows,seenInLatestSnapshot:record.seenInLatestSnapshot,lastSeenAt:record.lastSeenAt,lastAiring:record.lastAiring,confirmedTmdbId:record.confirmedTmdbId,decision:record.decision,decisionHash:record.decisionHash};
}
function drPreviewView(preview,assessment){
 return {
  capability:DR_CAPABILITY.id,version:DR_CAPABILITY.version,status:preview.status,reason:preview.reason,
  gate:assessment?.execute??null,scopeFingerprint:preview.scopeFingerprint??null,
  affected:preview.affected||[],excluded:preview.excluded||[],budget:preview.budget??null,
  confirmTtlMs:preview.confirmTtlMs??DR_CAPABILITY.confirmTtlMs,compensation:DR_CAPABILITY.compensation,atomic:false,
  cost:{tmdbCalls:0,chunksStarted:0,writes:{resolutionMap:1,actionRecord:3,observationIndex:2}},
 };
}
function drKey(value){return typeof value==='string'&&DiscoveryIndex.observationKeyValid(value)?value:null;}

async function adminDiscoveryRecoveryRoute(request,env,url){
 if(request.method!=='GET')return adminError('method_not_allowed',405);
 const key=drKey(url.searchParams.get('key'));
 if(!key)return adminError('invalid_key',400);
 let pin=null;
 if(url.searchParams.has('pin')){pin=url.searchParams.get('pin');if(!DR_PIN.test(pin))return adminError('invalid_pin',400);}
 const {bucket,versions}=drReadOnly(env.BUCKET);
 let observed;
 try{observed=await drObserve(bucket,versions,key,Date.now(),null,env);}
 catch{return adminError('storage_unavailable',503);}
 if(pin&&pin!==observed.pin)return json({error:'stale_pin',pin:observed.pin},409);
 // ADR 0178 / AIR-132: a read-only entry to the revoke page, offered only for a saved owner action the history proves.
 let revoke=null;
 const savedAction=observed.record?.decision?.ownerIdentity;
 if(savedAction&&typeof savedAction.requestId==='string'&&DR_IDEMPOTENCY.test(savedAction.requestId)&&await dvGate(env)){
  revoke={requestId:savedAction.requestId,effect:savedAction.effect,tmdbId:savedAction.tmdbId,available:false,reason:'unavailable'};
  try{const proof=await dvEvidence(env,key,savedAction.requestId);revoke.available=proof.provenance.ok===true;revoke.reason=proof.provenance.reason;}catch{}
 }
 return json({
  pin:observed.pin,evaluatedAt:observed.now,atomic:false,target:{key},revoke,
  index:drIndexView(observed.index),indexed:!!observed.record,
  observation:drObservationView(observed.record),
  assessment:observed.assessment,
  identity:observed.identity,
  action:drPreviewView(observed.preview,observed.assessment),
  coordination:{lease:observed.lease.status,continuation:observed.continuation.status,status:observed.status.status},
  sources:[...versions.keys()].sort((left,right)=>left.localeCompare(right,'en')),
 });
}

// The write routes accept only a same-origin JSON request that passed the Worker's Cloudflare Access application (the
// edge adds the Access assertion to every request it lets through) and names the action in a custom header, which no
// cross-site form can send. The Worker does not verify the assertion's signature here: the Access application in front
// of the whole Worker is the authority, as for every other owner route.
function drPrincipal(request,url){
 const assertion=request.headers.get('Cf-Access-Jwt-Assertion');
 const type=(request.headers.get('Content-Type')||'').split(';')[0].trim().toLowerCase();
 return {owner:typeof assertion==='string'&&assertion.length>0&&assertion.length<=8192&&request.headers.get('Origin')===url.origin&&request.headers.get('X-IPTV-Admin-Action')==='discovery_reconsider'&&type==='application/json'};
}
async function drBody(request){
 let text;
 try{text=await request.text();}catch{return null;}
 if(!text||text.length>DR_BODY_MAX)return null;
 try{const body=JSON.parse(text);return body&&typeof body==='object'&&!Array.isArray(body)?body:null;}catch{return null;}
}
function drActionKey(idempotencyKey){return DR_ACTION_PREFIX+idempotencyKey+'.json';}
async function drActionRead(env,idempotencyKey){
 const object=await env.BUCKET.get(drActionKey(idempotencyKey));
 return object?{record:await object.json(),etag:object.etag}:{record:null,etag:null};
}
async function drActionWrite(env,idempotencyKey,record,etag){
 return await env.BUCKET.put(drActionKey(idempotencyKey),JSON.stringify(record),{httpMetadata:{contentType:'application/json'},onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'}});
}
// A lease the resolver itself would have written. Anything else is not taken over: who holds the resolver is unknown.
function drLeaseReadable(value){
 return !!value&&typeof value==='object'&&!Array.isArray(value)&&typeof value.id==='string'&&value.id.length>0&&typeof value.expiresAt==='number'&&Number.isFinite(value.expiresAt)&&value.expiresAt>=0;
}
function drRefused(refusal,status,extra={}){return json({error:refusal,refusal,...extra},status);}
// The 503 of a failed owner write keeps its answer closed; the Worker log names the failure: the action, the error codes and the first messages of its cause chain (D1 and
// invariant texts, bounded), never the request, a key, a title or a header.
function drFailed(action,error){
 const chain=[];
 for(let item=error;item&&chain.length<3;item=item.cause)chain.push({code:typeof item.code==='string'?item.code:null,message:String(item.message??item).slice(0,200)});
 console.log(JSON.stringify({event:'discovery_recovery_failed',action,chain}));
 return drRefused('storage_unavailable',503);
}

// Each write is split in two: the browser route checks (Access assertion, Origin, action header) and a `*Apply(env,body)` writer that the MCP admin actions call after the Worker verified the owner.
async function drConfirm(request,env,url){
 if(!drPrincipal(request,url).owner)return drRefused('access_denied',403);
 return drConfirmApply(env,await drBody(request));
}
async function drConfirmApply(env,body){
 if(!body)return drRefused('invalid_request',400);
 const key=drKey(body.key);
 if(!key||typeof body.pin!=='string'||!DR_PIN.test(body.pin)||typeof body.idempotencyKey!=='string'||!DR_IDEMPOTENCY.test(body.idempotencyKey))return drRefused('invalid_request',400);
 if(body.accepted!==true)return drRefused('confirmation_missing',400);
 const {bucket,versions}=drReadOnly(env.BUCKET);
 const observed=await drObserve(bucket,versions,key,Date.now(),null,env);
 if(observed.pin!==body.pin)return drRefused('stale_pin',409,{pin:observed.pin});
 if(observed.preview.status!=='eligible')return drRefused('not_eligible',409,{pin:observed.pin,reason:observed.assessment?.execute?.reason??observed.preview.reason});
 const issued=AdminActions.confirmAction(observed.preview,{now:observed.now,idempotencyKey:body.idempotencyKey,accepted:true});
 if(issued.error)return drRefused(issued.error,409);
 const record={schemaVersion:1,kind:'discovery_reconsider_action',idempotencyKey:body.idempotencyKey,state:'approved',issued,createdAt:observed.now,startedAt:null,finishedAt:null,
  provenance:{actor:'owner',authority:'cloudflare_access',programmeRunId:observed.index.programmeRunId,manifestEtag:observed.index.manifestEtag,observationKey:key},
  beforeImage:null,afterImage:null,receipt:null,index:null};
 if(typeof DiscoveryAuthority!=='undefined'){
  const gate=await DiscoveryAuthority.readAuthority(env);
  if(gate.ready){
   const intent=await DiscoveryAuthority.putIntent(env,{idempotencyKey:body.idempotencyKey,kind:'reconsider',observationKey:key,issued,expectedHash:observed.record?.decisionHash??null,expiresAt:Date.parse(issued.expiresAt)});
   if(!intent.saved)return drRefused('idempotency_conflict',409);
   return json({confirmation:issued,preview:drPreviewView(observed.preview,observed.assessment)});
  }
 }
 const saved=await drActionWrite(env,body.idempotencyKey,record,null);
 if(saved===null)return drRefused('idempotency_conflict',409);
 return json({confirmation:issued,preview:drPreviewView(observed.preview,observed.assessment)});
}

// Refreshes the one index record the action changed, then the manifest, each behind the fence and each a compare-and-swap.
// Best effort: when it does not land, the manifest still names the old resolution etag and every reader sees a stale index
// until the next chunk rewrites it.
async function drRefreshIndex(env,run,key,decision,decisionHash,resolutionEtag,fence,idempotencyKey){
 const manifestObject=await env.BUCKET.get(DiscoveryIndex.observationIndexManifestKey(run));
 const read=DiscoveryIndex.readObservationIndexManifest(manifestObject?await manifestObject.json():null,run);
 if(!read.ok)return {refreshed:false,reason:read.state};
 const shard=DiscoveryIndex.observationShard(key),shardObject=await env.BUCKET.get(DiscoveryIndex.observationIndexShardKey(run,shard));
 const current=DiscoveryIndex.readObservationIndexShard(shardObject?await shardObject.json():null,read.manifest,shard);
 if(!current.ok)return {refreshed:false,reason:current.state};
 if(!shardObject||!current.items.some(item=>item.key===key))return {refreshed:false,reason:'record_absent'};
 const items=current.items.map(item=>item.key===key?{...item,decision:DiscoveryIndex.observationDecisionView(decision),decisionHash}:item);
 const revision=await discoveryDigest(DiscoveryIndex.canonicalJson(items));
 if(!await fence())return {refreshed:false,reason:'fence_lost'};
 const savedShard=await observationShardPut(env,run,shard,items,revision,{onlyIf:{etagMatches:shardObject.etag}});
 if(savedShard===null)return {refreshed:false,reason:'shard_changed'};
 const ledger=await env.BUCKET.head(epgGenerationKey(run,'discovery-latest.json'));
 if(!ledger?.etag)return {refreshed:false,reason:'source_unread'};
 const manifest=read.manifest;
 const next=DiscoveryIndex.observationIndexManifest({programmeRunId:run,writtenAt:new Date().toISOString(),writer:{kind:'discovery_reconsider',idempotencyKey},sources:{resolutionEtag,ledgerEtag:ledger.etag},shards:manifest.shards.map((entry,index)=>index===shard?{items:items.length,revision}:{items:entry.items,revision:entry.revision}),coverage:manifest.coverage,counts:manifest.counts});
 if(!await fence())return {refreshed:false,reason:'fence_lost'};
 const savedManifest=await env.BUCKET.put(DiscoveryIndex.observationIndexManifestKey(run),JSON.stringify(next),{httpMetadata:{contentType:'application/json'},onlyIf:{etagMatches:manifestObject.etag}});
 return savedManifest===null?{refreshed:false,reason:'manifest_changed'}:{refreshed:true,reason:null};
}

// The execution, in this order: replay of a stored receipt; the resolver lease; a fresh read under it checked against the
// issued confirmation (pin, record digest, eligibility, expiry, access); the full decision read with the map's etag and
// compared by digest; the intent (`running`, with the before-image) stored by compare-and-swap; the fence; the map written
// by compare-and-swap on the etag it was read at; a read-back of the decision; the index refresh; the final receipt. A
// lost lease, a lost compare-and-swap or a write whose outcome cannot be read back never claims success: the receipt is
// `aborted`, `failed` or `unknown`. A stored `running` intent without a receipt is reported as unknown and never redone.
async function drExecuteD1(env,body){
 const confirmation=body?.confirmation;
 const submitted=AdminActions.validateConfirmation(confirmation);
 if(!submitted)return drRefused('invalid_request',400);
 const intent=await DiscoveryAuthority.readIntent(env,submitted.idempotencyKey);
 if(!intent.intent)return drRefused('confirmation_missing',409);
 if(intent.intent.receipt)return json({replayed:true,receipt:intent.intent.receipt,state:'applied',durable:true});
 if(intent.intent.state==='running')return drRefused('in_progress',409,{state:'unknown',note:'An earlier submission with this key started and left no receipt. Its outcome is unknown: read the observation again; nothing is retried.'});
 const bound=AdminActions.bindIssuance(intent.intent.issued,confirmation,new Date().toISOString());
 if(!bound.ok)return drRefused(bound.refusal,409);
 if(intent.intent.observationKey!==submitted.subject.id)return drRefused('confirmation_mismatch',409);
 const {bucket,versions}=drReadOnly(env.BUCKET);
 const observed=await drObserve(bucket,versions,submitted.subject.id,Date.now(),null,env);
 if(!observed.record||observed.preview.status!=='eligible')return drRefused('not_eligible',409);
 const lease=await acquireDiscoveryLease(env);
 if(!lease)return drRefused('lease_held',409);
 try{
  const next=DiscoveryRecovery.reconsideredDecision(observed.record.decision,{at:new Date().toISOString(),idempotencyKey:submitted.idempotencyKey});
  const result=await DiscoveryAuthority.ownerDecision(env,{idempotencyKey:submitted.idempotencyKey,key:intent.intent.observationKey,expectedHash:intent.intent.expectedHash,next,lease,writer:'discovery_reconsider',receipt:{state:'applied',capability:'discovery_reconsider',decisionHash:await DiscoveryAuthority.decisionHash(next)}});
  if(result.outcome==='written'||result.outcome==='replay')return json({replayed:result.outcome==='replay',receipt:result.receipt,state:'applied',durable:true});
  if(result.outcome==='unknown')return drRefused('in_progress',409,{state:'unknown'});
  if(result.outcome==='expired')return drRefused('confirmation_expired',409);
  return drRefused('record_changed',409);
 }finally{await releaseDiscoveryLease(env,lease);}
}
async function drExecute(request,env,url){
 if(!drPrincipal(request,url).owner)return drRefused('access_denied',403);
 return drExecuteApply(env,await drBody(request));
}
async function drExecuteApply(env,body){
 if(typeof DiscoveryAuthority!=='undefined'){
  const gate=await DiscoveryAuthority.readAuthority(env);
  if(gate.ready)return drExecuteD1(env,body);
 }
 const confirmation=body?.confirmation;
 const submitted=AdminActions.validateConfirmation(confirmation);
 if(!submitted)return drRefused('invalid_request',400);
 if(!DR_REGISTRY.get(submitted.capability,submitted.version))return drRefused('unsupported_capability',400);
 const stored=await drActionRead(env,submitted.idempotencyKey);
 if(!stored.record)return drRefused('confirmation_missing',409);
 if(stored.record.receipt)return json({replayed:true,receipt:stored.record.receipt,state:stored.record.state});
 if(stored.record.state==='running')return drRefused('in_progress',409,{state:'unknown',note:'An earlier submission with this key started and left no receipt. Its outcome is unknown: read the observation again; nothing is retried.'});
 const held=await drJson(env.BUCKET,DISCOVERY_LEASE_KEY);
 if(held.status==='unavailable')return drRefused('storage_unavailable',503);
 if(held.status==='recorded'&&!drLeaseReadable(held.value))return drRefused('lease_unknown',409);
 const lease=await acquireDiscoveryLease(env);
 if(!lease)return drRefused('lease_held',409);
 const startedAt=new Date().toISOString(),key=submitted.subject.id;
 let action=stored;
 const finish=async(fields,outcomes,options={})=>{
  const receipt=AdminActions.receiptOf({confirmation,capability:DR_CAPABILITY,startedAt,finishedAt:new Date().toISOString(),outcomes,aborted:options.aborted===true,refusal:options.refusal||null});
  const record={...action.record,...fields,state:receipt.state,finishedAt:receipt.finishedAt,receipt};
  let durable=false;
  try{durable=await drActionWrite(env,submitted.idempotencyKey,record,action.etag)!==null;}catch{durable=false;}
  return json({replayed:false,receipt,durable,state:receipt.state,index:record.index??null,...(receipt.refusal?{refusal:receipt.refusal}:{})},receipt.state==='refused'?409:200);
 };
 try{
  const {bucket,versions}=drReadOnly(env.BUCKET);
  const observed=await drObserve(bucket,versions,key,Date.now(),lease.id,env);
  const fresh={pin:observed.pin,now:observed.now,records:observed.record?[{id:key,version:observed.record.decisionHash}]:[],issues:observed.assessment&&!observed.assessment.error?[DiscoveryRecovery.reconsiderIssue(observed.assessment)]:[]};
  const check=AdminActions.checkSubmission(DR_REGISTRY,confirmation,fresh,{principal:{owner:true},issued:stored.record.issued});
  if(!check.ok)return await finish({startedAt},[{id:key,outcome:'not_attempted'}],{refusal:check.refusal});
  const mapObject=await env.BUCKET.get(DR_RESOLUTION_KEY);
  if(!mapObject||mapObject.etag!==observed.index.resolutionEtag)return await finish({startedAt},[{id:key,outcome:'not_attempted'}],{refusal:'record_changed'});
  const decisions=await mapObject.json(),previous=decisions?.[key];
  if(!previous||typeof previous!=='object'||await discoveryDigest(DiscoveryIndex.canonicalJson(previous))!==observed.record.decisionHash)return await finish({startedAt},[{id:key,outcome:'not_attempted'}],{refusal:'record_changed'});
  const next=DiscoveryRecovery.reconsideredDecision(previous,{at:startedAt,idempotencyKey:submitted.idempotencyKey});
  const nextHash=await discoveryDigest(DiscoveryIndex.canonicalJson(next));
  const beforeImage={resolutionEtag:mapObject.etag,decisionHash:observed.record.decisionHash,decision:previous};
  const intent={...action.record,state:'running',startedAt,beforeImage,afterImage:{resolutionEtag:null,decisionHash:nextHash,decision:next}};
  const opened=await drActionWrite(env,submitted.idempotencyKey,intent,action.etag);
  if(opened===null)return drRefused('in_progress',409,{state:'unknown'});
  action={record:intent,etag:opened.etag};
  if(!await renewDiscoveryLease(env,lease))return await finish({},[{id:key,outcome:'not_attempted',error:'fence_lost'}],{aborted:true});
  let written;
  try{written=await env.BUCKET.put(DR_RESOLUTION_KEY,JSON.stringify({...decisions,[key]:next}),{httpMetadata:{contentType:'application/json'},onlyIf:{etagMatches:mapObject.etag}});}
  catch{return await finish({},[{id:key,outcome:'unknown',error:'storage_error'}]);}
  if(written===null)return await finish({},[{id:key,outcome:'skipped_changed',error:'conflict'}]);
  let landed=false;
  try{const again=await env.BUCKET.get(DR_RESOLUTION_KEY),value=again?await again.json():null;landed=!!value?.[key]&&await discoveryDigest(DiscoveryIndex.canonicalJson(value[key]))===nextHash;}
  catch{landed=false;}
  if(!landed)return await finish({},[{id:key,outcome:'unknown',error:'storage_error'}]);
  const resolutionEtag=written.etag??null;
  let index={refreshed:false,reason:'source_unread'};
  if(resolutionEtag){try{index=await drRefreshIndex(env,observed.index.programmeRunId,key,next,nextHash,resolutionEtag,()=>renewDiscoveryLease(env,lease),submitted.idempotencyKey);}catch{index={refreshed:false,reason:'error'};}}
  return await finish({afterImage:{resolutionEtag,decisionHash:nextHash,decision:next},index},[{id:key,outcome:'written'}]);
 }finally{await releaseDiscoveryLease(env,lease);}
}

function drIntentReceipt(idempotencyKey,intent){
 if(!intent)return adminError('not_found',404);
 const record={schemaVersion:1,state:intent.state,issued:intent.issued??null,command:intent.command??null,observationKey:intent.observationKey,receipt:intent.receipt??null};
 const state=record.receipt?'applied':record.state==='running'?'unknown':record.state??'unknown';
 return json({idempotencyKey,state,record});
}
async function drReceipt(env,url){
 const idempotencyKey=url.searchParams.get('idempotencyKey');
 if(!idempotencyKey||!DR_IDEMPOTENCY.test(idempotencyKey))return adminError('invalid_request',400);
 if(typeof DiscoveryAuthority!=='undefined'){
  const gate=await DiscoveryAuthority.readAuthority(env);
  if(gate.ready)return drIntentReceipt(idempotencyKey,(await DiscoveryAuthority.readIntent(env,idempotencyKey)).intent);
 }
 const {bucket}=drReadOnly(env.BUCKET);
 let object;
 try{object=await bucket.get(drActionKey(idempotencyKey));}catch{return adminError('storage_unavailable',503);}
 if(!object)return adminError('not_found',404);
 const record=await object.json();
 const state=record?.receipt?record.state:record?.state==='running'?'unknown':record?.state??'unknown';
 return json({idempotencyKey,state,record});
}

function diPrincipal(request,url){
 const assertion=request.headers.get('Cf-Access-Jwt-Assertion');
 const type=(request.headers.get('Content-Type')||'').split(';')[0].trim().toLowerCase();
 return {owner:typeof assertion==='string'&&assertion.length>0&&assertion.length<=8192&&request.headers.get('Origin')===url.origin&&request.headers.get('X-IPTV-Admin-Action')==='discovery_identity_correct'&&type==='application/json'};
}
function diActionKey(idempotencyKey){return DI_ACTION_PREFIX+idempotencyKey+'.json';}
async function diCatalogFilm(env,tmdbId){
 return (await diCatalogFilms(env,[tmdbId])).get(tmdbId);
}
async function diCatalogFilms(env,tmdbIds){
 const found=film=>({status:'recorded',film:film&&typeof film==='object'&&!Array.isArray(film)?film:null});
 if(typeof DiscoveryAuthority!=='undefined'){
  // Two admission rows per movie by primary key, never the whole catalogue (ADR 0306).
  const routed=await DiscoveryAuthority.readAdmissionsById(env,tmdbIds.flatMap(id=>['tmdb_'+id,'tmdb_tv_'+id]));
  if(routed.handled)return new Map(tmdbIds.map(id=>[id,found(routed.films.get('tmdb_'+id)??routed.films.get('tmdb_tv_'+id))]));
 }
 try{
  const object=await env.BUCKET.get(DI_CATALOG_KEY);
  if(!object)return new Map(tmdbIds.map(id=>[id,{status:'absent',film:null}]));
  const catalog=await object.json();
  return new Map(tmdbIds.map(id=>[id,found(catalog&&typeof catalog==='object'&&!Array.isArray(catalog)?catalog['tmdb_'+id]:null)]));
 }catch{return new Map(tmdbIds.map(id=>[id,{status:'unavailable',film:undefined}]));}
}
function diPlan(record,command){
 const decision=record?.decision||{};
 const before={status:decision.status??null,tmdbId:decision.tmdbId??null,rejectedTmdbIds:decision.rejectedTmdbIds||[]};
 const after=command.effect==='assign'
  ?{status:'verified',tmdbId:command.tmdbId,filmId:'tmdb_'+command.tmdbId,rejectedTmdbIds:[...new Set([...(decision.rejectedTmdbIds||[]).filter(id=>id!==command.tmdbId),DiscoveryIdentity.replacedMovieId(decision,command.tmdbId)].filter(Boolean))]}
  :{status:decision.status==='verified'?'needs_verification':decision.status??'needs_verification',tmdbId:decision.tmdbId===command.tmdbId?null:decision.tmdbId??null,rejectedTmdbIds:[...new Set([...(decision.rejectedTmdbIds||[]),command.tmdbId])]};
 return {before,after};
}
function diIndexLayout(scope){
 const verified=scope===DiscoveryIndex.OBSERVATION_VERIFIED_SCOPE;
 return {scope:verified?DiscoveryIndex.OBSERVATION_VERIFIED_SCOPE:DiscoveryIndex.OBSERVATION_INDEX_SCOPE,manifestKey:verified?DiscoveryIndex.observationVerifiedManifestKey:DiscoveryIndex.observationIndexManifestKey,shardKey:verified?DiscoveryIndex.observationVerifiedShardKey:DiscoveryIndex.observationIndexShardKey};
}
function diCoverageShift(coverage,delta){
 if(!coverage||typeof coverage!=='object')return coverage;
 const next={...coverage};
 if(Number.isInteger(next.indexed))next.indexed=Math.max(0,next.indexed+delta);
 if(Number.isInteger(next.eligible))next.eligible=Math.max(0,next.eligible+delta);
 if(Number.isInteger(next.indexed)&&Number.isInteger(next.eligible))next.complete=next.indexed===next.eligible;
 return next;
}
async function diLoadScoped(env,run,layout){
 const manifestObject=await env.BUCKET.get(layout.manifestKey(run));
 const read=DiscoveryIndex.readObservationIndexManifest(manifestObject?await manifestObject.json():null,run,layout.scope);
 if(!read.ok)return {ok:false,reason:read.state};
 return {ok:true,manifest:read.manifest,manifestObject};
}
async function diCommitShard(env,run,layout,loaded,shard,items,resolutionEtag,fence,idempotencyKey,coverage,shardObject){
 const revision=await discoveryDigest(DiscoveryIndex.canonicalJson(items));
 if(!await fence())return {refreshed:false,reason:'fence_lost'};
 const savedShard=await observationShardPut(env,run,shard,items,revision,{shardKey:layout.shardKey(run,shard),onlyIf:shardObject?{etagMatches:shardObject.etag}:{etagDoesNotMatch:'*'}});
 if(savedShard===null)return {refreshed:false,reason:'shard_changed'};
 const ledger=await env.BUCKET.head(epgGenerationKey(run,'discovery-latest.json'));
 if(!ledger?.etag)return {refreshed:false,reason:'source_unread'};
 const next=DiscoveryIndex.observationIndexManifest({programmeRunId:run,writtenAt:new Date().toISOString(),writer:{kind:'discovery_identity_correct',idempotencyKey},sources:{resolutionEtag,ledgerEtag:ledger.etag},shards:loaded.manifest.shards.map((entry,index)=>index===shard?{items:items.length,revision}:{items:entry.items,revision:entry.revision}),coverage,counts:loaded.manifest.counts});
 if(!await fence())return {refreshed:false,reason:'fence_lost'};
 const savedManifest=await env.BUCKET.put(layout.manifestKey(run),JSON.stringify(next),{httpMetadata:{contentType:'application/json'},onlyIf:{etagMatches:loaded.manifestObject.etag}});
 return savedManifest===null?{refreshed:false,reason:'manifest_changed'}:{refreshed:true,reason:null};
}
// Names the new resolution etag on an index whose row did not move, so that index is not left stale by this write.
async function diRetarget(env,run,layout,resolutionEtag,fence,idempotencyKey){
 const loaded=await diLoadScoped(env,run,layout);
 if(!loaded.ok)return {refreshed:false,reason:loaded.reason};
 if(loaded.manifest.sources?.resolutionEtag===resolutionEtag)return {refreshed:true,reason:null};
 const ledger=await env.BUCKET.head(epgGenerationKey(run,'discovery-latest.json'));
 if(!ledger?.etag)return {refreshed:false,reason:'source_unread'};
 const next=DiscoveryIndex.observationIndexManifest({programmeRunId:run,writtenAt:new Date().toISOString(),writer:{kind:'discovery_identity_correct',idempotencyKey},sources:{resolutionEtag,ledgerEtag:ledger.etag},shards:loaded.manifest.shards.map(entry=>({items:entry.items,revision:entry.revision})),coverage:loaded.manifest.coverage,counts:loaded.manifest.counts});
 if(!await fence())return {refreshed:false,reason:'fence_lost'};
 const saved=await env.BUCKET.put(layout.manifestKey(run),JSON.stringify(next),{httpMetadata:{contentType:'application/json'},onlyIf:{etagMatches:loaded.manifestObject.etag}});
 return saved===null?{refreshed:false,reason:'manifest_changed'}:{refreshed:true,reason:null};
}
async function diInsertRecord(env,run,layout,key,record,resolutionEtag,fence,idempotencyKey){
 const loaded=await diLoadScoped(env,run,layout);
 if(!loaded.ok)return {refreshed:false,reason:loaded.reason};
 if(loaded.manifest.coverage?.complete!==true)return diRetarget(env,run,layout,resolutionEtag,fence,idempotencyKey);
 const shard=DiscoveryIndex.observationShard(key);
 const shardObject=await env.BUCKET.get(layout.shardKey(run,shard));
 const current=DiscoveryIndex.readObservationIndexShard(shardObject?await shardObject.json():null,loaded.manifest,shard);
 if(!current.ok)return {refreshed:false,reason:current.state};
 if(current.items.some(item=>item.key===key))return diCommitShard(env,run,layout,loaded,shard,current.items.map(item=>item.key===key?record:item),resolutionEtag,fence,idempotencyKey,loaded.manifest.coverage,shardObject);
 const items=[...current.items,record].sort((left,right)=>String(left.key).localeCompare(String(right.key),'en'));
 return diCommitShard(env,run,layout,loaded,shard,items,resolutionEtag,fence,idempotencyKey,diCoverageShift(loaded.manifest.coverage,1),shardObject);
}
// Moves the one key between the unresolved and verified indexes, or updates it in place. A verified decision leaves
// the unresolved shard and is inserted into the verified shard when that index is complete. A rejection of a verified
// decision does the reverse. Coverage counts move together so the manifest sum still matches. The other index, when
// it exists, is retargeted at the new resolution etag. Best effort: a failed refresh leaves that index stale.
async function diRefreshIndex(env,run,key,sourceRecord,sourceScope,decision,decisionHash,resolutionEtag,fence,idempotencyKey){
 const source=diIndexLayout(sourceScope);
 const loaded=await diLoadScoped(env,run,source);
 if(!loaded.ok)return {refreshed:false,reason:loaded.reason};
 const shard=DiscoveryIndex.observationShard(key);
 const shardObject=await env.BUCKET.get(source.shardKey(run,shard));
 const current=DiscoveryIndex.readObservationIndexShard(shardObject?await shardObject.json():null,loaded.manifest,shard);
 if(!current.ok)return {refreshed:false,reason:current.state};
 if(!current.items.some(item=>item.key===key))return {refreshed:false,reason:'record_absent'};
 const leaving=source.scope===DiscoveryIndex.OBSERVATION_VERIFIED_SCOPE?decision?.status!=='verified':decision?.status==='verified';
 const view=DiscoveryIndex.observationDecisionView(decision);
 const items=leaving?current.items.filter(item=>item.key!==key):current.items.map(item=>item.key===key?{...item,decision:view,decisionHash}:item);
 const edited=await diCommitShard(env,run,source,loaded,shard,items,resolutionEtag,fence,idempotencyKey,leaving?diCoverageShift(loaded.manifest.coverage,-1):loaded.manifest.coverage,shardObject);
 if(!edited.refreshed)return edited;
 const other=diIndexLayout(source.scope===DiscoveryIndex.OBSERVATION_VERIFIED_SCOPE?DiscoveryIndex.OBSERVATION_INDEX_SCOPE:DiscoveryIndex.OBSERVATION_VERIFIED_SCOPE);
 let companion={refreshed:false};
 try{
  if(leaving){
   const nextRecord={...sourceRecord,programmeRunId:run,decision:view,decisionHash};
   delete nextRecord.indexScope;
   companion=await diInsertRecord(env,run,other,key,nextRecord,resolutionEtag,fence,idempotencyKey);
  }else companion=await diRetarget(env,run,other,resolutionEtag,fence,idempotencyKey);
 }catch{companion={refreshed:false,reason:'error'};}
 return {refreshed:true,reason:null,removed:leaving,companion:companion.refreshed===true};
}
// ADR 0306: a manual choice is how several same-title candidates are resolved, so that one offer refusal does not stop it.
function diOfferFor(offer,command){
 return command?.manualChoice===true&&offer?.reason==='identity_ambiguous'?{...offer,available:true,reason:'eligible'}:offer;
}
async function diConfirm(request,env,url){
 if(!diPrincipal(request,url).owner)return drRefused('access_denied',403);
 return diConfirmApply(env,await drBody(request),{manual:true});
}
// `manual` honours the manual choice of ADR 0306 and `add` the film adding of ADR 0313. The browser route above sets both; MCP sets each one only when the
// call asks for it (ADR 0320); every other caller gets neither. A single action is a list of one (ADR 0330).
// `observation` is a caller's own read of this key, made just before: it is used instead of a second one (the packet).
async function diConfirmApply(env,body,{manual=false,add=manual,observation=null}={}){
 return diOne(await diConfirmMany(env,[{body,manual,add,observation}]));
}
// The answer of a list of one: an item that failed throws to the route, as a single action does.
function diOne([answer]){
 if(answer instanceof Response)return answer;
 throw answer;
}
// Confirm for a list: set reads shared by the items, then the rules item by item, then the approved intents in shared batches. -> one Response or Error per request.
async function diConfirmMany(env,requests){
 const out=requests.map(()=>null);
 let items=[];
 for(const [index,{body,manual=false,add=manual,observation=null}] of requests.entries()){
  if(!body){out[index]=drRefused('invalid_request',400);continue;}
  const key=drKey(body.key);
  if(!key||typeof body.pin!=='string'||!DR_PIN.test(body.pin)||typeof body.idempotencyKey!=='string'||!DR_IDEMPOTENCY.test(body.idempotencyKey)){out[index]=drRefused('invalid_request',400);continue;}
  if(body.accepted!==true){out[index]=drRefused('confirmation_missing',400);continue;}
  items.push({index,body,key,add,observed:observation,manualChoice:manual&&body.manualChoice===true});
 }
 const refuse=(item,response)=>{out[item.index]=response;};
 const open=()=>items.filter(item=>out[item.index]===null);
 if(!items.length)return out;
 const {bucket,versions}=drReadOnly(env.BUCKET);
 const observe=async(list,leaseId=null)=>{
  const read=await drObserveMany(bucket,versions,[...new Set(list.map(item=>item.key))],Date.now(),leaseId,env);
  for(const item of list)item.observed=read.get(item.key);
 };
 const unread=items.filter(item=>!item.observed);
 if(unread.length)await observe(unread);
 for(const item of items){
  if(item.observed.pin!==item.body.pin){refuse(item,drRefused('stale_pin',409,{pin:item.observed.pin,reason:'stale_pin'}));continue;}
  item.offer=diOfferFor(item.observed.identity,{manualChoice:item.manualChoice});
 }
 // ADR 0317: a running chunk is not a reason to refuse the owner. It gives the lease up, and the offer is judged again while this request holds it.
 const busy=open().filter(item=>item.offer?.reason==='writer_active');
 if(busy.length){
  const free=await acquireOwnerDiscoveryLease(env);
  if(free){
   const seen=new Map(busy.map(item=>[item,item.observed.record?.decisionHash??null]));
   // A failed re-read keeps the ordinary `writer_active` refusal.
   try{await observe(busy,free.id);for(const item of busy)item.offer=diOfferFor(item.observed.identity,{manualChoice:item.manualChoice});}catch{}
   finally{try{await releaseDiscoveryLease(env,free);}catch{/* the lease lapses by itself */}}
   // The chunk may have answered this very record while the request waited: the owner looks again.
   for(const item of busy)if((item.observed.record?.decisionHash??null)!==seen.get(item))refuse(item,drRefused('record_changed',409,{pin:item.observed.pin}));
  }
 }
 for(const item of open())if(!item.offer?.available)refuse(item,drRefused('not_eligible',409,{pin:item.observed.pin,reason:item.offer?.reason||'not_eligible'}));
 if(!open().length)return out;
 // Set reads of the movies the answers name.
 for(const item of open()){
  item.tmdbId=item.body.effect==='assign'?(typeof item.body.tmdbId==='string'?item.body.tmdbId:String(item.body.tmdbId??'')):null;
  // ADR 0313: the movie id that the answer names, only when the Worker can add films (D1 authority and the module are present).
  item.assignId=item.body.effect==='assign'?DiscoveryIdentity.identityMovieId(item.body.tmdbId):null;
 }
 const assigns=open().filter(item=>item.body.effect==='assign');
 const films=assigns.length?await diCatalogFilms(env,[...new Set(assigns.map(item=>item.tmdbId))]):new Map();
 const gate=typeof DiscoveryAuthority!=='undefined'?await DiscoveryAuthority.readAuthority(env):null;
 const removed=typeof addFilmRemovedIds==='function'?await addFilmRemovedIds(env,[...new Set(assigns.map(item=>item.assignId).filter(Boolean))]):new Map();
 const mayAdd=item=>item.add&&item.assignId&&typeof addFilmRemovedId==='function'&&!removed.get(item.assignId)&&gate?.ready===true&&typeof FilmAdmissionUnified!=='undefined';
 const adding=open().filter(item=>mayAdd(item)&&films.get(item.tmdbId).status!=='unavailable');
 const stored=adding.length?await DiscoveryAuthority.readActiveDecisions(env,adding.map(item=>item.key)):new Map();
 const intents=[];
 for(const item of open())try{
  const {body,key,observed,offer,manualChoice,assignId}=item;
  const film=body.effect==='assign'?films.get(item.tmdbId):{status:'recorded',film:null};
  if(film.status==='unavailable'){refuse(item,drRefused('not_eligible',409,{pin:observed.pin,reason:'catalogue_unread'}));continue;}
  let addFilm=false,entry=null;
  if(assignId&&removed.get(assignId)){refuse(item,drRefused('not_eligible',409,{pin:observed.pin,reason:'film_removed',filmId:removed.get(assignId)}));continue;}
  // Only an owner answer that may add does; the other callers keep their answers.
  if(mayAdd(item)){
   if(!film.film){
    const built=await addFilmEntry(env,{tmdbId:assignId,key,observation:stored.get(key)?.observation??observed.record});
    if(built.refused){refuse(item,drRefused('not_eligible',409,{pin:observed.pin,reason:built.refused}));continue;}
    addFilm=true;entry=built.entry;
   }else if(film.film.observationKey===key&&await addFilmEarlier(env,key,assignId))addFilm=true;
  }
  const command=DiscoveryIdentity.identityCommand(observed.record,{...body,manualChoice},entry??film.film);
  if(!command.ok){refuse(item,drRefused('not_eligible',409,{pin:observed.pin,reason:command.reason}));continue;}
  const version=DiscoveryIdentity.identityVersion(observed.record.decisionHash,command.effect,command.tmdbId);
  const issue=DiscoveryIdentity.identityIssue(key,offer,command);
  const preview=AdminActions.previewAction(DR_REGISTRY,{capability:DI_CAPABILITY.id,version:DI_CAPABILITY.version,subject:{kind:'observation',id:key},pin:observed.pin,ids:[key]},{pin:observed.pin,now:observed.now,records:[{id:key,version}],issues:[issue]});
  const issued=AdminActions.confirmAction(preview,{now:observed.now,idempotencyKey:body.idempotencyKey,accepted:true});
  if(issued.error){refuse(item,drRefused(issued.error,409,{pin:observed.pin,reason:command.reason}));continue;}
  // ADR 0178, section 3: a supersede names the saved action it replaces. It is proven here and again at execute, and the D1 writer enforces it.
  let supersedes=null;
  if(body.supersedes!==undefined){
   const original=body.supersedes&&typeof body.supersedes==='object'&&typeof body.supersedes.requestId==='string'&&DR_IDEMPOTENCY.test(body.supersedes.requestId)?body.supersedes.requestId:null;
   if(!original||original===body.idempotencyKey){refuse(item,drRefused('invalid_request',400));continue;}
   if(!await dvGate(env)){refuse(item,drRefused('not_authoritative',409));continue;}
   const proof=await dvEvidence(env,key,original);
   if(!proof.provenance.ok){refuse(item,drRefused('not_eligible',409,{pin:observed.pin,reason:proof.provenance.reason}));continue;}
   if(proof.evidence.decisionHash!==observed.record.decisionHash){refuse(item,drRefused('record_changed',409,{pin:observed.pin}));continue;}
   supersedes={requestId:original,decisionHash:proof.evidence.decisionHash};
  }
  const application=DiscoveryIdentity.identityApplication(command.effect,offer,command);
  const plan=diPlan(observed.record,command);
  const action={effect:command.effect,tmdbId:command.tmdbId,basis:command.basis,...(command.manualChoice?{manualChoice:true}:{}),...(addFilm?{addFilm:true}:{})};
  const scope={key,programmeRunId:observed.index.programmeRunId,decisionHash:observed.record.decisionHash};
  if(gate?.ready){
   const full={...action,...(supersedes?{supersedes}:{})};
   intents.push({item,spec:{idempotencyKey:body.idempotencyKey,kind:command.effect==='assign'?'identity_assign':'identity_reject',observationKey:key,issued,command:full,expectedHash:observed.record?.decisionHash??null,expiresAt:Date.parse(issued.expiresAt)},
    answer:{confirmation:issued,command:full,plan,application,scope}});
   continue;
  }
  const record={schemaVersion:1,kind:'discovery_identity_action',idempotencyKey:body.idempotencyKey,state:'approved',issued,command:action,application,plan,createdAt:observed.now,startedAt:null,finishedAt:null,
   provenance:{actor:'owner',authority:'cloudflare_access',programmeRunId:observed.index.programmeRunId,manifestEtag:observed.index.manifestEtag,observationKey:key},
   beforeImage:null,afterImage:null,receipt:null,index:null};
  const saved=await env.BUCKET.put(diActionKey(body.idempotencyKey),JSON.stringify(record),{httpMetadata:{contentType:'application/json'},onlyIf:{etagDoesNotMatch:'*'}});
  if(saved===null){refuse(item,drRefused('idempotency_conflict',409));continue;}
  refuse(item,json({confirmation:issued,command:action,plan,application,scope}));
 }catch(error){out[item.index]=error;}
 if(intents.length)try{
  const saved=await DiscoveryAuthority.putIntentEach(env,intents.map(intent=>intent.spec));
  for(const [index,{item,answer}] of intents.entries())refuse(item,saved[index].saved?json(answer):drRefused('idempotency_conflict',409));
 }catch(error){for(const {item} of intents)out[item.index]=error;}
 return out;
}
function diReceiptBody(record,extra){
 return {replayed:extra.replayed===true,reconciled:extra.reconciled===true,receipt:record.receipt,durable:true,state:record.state,application:record.application??null,index:record.index??null};
}
async function diReadAction(env,idempotencyKey){
 try{const object=await env.BUCKET.get(diActionKey(idempotencyKey));return object?{record:await object.json(),etag:object.etag}:{record:null,etag:null};}
 catch{return {record:null,etag:null,error:true};}
}
function diUnstoredBody(record){
 return json({replayed:false,durable:false,state:'unknown',receipt:null,decisionReadBack:true,application:record?.application??null,index:record?.index??null,error:'receipt_unstored',refusal:'in_progress',note:'The decision read back, but the owner receipt was not stored. Retrying this confirmation records the receipt only and does not write the decision again.'},409);
}
async function diUnstoredReceipt(env,submitted,confirmation,record){
 const again=await diReadAction(env,submitted.idempotencyKey);
 if(again.record?.receipt&&again.record.issued?.scopeKey===confirmation.scopeKey)return json(diReceiptBody(again.record,{replayed:true}));
 return diUnstoredBody(record);
}
function diIssuanceBound(record,confirmation){
 return AdminActions.bindIssuance(record?.issued,confirmation,new Date().toISOString());
}
// The stored command must be the effect and movie id inside the issued scope. A drifted record is not reconciled.
function diCommandMatchesIssuance(record){
 const issued=AdminActions.validateConfirmation(record?.issued);
 const command=record?.command;
 if(!issued||!command)return false;
 const parsed=DiscoveryIdentity.parseIdentityVersion(issued.records[0]?.version);
 return !!parsed&&parsed.effect===command.effect&&parsed.tmdbId===command.tmdbId;
}
// The original issuance has expired and the decision already matches. Say so. Do not store a receipt and do not put the map.
async function diExpiredCommitted(env,stored,submitted){
 const key=submitted.subject.id;
 const afterHash=typeof stored.record.afterImage?.decisionHash==='string'?stored.record.afterImage.decisionHash:null;
 let digest=null;
 if(afterHash){
  try{
   const map=await env.BUCKET.get(DR_RESOLUTION_KEY);
   const decisions=map?await map.json():null;
   const current=decisions&&typeof decisions==='object'&&!Array.isArray(decisions)?decisions[key]:null;
   digest=current&&typeof current==='object'&&!Array.isArray(current)?await discoveryDigest(DiscoveryIndex.canonicalJson(current)):null;
  }catch{return drRefused('storage_unavailable',503);}
 }
 if(afterHash&&digest===afterHash)return json({replayed:false,reconciled:false,durable:false,decisionReadBack:true,receipt:null,state:'unknown',application:stored.record.application??null,index:stored.record.index??null,refusal:'confirmation_expired',error:'confirmation_expired',note:'The decision already matches this submission. The issued confirmation has expired, so no receipt was stored and the decision was not written again.'},409);
 return drRefused('confirmation_expired',409,{decisionReadBack:false,note:'The issued confirmation has expired. Nothing was written.'});
}
// The decision already matches the stored after-image. Persist the receipt only, from the stored issuance. A second map put is not attempted.
async function diReconcileRunning(env,stored,confirmation,submitted){
 const key=submitted.subject.id;
 const afterHash=typeof stored.record.afterImage?.decisionHash==='string'?stored.record.afterImage.decisionHash:null;
 if(!afterHash)return drRefused('in_progress',409,{state:'unknown',note:'An earlier submission with this key started and left no receipt. Its outcome is unknown: read the observation again; nothing is retried.'});
 let map;
 try{map=await env.BUCKET.get(DR_RESOLUTION_KEY);}catch{return drRefused('storage_unavailable',503);}
 const decisions=map?await map.json():null;
 const current=decisions&&typeof decisions==='object'&&!Array.isArray(decisions)?decisions[key]:null;
 const digest=current&&typeof current==='object'&&!Array.isArray(current)?await discoveryDigest(DiscoveryIndex.canonicalJson(current)):null;
 if(digest!==afterHash)return drRefused('in_progress',409,{state:'unknown',note:'An earlier submission started and the decision did not read back as that submission. Nothing is written again.'});
 const receipt=AdminActions.receiptOf({confirmation,capability:DI_CAPABILITY,startedAt:stored.record.startedAt||new Date().toISOString(),finishedAt:new Date().toISOString(),outcomes:[{id:key,outcome:'written'}]});
 const record={...stored.record,state:receipt.state,finishedAt:receipt.finishedAt,receipt};
 let saved=null;
 try{saved=await env.BUCKET.put(diActionKey(submitted.idempotencyKey),JSON.stringify(record),{httpMetadata:{contentType:'application/json'},onlyIf:stored.etag?{etagMatches:stored.etag}:{etagDoesNotMatch:'*'}});}catch{saved=null;}
 if(saved!==null)return json({replayed:false,reconciled:true,receipt,durable:true,state:receipt.state,application:record.application??null,index:record.index??null});
 return diUnstoredReceipt(env,submitted,confirmation,stored.record);
}
// AIR-1187: a repeated confirmation of a stored assign attaches what the first answer could not. `held` is the caller's lease, if it has one.
async function diReattach(env,intents,held=null){
 const assigns=intents.filter(intent=>intent.kind==='identity_assign').map(intent=>({key:intent.observationKey,requestId:intent.idempotencyKey}));
 if(!assigns.length)return;
 const none=(list,reason)=>{for(const item of list)console.log(JSON.stringify({event:'discovery_owner_attach_none',requestId:item.requestId,reason}));};
 try{
  const waiting=await DiscoveryAuthority.unattachedOwnerAssigns(env,assigns);
  if(!waiting.length)return;
  const lease=held??await acquireDiscoveryLease(env);
  if(!lease){none(waiting,'lease_held');return;}
  try{await DiscoveryAuthority.attachOwnerAssigns(env,waiting,lease);}
  finally{if(!held)await releaseDiscoveryLease(env,lease);}
 }catch{none(assigns,'failed');}
}
async function diExecuteD1(env,body){
 return diOne(await diExecuteMany(env,[body?.confirmation]));
}
// Execute for a list (ADR 0330): set reads, every check of every item, then ONE lease held from the film admissions through the owner decisions (ADR 0313
// decision 5), so no chunk writes between them. Each item is judged and written alone inside the shared batches. -> one Response or Error per confirmation.
async function diExecuteMany(env,confirmations,{beforeWrite}={}){
 const out=confirmations.map(()=>null);
 let items=[];
 for(const [index,confirmation] of confirmations.entries()){
  const submitted=AdminActions.validateConfirmation(confirmation);
  if(!submitted||submitted.capability!==DI_CAPABILITY.id){out[index]=drRefused(submitted?'unsupported_capability':'invalid_request',400);continue;}
  const parsed=DiscoveryIdentity.parseIdentityVersion(submitted.records?.[0]?.version);
  if(!parsed){out[index]=drRefused('invalid_request',400);continue;}
  items.push({index,confirmation,submitted,parsed});
 }
 const refuse=(item,response)=>{out[item.index]=response;};
 const open=()=>items.filter(item=>out[item.index]===null);
 if(!items.length)return out;
 const stored=new Map((await DiscoveryAuthority.readIntents(env,items.map(item=>item.submitted.idempotencyKey))).intents.map(intent=>[intent.idempotencyKey,intent]));
 const replayed=[];
 for(const item of items){
  const {confirmation,submitted,parsed}=item,intent=stored.get(submitted.idempotencyKey);
  if(!intent){refuse(item,drRefused('confirmation_missing',409));continue;}
  item.intent=intent;
  if(intent.receipt){
   // The stored receipt is answered as before; only the issued confirmation itself (also after its expiry) may write the missing showings.
   const replayBound=AdminActions.bindIssuance(intent.issued,confirmation,new Date().toISOString());
   if(replayBound.ok||replayBound.refusal==='confirmation_expired')replayed.push(intent);
   refuse(item,json({replayed:true,receipt:intent.receipt,state:'applied',durable:true}));continue;
  }
  if(intent.state==='running'){refuse(item,drRefused('in_progress',409,{state:'unknown',note:'An earlier submission with this key started and left no receipt. Its outcome is unknown: read the observation again; nothing is retried.'}));continue;}
  const bound=AdminActions.bindIssuance(intent.issued,confirmation,new Date().toISOString());
  if(!bound.ok){refuse(item,drRefused(bound.refusal,409));continue;}
  if(intent.kind!==(parsed.effect==='assign'?'identity_assign':'identity_reject')){refuse(item,drRefused('confirmation_mismatch',409));continue;}
  if(!intent.command||intent.command.effect!==parsed.effect||String(intent.command.tmdbId)!==String(parsed.tmdbId)){refuse(item,drRefused('confirmation_mismatch',409));continue;}
  if(intent.observationKey!==submitted.subject.id)refuse(item,drRefused('confirmation_mismatch',409));
 }
 if(replayed.length)await diReattach(env,replayed);
 if(!open().length)return out;
 const {bucket,versions}=drReadOnly(env.BUCKET);
 const observe=(list,leaseId=null)=>drObserveMany(bucket,versions,[...new Set(list.map(item=>item.submitted.subject.id))],Date.now(),leaseId,env);
 const seen=await observe(open());
 for(const item of open()){
  item.observed=seen.get(item.submitted.subject.id);
  if(!item.observed.record)refuse(item,drRefused('not_eligible',409));
  item.adding=item.parsed.effect==='assign'&&item.intent.command.addFilm===true&&typeof addFilmApplyMany==='function';
 }
 const assigns=open().filter(item=>item.parsed.effect==='assign');
 const removed=typeof addFilmRemovedIds==='function'?await addFilmRemovedIds(env,[...new Set(assigns.map(item=>item.parsed.tmdbId))]):new Map();
 for(const item of assigns)if(removed.get(item.parsed.tmdbId))refuse(item,drRefused('not_eligible',409,{reason:'film_removed'}));
 const named=open().filter(item=>item.parsed.effect==='assign');
 const films=named.length?await diCatalogFilms(env,[...new Set(named.map(item=>item.parsed.tmdbId))]):new Map();
 for(const item of named)item.film=films.get(item.parsed.tmdbId);
 const absent=named.filter(item=>item.adding&&item.film.status!=='unavailable'&&!item.film.film);
 const current=absent.length?await DiscoveryAuthority.readActiveDecisions(env,absent.map(item=>item.submitted.subject.id)):new Map();
 for(const item of absent)try{
  // Execute reads TMDB again; the D1 refusals are repeated under the lease.
  const key=item.submitted.subject.id;
  const built=await addFilmEntry(env,{tmdbId:item.parsed.tmdbId,key,observation:current.get(key)?.observation??item.observed.record});
  if(built.refused){refuse(item,drRefused('not_eligible',409,{reason:built.refused}));continue;}
  item.entry=built.entry;
  item.film={status:'recorded',film:built.entry};
 }catch(error){out[item.index]=error;}
 for(const item of open())try{
  item.command=DiscoveryIdentity.identityCommand(item.observed.record,item.intent.command,(item.film??{film:null}).film);
  if(!item.command.ok){refuse(item,drRefused('not_eligible',409,{reason:item.command.reason}));continue;}
  // A supersede is proven again against the live decision before any lease is taken (ADR 0178, section 3).
  const sup=item.intent.command.supersedes;
  if(sup){
   const proof=await dvEvidence(env,item.intent.observationKey,sup.requestId);
   if(!proof.provenance.ok)refuse(item,drRefused(proof.provenance.reason==='old_action_not_effective'||proof.provenance.reason==='already_revoked'?proof.provenance.reason:'not_eligible',409,{reason:proof.provenance.reason}));
   else if(proof.evidence.decisionHash!==item.intent.expectedHash||sup.decisionHash!==item.intent.expectedHash)refuse(item,drRefused('record_changed',409));
  }
 }catch(error){out[item.index]=error;}
 if(!open().length)return out;
 const lease=await acquireOwnerDiscoveryLease(env);
 if(!lease){for(const item of open())refuse(item,drRefused('lease_held',409));return out;}
 try{
  const adding=open().filter(item=>item.adding);
  if(adding.length){
   // Nothing is added for an answer that could no longer be written. Read again under the lease, every check of the record included: a chunk that gave way
   // (ADR 0317) may have written or dropped this observation meanwhile.
   const now=await observe(adding,lease.id);
   const live=await DiscoveryAuthority.readActiveDecisions(env,adding.map(item=>item.submitted.subject.id));
   for(const item of adding){
    const key=item.submitted.subject.id,record=now.get(key).record;
    if(item.observed.record.decisionHash!==item.intent.expectedHash||live.get(key)?.decisionHash!==item.intent.expectedHash){refuse(item,drRefused('record_changed',409));continue;}
    if(!record){refuse(item,drRefused('not_eligible',409));continue;}
    const again=DiscoveryIdentity.identityCommand(record,item.intent.command,item.film.film);
    if(!again.ok)refuse(item,drRefused('not_eligible',409,{reason:again.reason}));
   }
   const admit=adding.filter(item=>out[item.index]===null);
   // An admission is a write too: the caller's condition is asked before it (an empty list begins no decision).
   const halted=admit.length&&beforeWrite?await beforeWrite([]):null;
   if(halted)for(const item of admit.splice(0))refuse(item,drRefused(halted,409));
   const done=await addFilmApplyMany(env,admit.map(item=>({intent:item.intent,tmdbId:item.parsed.tmdbId,key:item.intent.observationKey,built:item.entry??null})),lease);
   for(const [index,item] of admit.entries()){
    const result=done[index];
    if(result.error)out[item.index]=result.error;
    else if(result.refused)refuse(item,result.refused==='lease_held'?drRefused('lease_held',409):drRefused('not_eligible',409,{reason:result.refused}));
    else item.added={filmAdded:result.filmAdded};
   }
   // The admissions took their time; the decisions are written under the same lease, renewed.
   if(admit.length&&!await renewDiscoveryLease(env,lease))for(const item of open())refuse(item,drRefused('lease_held',409));
  }
  // AIR-849 (review P1.4): the correction's pin and old Film are captured BEFORE the fenced batches, from the decisions being replaced and the published marker they
  // were addressed to; afterwards they are only re-checked, never re-derived from a possibly moved external id.
  const canCorrect=typeof AvailabilityBinding!=='undefined'&&typeof AvailabilityBinding.correctAvailabilityBinding==='function'&&typeof AvailabilityBinding.resolveAttachments==='function';
  let pin=null,pinFailed=false;
  if(canCorrect&&open().some(item=>item.parsed.effect==='assign'))try{pin=typeof DiscoveryAuthority.readPublishedPin==='function'?await DiscoveryAuthority.readPublishedPin(env):null;}catch{pinFailed=true;}
  const writes=[];
  for(const item of open())try{
   const {observed,submitted,parsed,intent,command}=item;
   // ADR 0178 section 1a: the identity basis (title, year, confirmed id) of this observation is recorded as provenance.
   const identityBasis=await adminDigest(DiscoveryIdentity.identityBasisText(observed.record));
   const next=DiscoveryIdentity.appliedIdentityDecision(observed.record.decision,command,{at:new Date().toISOString(),requestId:submitted.idempotencyKey,programmeRunId:observed.index.programmeRunId,identityBasis});
   item.availability={pin,oldFilmId:null,reason:null};
   if(parsed.effect==='assign'&&canCorrect)try{
    if(pinFailed)throw new Error('published pin unread');
    const prevTmdb=DiscoveryIdentity.identityMovieId(observed.record.decision?.tmdbId);
    if(prevTmdb){const old=await AvailabilityBinding.resolveAttachments(env,[{lid:null,tmdb:prevTmdb}]);item.availability.oldFilmId=old.attached[0]?.survivor??null;if(!item.availability.oldFilmId)item.availability.reason=old.unattached[0]?.reason||'previous_unresolved';}
    else item.availability.reason='no_previous_film';
   }catch{item.availability={pin:null,oldFilmId:null,reason:'correction_unavailable'};}
   writes.push({item,spec:{idempotencyKey:submitted.idempotencyKey,key:intent.observationKey,expectedHash:intent.expectedHash,next,lease,writer:'discovery_identity_correct',receipt:{state:'applied',capability:'discovery_identity_correct',effect:intent.command.effect,tmdbId:intent.command.tmdbId,decisionHash:await DiscoveryAuthority.decisionHash(next),...item.added}}});
  }catch(error){out[item.index]=error;}
  let results=[];
  try{results=await DiscoveryAuthority.ownerDecisionMany(env,writes.map(write=>write.spec),{beforeWrite});}
  catch(error){for(const {item} of writes)out[item.index]=error;return out;}
  for(const [index,{item}] of writes.entries()){
   const result=results[index],{parsed,observed,command,availability}=item;
   if(result.error){out[item.index]=result.error;continue;}
   if(result.outcome==='halted'){refuse(item,drRefused(result.reason,409));continue;}
   if(result.outcome==='written'||result.outcome==='replay'){
    // AIR-849 / ADR 0248 decision 6 (E1c): after the fenced batch, the named availability correction moves the pinned run's rows attached to the previously resolved
    // Film onto the corrected survivor, only while the pinned run/generation still holds, every typed reference of a row is an authorized claim of the corrected
    // survivor, and the captured read-set still guards (see src/availability-binding.js `correctAvailabilityBinding`). Inert unless the typed columns exist; the decision receipt is already durable, so a correction refusal is reported beside it, never instead of it.
    let availabilityCorrection=null;
    if(result.outcome==='written'&&parsed.effect==='assign'&&canCorrect){
     try{
      availabilityCorrection=availability.oldFilmId?await AvailabilityBinding.correctAvailabilityBinding(env,{oldFilmId:availability.oldFilmId,tuples:[{lid:null,tmdb:parsed.tmdbId}],pin:availability.pin,lease}):{moved:0,survivor:null,reason:availability.pin?availability.reason||'no_previous_film':'no_published_pin'};
     }catch{availabilityCorrection={moved:0,survivor:null,reason:'correction_unavailable'};}
    }
    refuse(item,json({replayed:result.outcome==='replay',receipt:result.receipt,state:'applied',durable:true,application:DiscoveryIdentity.identityApplication(parsed.effect,diOfferFor(observed.identity,command),command),availabilityCorrection}));
    continue;
   }
   refuse(item,result.outcome==='unknown'?drRefused('in_progress',409,{state:'unknown'}):result.outcome==='expired'?drRefused('confirmation_expired',409):drRefused('record_changed',409));
  }
  return out;
 }finally{try{await releaseDiscoveryLease(env,lease);}catch{/* the lease lapses by itself; the answers stand */}}
}
async function diExecute(request,env,url){
 if(!diPrincipal(request,url).owner)return drRefused('access_denied',403);
 return diExecuteApply(env,await drBody(request));
}
async function diExecuteApply(env,body){
 if(typeof DiscoveryAuthority!=='undefined'){
  const gate=await DiscoveryAuthority.readAuthority(env);
  if(gate.ready)return diExecuteD1(env,body);
 }
 const confirmation=body?.confirmation;
 const submitted=AdminActions.validateConfirmation(confirmation);
 if(!submitted||submitted.capability!==DI_CAPABILITY.id)return drRefused(submitted? 'unsupported_capability':'invalid_request',400);
 const parsed=DiscoveryIdentity.parseIdentityVersion(submitted.records[0]?.version);
 if(!parsed)return drRefused('invalid_request',400);
 const object=await env.BUCKET.get(diActionKey(submitted.idempotencyKey));
 const stored=object?{record:await object.json(),etag:object.etag}:{record:null,etag:null};
 if(!stored.record)return drRefused('confirmation_missing',409);
 if(stored.record.receipt){
  const bound=diIssuanceBound(stored.record,confirmation);
  if(!bound.ok&&bound.refusal!=='confirmation_expired')return drRefused(bound.refusal,409);
  return json(diReceiptBody(stored.record,{replayed:true}));
 }
 if(stored.record.state==='running'){
  const bound=diIssuanceBound(stored.record,confirmation);
  if(!bound.ok&&bound.refusal!=='confirmation_expired')return drRefused(bound.refusal,409);
  if(!diCommandMatchesIssuance(stored.record))return drRefused('confirmation_mismatch',409);
  if(!bound.ok)return await diExpiredCommitted(env,stored,submitted);
  return await diReconcileRunning(env,stored,stored.record.issued,submitted);
 }
 const command=stored.record.command;
 if(!command||command.effect!==parsed.effect||command.tmdbId!==parsed.tmdbId)return drRefused('confirmation_mismatch',409);
 const held=await drJson(env.BUCKET,DISCOVERY_LEASE_KEY);
 if(held.status==='unavailable')return drRefused('storage_unavailable',503);
 if(held.status==='recorded'&&!drLeaseReadable(held.value))return drRefused('lease_unknown',409);
 const lease=await acquireDiscoveryLease(env);
 if(!lease)return drRefused('lease_held',409);
 const startedAt=new Date().toISOString(),key=submitted.subject.id;
 let action=stored;
 const finish=async(fields,outcomes,options={})=>{
  const receipt=AdminActions.receiptOf({confirmation,capability:DI_CAPABILITY,startedAt,finishedAt:new Date().toISOString(),outcomes,aborted:options.aborted===true,refusal:options.refusal||null});
  const record={...action.record,...fields,state:receipt.state,finishedAt:receipt.finishedAt,receipt};
  let saved=null;
  try{saved=await env.BUCKET.put(diActionKey(submitted.idempotencyKey),JSON.stringify(record),{httpMetadata:{contentType:'application/json'},onlyIf:action.etag?{etagMatches:action.etag}:{etagDoesNotMatch:'*'}});}catch{saved=null;}
  if(saved===null&&receipt.state==='succeeded')return await diUnstoredReceipt(env,submitted,confirmation,record);
  return json({replayed:false,receipt,durable:saved!==null,state:receipt.state,application:record.application??null,index:record.index??null,reason:options.reason||null,...(receipt.refusal?{refusal:receipt.refusal}:{})},receipt.state==='refused'?409:200);
 };
 try{
  const {bucket,versions}=drReadOnly(env.BUCKET);
  const observed=await drObserve(bucket,versions,key,Date.now(),lease.id,env);
  const film=command.effect==='assign'?await diCatalogFilm(env,command.tmdbId):{status:'recorded',film:null};
  const decided=film.status==='unavailable'?{ok:false,reason:'catalogue_unread'}:DiscoveryIdentity.identityCommand(observed.record,command,film.film);
  const offer=diOfferFor(observed.identity,command);
  const version=observed.record?DiscoveryIdentity.identityVersion(observed.record.decisionHash,command.effect,command.tmdbId):null;
  const issue=DiscoveryIdentity.identityIssue(key,offer,decided.ok&&version===submitted.records[0].version?decided:{ok:false,reason:decided.reason||'record_changed'});
  const fresh={pin:observed.pin,now:observed.now,records:version?[{id:key,version}]:[],issues:[issue]};
  const check=AdminActions.checkSubmission(DR_REGISTRY,confirmation,fresh,{principal:{owner:true},issued:stored.record.issued});
  if(!check.ok)return await finish({startedAt},[{id:key,outcome:'not_attempted'}],{refusal:check.refusal,reason:decided.reason||check.refusal});
  if(!decided.ok)return await finish({startedAt},[{id:key,outcome:'not_attempted'}],{refusal:'not_eligible',reason:decided.reason});
  const mapObject=await env.BUCKET.get(DR_RESOLUTION_KEY);
  if(!mapObject||mapObject.etag!==observed.index.resolutionEtag)return await finish({startedAt},[{id:key,outcome:'not_attempted'}],{refusal:'record_changed',reason:'record_changed'});
  const decisions=await mapObject.json(),previous=decisions?.[key];
  if(!previous||typeof previous!=='object'||await discoveryDigest(DiscoveryIndex.canonicalJson(previous))!==observed.record.decisionHash||parsed.decisionHash!==observed.record.decisionHash)return await finish({startedAt},[{id:key,outcome:'not_attempted'}],{refusal:'record_changed',reason:'record_changed'});
  const next=DiscoveryIdentity.appliedIdentityDecision(previous,decided,{at:startedAt,requestId:submitted.idempotencyKey,programmeRunId:observed.index.programmeRunId});
  const nextHash=await discoveryDigest(DiscoveryIndex.canonicalJson(next));
  const application=DiscoveryIdentity.identityApplication(decided.effect,offer,decided);
  const beforeImage={resolutionEtag:mapObject.etag,decisionHash:observed.record.decisionHash,decision:previous};
  const intent={...action.record,state:'running',startedAt,application,beforeImage,afterImage:{resolutionEtag:null,decisionHash:nextHash,decision:next}};
  const opened=await env.BUCKET.put(diActionKey(submitted.idempotencyKey),JSON.stringify(intent),{httpMetadata:{contentType:'application/json'},onlyIf:{etagMatches:action.etag}});
  if(opened===null)return drRefused('in_progress',409,{state:'unknown'});
  action={record:intent,etag:opened.etag};
  if(!await renewDiscoveryLease(env,lease))return await finish({},[{id:key,outcome:'not_attempted',error:'fence_lost'}],{aborted:true});
  let written;
  try{written=await env.BUCKET.put(DR_RESOLUTION_KEY,JSON.stringify({...decisions,[key]:next}),{httpMetadata:{contentType:'application/json'},onlyIf:{etagMatches:mapObject.etag}});}
  catch{return await finish({},[{id:key,outcome:'unknown',error:'storage_error'}]);}
  if(written===null)return await finish({},[{id:key,outcome:'skipped_changed',error:'conflict'}]);
  let landed=false;
  try{const again=await env.BUCKET.get(DR_RESOLUTION_KEY),value=again?await again.json():null;landed=!!value?.[key]&&await discoveryDigest(DiscoveryIndex.canonicalJson(value[key]))===nextHash;}
  catch{landed=false;}
  if(!landed)return await finish({},[{id:key,outcome:'unknown',error:'storage_error'}]);
  const resolutionEtag=written.etag??null;
  let index={refreshed:false,reason:'source_unread'};
  if(resolutionEtag){try{index=await diRefreshIndex(env,observed.index.programmeRunId,key,observed.record,observed.index.indexScope,next,nextHash,resolutionEtag,()=>renewDiscoveryLease(env,lease),submitted.idempotencyKey);}catch{index={refreshed:false,reason:'error'};}}
  return await finish({afterImage:{resolutionEtag,decisionHash:nextHash,decision:next},application,index},[{id:key,outcome:'written'}]);
 }finally{await releaseDiscoveryLease(env,lease);}
}
async function diReceipt(env,url){
 const idempotencyKey=url.searchParams.get('idempotencyKey');
 if(!idempotencyKey||!DR_IDEMPOTENCY.test(idempotencyKey))return adminError('invalid_request',400);
 if(typeof DiscoveryAuthority!=='undefined'){
  const gate=await DiscoveryAuthority.readAuthority(env);
  if(gate.ready){
   const intent=await DiscoveryAuthority.readIntent(env,idempotencyKey);
   if(intent.intent&&intent.intent.kind!=='reconsider')return drIntentReceipt(idempotencyKey,intent.intent);
   if(intent.handled)return adminError('not_found',404);
  }
 }
 const {bucket}=drReadOnly(env.BUCKET);
 let object;
 try{object=await bucket.get(diActionKey(idempotencyKey));}catch{return adminError('storage_unavailable',503);}
 if(!object)return adminError('not_found',404);
 const record=await object.json();
 const state=record?.receipt?record.state:record?.state==='running'?'unknown':record?.state??'unknown';
 return json({idempotencyKey,state,record});
}

function pePrincipal(request,url){
 const assertion=request.headers.get('Cf-Access-Jwt-Assertion');
 const type=(request.headers.get('Content-Type')||'').split(';')[0].trim().toLowerCase();
 return {owner:typeof assertion==='string'&&assertion.length>0&&assertion.length<=8192&&request.headers.get('Origin')===url.origin&&request.headers.get('X-IPTV-Admin-Action')==='catalog_policy_exclude'&&(request.method==='GET'||type==='application/json')};
}
function peActionKey(idempotencyKey){return PE_ACTION_PREFIX+idempotencyKey+'.json';}
// ADR 0245 P12: a policy exclusion leaves the legacy queue document alone (selection reads the database). `queue` stays in the answer's shape.
async function peFinishExclude(env,filmId,payload){
 return json({...payload,queue:'absent'});
}
async function pePreview(request,env,url){
 const filmId=url.searchParams.get('filmId');
 if(!filmId||!PE_FILM_ID.test(filmId))return adminError('invalid_request',400);
 if(typeof DiscoveryAuthority==='undefined')return drRefused('unknown_authority',409);
 const gate=await DiscoveryAuthority.readAuthority(env);
 if(!gate.ready)return drRefused('unknown_authority',409);
 const preview=await DiscoveryAuthority.readPolicyExcludePreview(env,filmId);
 return json({capability:PE_CAPABILITY.id,version:PE_CAPABILITY.version,...preview,consumers:['discovery_admission','resolution_decision','published_epg_show','prediction_queue']});
}
async function peExecute(request,env,url){
 if(!pePrincipal(request,url).owner)return drRefused('access_denied',403);
 return peExecuteApply(env,await drBody(request));
}
async function peExecuteApply(env,body){
 const filmId=typeof body?.filmId==='string'?body.filmId:'';
 const idempotencyKey=typeof body?.idempotencyKey==='string'?body.idempotencyKey:'';
 if(!PE_FILM_ID.test(filmId)||!DR_IDEMPOTENCY.test(idempotencyKey))return drRefused('invalid_request',400);
 if(typeof DiscoveryAuthority==='undefined')return drRefused('unknown_authority',409);
 const gate=await DiscoveryAuthority.readAuthority(env);
 if(!gate.ready)return drRefused('unknown_authority',409);
 const preview=await DiscoveryAuthority.readPolicyExcludePreview(env,filmId);
 if(preview.reason==='already_applied'){
  return peFinishExclude(env,filmId,{replayed:true,durable:true,state:'applied',outcome:'already_applied',filmId,policy:preview.policy,observations:(preview.observations||[]).map(row=>row.key)});
 }
 if(!preview.available)return drRefused('not_eligible',409,{reason:preview.reason});
 const stored=await env.BUCKET.get(peActionKey(idempotencyKey));
 if(stored){
  const record=await stored.json();
  if(record?.receipt){
   if(record.filmId!==filmId||record.receipt.filmId!==filmId||record.kind!=='catalog_policy_exclude_action'||record.receipt.capability!=='catalog_policy_exclude')return drRefused('idempotency_conflict',409);
   return peFinishExclude(env,filmId,{replayed:true,durable:true,state:'applied',...record.receipt});
  }
 }
 const lease=await acquireDiscoveryLease(env);
 if(!lease)return drRefused('lease_held',409);
 try{
  const result=await DiscoveryAuthority.ownerPolicyExclude(env,{filmId,policy:preview.policy,lease,writer:'catalog_policy_exclude',receipt:{state:'applied',capability:'catalog_policy_exclude',filmId,policy:preview.policy}});
  if(result.outcome==='written'||result.outcome==='already_applied'){
   const receipt=result.receipt||{state:'applied',capability:'catalog_policy_exclude',filmId,policy:result.policy,outcome:result.outcome};
   try{await env.BUCKET.put(peActionKey(idempotencyKey),JSON.stringify({schemaVersion:1,kind:'catalog_policy_exclude_action',idempotencyKey,state:'applied',filmId,receipt,finishedAt:new Date().toISOString()}));}catch{}
   return await peFinishExclude(env,filmId,{replayed:result.outcome==='already_applied',durable:true,state:'applied',outcome:result.outcome,filmId,policy:result.policy,observations:result.observations||[],receipt});
  }
  if(result.outcome==='unknown')return drRefused('in_progress',409,{state:'unknown'});
  if(result.outcome==='lease')return drRefused('lease_held',409);
  if(result.outcome==='bounded')return drRefused('budget_exceeded',409);
  return drRefused('not_eligible',409,{reason:result.reason||result.outcome});
 }finally{await releaseDiscoveryLease(env,lease);}
}

// ADR 0178: revoke one saved owner correction. D1 only: there is no R2 authority or fallback for it.
//   GET  .../revoke-preview?key=&requestId=   read-only: the original action, its versions, the current decision, the effect
//   POST .../revoke-confirm                   server-issued confirmation of exactly this revoke
//   POST .../revoke-execute                   the guarded write discovery_identity_revoke@1
async function dvGate(env){
 if(typeof DiscoveryAuthority==='undefined')return null;
 const gate=await DiscoveryAuthority.readAuthority(env);
 return gate.ready?gate:null;
}
function dvShown(evidence,provenance){
 const intent=evidence.intent;
 const original=provenance.ok?provenance.original:null;
 const versions=(evidence.history||[]).slice(-12).map(row=>({revision:row.revision,writer:row.writer,at:row.at,status:row.payload?.status??null,tmdbId:row.payload?.tmdbId??null,ownerEffect:row.payload?.ownerIdentity?.effect??null,requestId:row.payload?.ownerIdentity?.requestId??null}));
 const current=evidence.current;
 return {
  original:intent?{requestId:intent.idempotencyKey,kind:intent.kind,state:intent.state,effect:intent.command?.effect??null,tmdbId:intent.command?.tmdbId??null,basis:intent.command?.basis??null,issuedAt:intent.issued?.issuedAt??null,receipt:intent.receipt??null}:null,
  versions,
  current:current?{status:current.status??null,tmdbId:current.tmdbId??null,filmId:current.filmId??null,decisionHash:evidence.decisionHash,ownerEffect:current.ownerIdentity?.effect??null,rejectedTmdbIds:Array.isArray(current.rejectedTmdbIds)?current.rejectedTmdbIds:[],revokedOwnerAssign:current.revokedOwnerAssign??null}:null,
  application:original?{
   decision:'written',
   shows:original.effect==='assign'?'clears_assigned_rows_and_fences_id':'removes_this_rejection_only',
   waitsForOrdinaryChunk:true,
   fence:original.effect==='assign'?{kind:'observation_and_id',tmdbId:original.tmdbId,releasedBy:'owner_assign_of_same_id'}:null,
   consumers:['resolution_decision'],
  }:null,
 };
}
async function dvEvidence(env,key,requestId){
 const evidence=await DiscoveryAuthority.readIdentityActionEvidence(env,requestId,key);
 if(!evidence.handled)return {evidence,provenance:{ok:false,reason:'not_authoritative'}};
 if(!evidence.intent)return {evidence,provenance:{ok:false,reason:'intent_missing'}};
 if(evidence.wrongObservation)return {evidence,provenance:{ok:false,reason:'wrong_observation'}};
 if(evidence.bounded||evidence.malformed)return {evidence,provenance:{ok:false,reason:'provenance_unproven'}};
 if(evidence.current&&evidence.current.revokedOwnerAssign&&evidence.current.revokedOwnerAssign.requestId===requestId)return {evidence,provenance:{ok:false,reason:'already_revoked'}};
 return {evidence,provenance:DiscoveryIdentity.revokeProvenance({intent:evidence.intent,history:evidence.history,current:evidence.current})};
}
async function dvPreview(request,env,url){

 const key=drKey(url.searchParams.get('key')),requestId=url.searchParams.get('requestId');
 if(!key||!requestId||!DR_IDEMPOTENCY.test(requestId))return drRefused('invalid_request',400);
 if(!await dvGate(env))return drRefused('not_authoritative',409);
 const {bucket,versions}=drReadOnly(env.BUCKET);
 const observed=await drObserve(bucket,versions,key,Date.now(),null,env);
 const {evidence,provenance}=await dvEvidence(env,key,requestId);
 const body={key,requestId,available:provenance.ok,reason:provenance.reason,pin:observed.pin,generation:evidence.generation??null,...dvShown(evidence,provenance)};
 return json(body);
}
async function dvConfirm(request,env,url){
 if(!diPrincipal(request,url).owner)return drRefused('access_denied',403);
 return dvConfirmApply(env,await drBody(request));
}
async function dvConfirmApply(env,body){
 if(!body)return drRefused('invalid_request',400);
 const key=drKey(body.key);
 if(!key||typeof body.pin!=='string'||!DR_PIN.test(body.pin)||typeof body.requestId!=='string'||!DR_IDEMPOTENCY.test(body.requestId)||typeof body.idempotencyKey!=='string'||!DR_IDEMPOTENCY.test(body.idempotencyKey)||body.idempotencyKey===body.requestId)return drRefused('invalid_request',400);
 if(body.accepted!==true)return drRefused('confirmation_missing',400);
 if(!await dvGate(env))return drRefused('not_authoritative',409);
 const {bucket,versions}=drReadOnly(env.BUCKET);
 const observed=await drObserve(bucket,versions,key,Date.now(),null,env);
 if(observed.pin!==body.pin)return drRefused('stale_pin',409,{pin:observed.pin,reason:'stale_pin'});
 const {evidence,provenance}=await dvEvidence(env,key,body.requestId);
 const command=DiscoveryIdentity.revokeCommand(provenance,body);
 if(!command.ok)return drRefused('not_eligible',409,{pin:observed.pin,reason:command.reason});
 const version=DiscoveryIdentity.revokeVersion(evidence.decisionHash,command.revokes.tmdbId);
 const preview=AdminActions.previewAction(DR_REGISTRY,{capability:DV_CAPABILITY.id,version:DV_CAPABILITY.version,subject:{kind:'observation',id:key},pin:observed.pin,ids:[key]},{pin:observed.pin,now:observed.now,records:[{id:key,version}],issues:[DiscoveryIdentity.revokeIssue(key,command)]});
 const issued=AdminActions.confirmAction(preview,{now:observed.now,idempotencyKey:body.idempotencyKey,accepted:true});
 if(issued.error)return drRefused(issued.error,409,{pin:observed.pin,reason:'eligible'});
 const stored={effect:'revoke',revokes:command.revokes,basis:command.basis};
 // A missing migration is told apart by reading the stored table definition. Any other fault below is a truthful
 // storage_unavailable from the route (the intent row may or may not exist; nothing is retried), never "schema not ready".
 const schema=await DiscoveryAuthority.revokeSchemaReady(env);
 if(!schema.ready)return drRefused('revoke_schema_not_ready',409);
 const intent=await DiscoveryAuthority.putIntent(env,{idempotencyKey:body.idempotencyKey,kind:'identity_revoke',observationKey:key,issued,command:stored,expectedHash:evidence.decisionHash,expiresAt:Date.parse(issued.expiresAt)});
 if(!intent.saved)return drRefused('idempotency_conflict',409);
 return json({confirmation:issued,command:stored,application:dvShown(evidence,provenance).application,scope:{key,decisionHash:evidence.decisionHash,requestId:body.requestId}});
}
async function dvExecute(request,env,url){
 if(!diPrincipal(request,url).owner)return drRefused('access_denied',403);
 return dvExecuteApply(env,await drBody(request));
}
async function dvExecuteApply(env,body){
 const submitted=AdminActions.validateConfirmation(body?.confirmation);
 if(!submitted||submitted.capability!==DV_CAPABILITY.id)return drRefused(submitted?'unsupported_capability':'invalid_request',400);
 const parsed=DiscoveryIdentity.parseRevokeVersion(submitted.records?.[0]?.version);
 if(!parsed)return drRefused('invalid_request',400);
 if(!await dvGate(env))return drRefused('not_authoritative',409);
 const stored=await DiscoveryAuthority.readIntent(env,submitted.idempotencyKey);
 if(!stored.intent)return drRefused('confirmation_missing',409);
 const intent=stored.intent;
 if(intent.receipt)return json({replayed:true,receipt:intent.receipt,state:'applied',durable:true});
 if(intent.state==='running')return drRefused('in_progress',409,{state:'unknown',note:'An earlier submission with this key started and left no receipt. Its outcome is unknown: read the observation again; nothing is retried.'});
 const bound=AdminActions.bindIssuance(intent.issued,body.confirmation,new Date().toISOString());
 if(!bound.ok)return drRefused(bound.refusal,409);
 const command=intent.command;
 if(intent.kind!=='identity_revoke'||command?.effect!=='revoke'||String(command.revokes?.tmdbId)!==parsed.tmdbId||intent.observationKey!==submitted.subject.id||intent.expectedHash!==parsed.decisionHash)return drRefused('confirmation_mismatch',409);
 const key=intent.observationKey;
 const {evidence,provenance}=await dvEvidence(env,key,command.revokes.requestId);
 if(!provenance.ok)return drRefused(provenance.reason==='old_action_not_effective'||provenance.reason==='already_revoked'?provenance.reason:'not_eligible',409,{reason:provenance.reason});
 if(evidence.decisionHash!==intent.expectedHash)return drRefused('record_changed',409);
 const {bucket,versions}=drReadOnly(env.BUCKET);
 const observed=await drObserve(bucket,versions,key,Date.now(),null,env);
 const basis=observed.record?await adminDigest(DiscoveryIdentity.identityBasisText(observed.record)):null;
 const lease=await acquireOwnerDiscoveryLease(env);
 if(!lease)return drRefused('lease_held',409);
 try{
  const next=DiscoveryIdentity.appliedRevokeDecision(evidence.current,command,{at:new Date().toISOString(),requestId:submitted.idempotencyKey,identityBasis:basis});
  const result=await DiscoveryAuthority.ownerDecision(env,{idempotencyKey:submitted.idempotencyKey,key,expectedHash:intent.expectedHash,next,lease,writer:'discovery_identity_revoke',receipt:{state:'applied',capability:'discovery_identity_revoke',effect:'revoke',revokes:command.revokes,decisionHash:await DiscoveryAuthority.decisionHash(next)}});
  if(result.outcome==='written'||result.outcome==='replay')return json({replayed:result.outcome==='replay',receipt:result.receipt,state:'applied',durable:true,application:dvShown(evidence,provenance).application});
  if(result.outcome==='unknown')return drRefused('in_progress',409,{state:'unknown'});
  if(result.outcome==='expired')return drRefused('confirmation_expired',409);
  return drRefused('record_changed',409);
 }finally{await releaseDiscoveryLease(env,lease);}
}
// ADR 0301: the owner's «Это фильм» for one observation the non-film rules screen.
//   GET  /api/admin/discovery-recovery/is-film?key=   the observation, its stored reason and the decision hash
//   POST /api/admin/discovery-recovery/is-film        {key, expectedDecisionHash, isFilm}
// One compare-and-swap on the stored decision under the Discovery lease, with its history row. No TMDB, no chunk, no dispatch.
async function ifRead(env,key){
 const stored=await DiscoveryAuthority.readActiveDecision(env,key);
 if(!stored)return null;
 const {observation,decision,decisionHash}=stored;
 return {stored,body:{key,title:observation.title??null,status:decision?.status??null,storedReason:decision?.status==='excluded_nonfilm'?decision.reason??null:null,ruleReason:screenedNonfilmReason(observation,{...decision,ownerIsFilm:null,ownerNotFilm:null}),ownerIsFilm:decision?.ownerIsFilm??null,decisionHash}};
}
async function adminIsFilmRoute(request,env,url){
 if(request.method!=='GET'&&request.method!=='POST')return adminError('method_not_allowed',405);
 const posting=request.method==='POST';
 if(posting){
  const assertion=request.headers.get('Cf-Access-Jwt-Assertion'),type=(request.headers.get('Content-Type')||'').split(';')[0].trim().toLowerCase();
  if(!(typeof assertion==='string'&&assertion.length>0&&assertion.length<=8192&&request.headers.get('Origin')===url.origin&&request.headers.get('X-IPTV-Admin-Action')==='discovery_is_film'&&type==='application/json'))return drRefused('access_denied',403);
 }
 const body=posting?await drBody(request):null;
 if(posting&&!body)return drRefused('invalid_request',400);
 const key=drKey(posting?body.key:url.searchParams.get('key'));
 if(!key||posting&&(typeof body.isFilm!=='boolean'||!(body.expectedDecisionHash===null||typeof body.expectedDecisionHash==='string')))return drRefused('invalid_request',400);
 if(typeof DiscoveryAuthority==='undefined'||!(await DiscoveryAuthority.readAuthority(env)).ready)return drRefused('not_authoritative',409);
 if(!posting){const read=await ifRead(env,key);return read?json(read.body):adminError('not_found',404);}
 const lease=await acquireOwnerDiscoveryLease(env);
 if(!lease)return drRefused('lease_held',409);
 try{
  const read=await ifRead(env,key);
  if(!read)return adminError('not_found',404);
  const previous=read.stored.decision;
  // ADR 0312: «Это фильм» also lifts the «Не фильм» mark, whether or not the «Это фильм» mark is already there.
  if(!!previous?.ownerIsFilm===body.isFilm&&!(body.isFilm&&previous?.ownerNotFilm))return json({...read.body,changed:false});
  if(read.stored.decisionHash!==body.expectedDecisionHash)return drRefused('record_changed',409);
  if(previous?.status==='verified')return drRefused('not_eligible',409,{reason:'already_resolved'});
  // Only a row the rules screen can be marked: the write resets attempts and a terminal state, which an undo does not bring back.
  if(body.isFilm&&!read.body.ruleReason&&!read.body.storedReason)return drRefused('not_eligible',409,{reason:'not_screened'});
  const at=new Date().toISOString(),carried=ownerMarkerCarry(previous);
  delete carried.ownerIsFilm;
  if(body.isFilm)delete carried.ownerNotFilm;
  // A fresh, immediately actionable decision either way: a chunk searches it once it is in the current window, or screens it again after an undo.
  const next={status:'needs_verification',attempts:0,checkedAt:at,...carried,...(body.isFilm?{ownerIsFilm:{at}}:{})};
  const wrote=await DiscoveryAuthority.writeDecisionDelta(env,{[key]:{previous,next}},{lease,writer:'discovery_reconsider'});
  if(!wrote.written.includes(key))return drRefused('record_changed',409);
  return json({...(await ifRead(env,key)).body,changed:true});
 }finally{await releaseDiscoveryLease(env,lease);}
}
// ADR 0312: the owner's «Не фильм» for one unresolved observation, and its undo.
//   POST /api/admin/discovery-recovery/not-film   {key, expectedDecisionHash, notFilm}
// The mark keeps the decision it replaced, so the undo puts that decision back. No TMDB, no chunk, no dispatch.
async function adminNotFilmRoute(request,env,url){
 if(request.method!=='POST')return adminError('method_not_allowed',405);
 const assertion=request.headers.get('Cf-Access-Jwt-Assertion'),type=(request.headers.get('Content-Type')||'').split(';')[0].trim().toLowerCase();
 if(!(typeof assertion==='string'&&assertion.length>0&&assertion.length<=8192&&request.headers.get('Origin')===url.origin&&request.headers.get('X-IPTV-Admin-Action')==='discovery_not_film'&&type==='application/json'))return drRefused('access_denied',403);
 return await notFilmApply(env,await drBody(request));
}
// The write behind the route above and behind the MCP action `discovery_not_film`; a single mark is a list of one (ADR 0330).
async function notFilmApply(env,body){
 try{return diOne(await notFilmMany(env,[body]));}catch(error){return drFailed('not-film',error);}
}
// Marks of distinct observations under one lease: one set read, each mark judged and written alone inside shared batches. -> one Response or Error per body.
async function notFilmMany(env,bodies,{beforeWrite}={}){
 const out=bodies.map(()=>null);
 let items=[];
 for(const [index,body] of bodies.entries()){
  const key=drKey(body?.key);
  if(!key||typeof body.notFilm!=='boolean'||typeof body.expectedDecisionHash!=='string'){out[index]=drRefused('invalid_request',400);continue;}
  items.push({index,key,body});
 }
 if(!items.length)return out;
 if(typeof DiscoveryAuthority==='undefined'||!(await DiscoveryAuthority.readAuthority(env)).ready){for(const item of items)out[item.index]=drRefused('not_authoritative',409);return out;}
 const lease=await acquireOwnerDiscoveryLease(env);
 if(!lease){for(const item of items)out[item.index]=drRefused('lease_held',409);return out;}
 try{
  const stored=await DiscoveryAuthority.readActiveDecisions(env,items.map(item=>item.key));
  const answer=(item,decisionHash,changed)=>{out[item.index]=json({key:item.key,notFilm:item.body.notFilm,changed,decisionHash});};
  const marks=[];
  for(const item of items){
   const {body,key}=item,row=stored.get(key);
   if(!row?.decision){out[item.index]=adminError('not_found',404);continue;}
   const previous=row.decision,marked=!!previous.ownerNotFilm&&previous.status!=='verified';
   if(marked===body.notFilm){answer(item,row.decisionHash,false);continue;}
   if(row.decisionHash!==body.expectedDecisionHash){out[item.index]=drRefused('record_changed',409);continue;}
   if(previous.status==='verified'){out[item.index]=drRefused('not_eligible',409,{reason:'already_resolved'});continue;}
   const at=new Date().toISOString();
   let next;
   if(body.notFilm){
    const carried=ownerMarkerCarry(previous);
    delete carried.ownerIsFilm;
    next={status:'excluded_nonfilm',reason:'owner_not_film',checkedAt:at,...carried,ownerNotFilm:{at,previous}};
   }else{
    // Marks the owner made on this observation after «Не фильм» stay: only the mark itself is taken back.
    const {ownerNotFilm,...current}=ownerMarkerCarry(previous);
    next={...(ownerNotFilm.previous||{status:'needs_verification',attempts:0,checkedAt:at}),...current};
   }
   marks.push({...item,previous,next});
  }
  const unknown=new Set();let halted=null;
  const write=async list=>{
   const done=await DiscoveryAuthority.writeDecisionDelta(env,Object.fromEntries(list.map(mark=>[mark.key,{previous:mark.previous,next:mark.next}])),{lease,writer:'discovery_reconsider',together:true,beforeWrite});
   for(const key of done.unknown)unknown.add(key);
   halted??=done.halted;
   return new Set(done.written);
  };
  const written=marks.length?await write(marks):new Set();
  // The programme moved on since the mark: the old evidence key no longer fits, so the decision returns without it and without its holds.
  const again=marks.filter(mark=>!halted&&!written.has(mark.key)&&!unknown.has(mark.key)&&!mark.body.notFilm);
  for(const mark of again){const {evidenceKey,terminalReason,retryAt,...rest}=mark.next;mark.next=rest;}
  if(again.length)for(const key of await write(again))written.add(key);
  for(const mark of marks){
   if(written.has(mark.key))answer(mark,await DiscoveryAuthority.decisionHash(mark.next),true);
   else if(unknown.has(mark.key))out[mark.index]=Object.assign(new Error('the decision write could not be settled'),{code:'discovery_unavailable'});
   else out[mark.index]=drRefused(halted||'record_changed',409);
  }
  return out;
 }finally{try{await releaseDiscoveryLease(env,lease);}catch{/* the lease lapses by itself; the answers stand */}}
}
async function adminDiscoveryReconsiderRoute(request,env,url){
 const action=url.pathname.slice('/api/admin/discovery-recovery/'.length);
 if(action==='is-film'){try{return await adminIsFilmRoute(request,env,url);}catch(error){return drFailed(action,error);}}
 if(action==='not-film'){try{return await adminNotFilmRoute(request,env,url);}catch(error){return drFailed(action,error);}}
 if(action==='receipt')return request.method==='GET'?await drReceipt(env,url):adminError('method_not_allowed',405);
 if(action==='identity-receipt')return request.method==='GET'?await diReceipt(env,url):adminError('method_not_allowed',405);
 if(action==='identity-confirm'||action==='identity-correct'){
  if(request.method!=='POST')return adminError('method_not_allowed',405);
  try{return action==='identity-confirm'?await diConfirm(request,env,url):await diExecute(request,env,url);}
  catch(error){return drFailed(action,error);}
 }
 if(action==='added-film-remove'&&typeof addFilmRemoveRoute==='function')return await addFilmRemoveRoute(request,env,url);
 if(action==='group-preview'||action==='group-receipt'||action==='group-confirm'||action==='group-execute')return await adminIdentityGroupRoute(request,env,url,action);
 if(action==='revoke-preview'){
  if(request.method!=='GET')return adminError('method_not_allowed',405);
  try{return await dvPreview(request,env,url);}catch(error){return drFailed(action,error);}
 }
 if(action==='revoke-confirm'||action==='revoke-execute'){
  if(request.method!=='POST')return adminError('method_not_allowed',405);
  try{return action==='revoke-confirm'?await dvConfirm(request,env,url):await dvExecute(request,env,url);}
  catch(error){return drFailed(action,error);}
 }
 if(action==='policy-exclude'){
  if(request.method==='GET')return await pePreview(request,env,url);
  if(request.method!=='POST')return adminError('method_not_allowed',405);
  try{return await peExecute(request,env,url);}
  catch(error){return drFailed(action,error);}
 }
 if(action!=='confirm'&&action!=='reconsider')return adminError('not_found',404);
 if(request.method!=='POST')return adminError('method_not_allowed',405);
 try{return action==='confirm'?await drConfirm(request,env,url):await drExecute(request,env,url);}
 catch(error){return drFailed(action,error);}
}
