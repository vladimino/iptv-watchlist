// Owner-only read API behind the existing Cloudflare Access application: GET /api/admin/*. One request reads one published
// snapshot, the generation pointer, that generation's programme object, the two localization dictionaries (canonical D1
// only, AIR-819) and the owner-review overlay (admin/owner-reviews.json), projects Film and Person records from it in
// memory and pages them with the pure query library (AdminQuery).
// Nothing here lists the bucket, falls back to the root programme object, reads a lease, the resolution ledger, the
// discovery snapshot or an enrichment object, writes, starts work or calls another service. The contract is
// docs/reference/api/admin.md; the read model is docs/reference/domain/admin-read-contract.md.
const ADMIN_FILM_PERSON_REFUSALS=['film_person_held','film_person_unavailable','film_person_generation_moved','canonical_read_unavailable','canonical_read_not_authoritative'];
const adminStorageRefusal=error=>ADMIN_FILM_PERSON_REFUSALS.includes(error?.code)?json({error:'storage_unavailable',reason:error.code},503):null;
function adminProgrammePeople(programme){
 const ids=[];
 const add=person=>{if(typeof person?.id==='string'&&person.id)ids.push(person.id);};
 for(const person of [...(programme?.people?.directors||[]),...(programme?.people?.actors||[])])add(person);
 for(const film of Array.isArray(programme?.films)?programme.films:[]){for(const person of [...(film?.directors||[]),...(film?.actors||[])])add(person);}
 return ids;
}
async function adminFinish(env,gate,response){
 if(gate&&typeof CanonicalCatalogReader!=='undefined')await CanonicalCatalogReader.catalogReaderStill(env,gate);
 return response;
}
// The provisional titles and Person names of the snapshot. D1 is the only source; the explicit local stand-in (the Film/Person domain is not installed, ADR 0162) has no dictionary and says so (`dictionary_missing`).
async function adminLoadDictionaries(env,programme,gate){
 if(gate?.mode==='d1'){
  const films=Array.isArray(programme.body?.films)?programme.body.films:[];
  const titlesBody=await CanonicalCatalogReader.catalogTitlesFromD1(env,films,gate);
  const peopleBody=await CanonicalCatalogReader.catalogPeopleFromD1(env,adminProgrammePeople(programme.body),gate);
  const version='d1:'+gate.generation;
  return {titles:{present:true,version,etag:version,uploaded:null,body:titlesBody},people:{present:true,version,etag:version,uploaded:null,body:peopleBody}};
 }
 const none=()=>({present:false,version:null,etag:null,uploaded:null,body:null});
 return {titles:none(),people:none()};
}
const ADMIN_LIMIT_DEFAULT=25,ADMIN_QUERY_MAX=200,ADMIN_CURSOR_MAX=4000,ADMIN_PIN_MAX=2000,ADMIN_ID_MAX=200;
const ADMIN_RUN_ID=/^[A-Za-z0-9_-]{1,80}$/;
const ADMIN_FILM_QUEUES=['localization-missing','localization-provisional','localization-conflict','identity-unresolved','metadata-missing','metadata-failed','external-id-conflict'];
const ADMIN_PERSON_QUEUES=['localization-missing','localization-provisional','localization-conflict','external-id-conflict'];
// Neither the programme snapshot nor the live Film facts carry fingerprint or prediction state; those queues live in facts this read does not load.
const ADMIN_UNAVAILABLE_QUEUES=['fingerprint-not-current','prediction-not-current'];
let ADMIN_SNAPSHOT_CACHE=null;

async function adminDigest(text){
 const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));
 return Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');
}
function adminUploaded(object){
 const uploaded=object?.uploaded;
 if(uploaded instanceof Date)return Number.isFinite(uploaded.getTime())?uploaded.toISOString():null;
 return typeof uploaded==='string'&&uploaded?uploaded:null;
}
// A response body the handler will not read is cancelled rather than left open: R2 `get` returns a live stream, and a
// warm request that trusts the etag would otherwise keep that stream and its connection until garbage collection.
async function adminDiscardBody(object){
 const body=object?.body;
 if(!body||typeof body.cancel!=='function'||body.locked)return;
 try{await body.cancel();}catch{}
}
// One R2 object with its version: the etag, or a hash of the bytes when the etag is empty. The body is parsed only when the
// version differs from the cached one; a reused body keeps the earlier parse and the fresh stream is cancelled.
async function adminReadObject(bucket,key,cached){
 const object=await bucket.get(key);
 if(!object)return {present:false,version:null,uploaded:null,body:null,reused:false};
 const uploaded=adminUploaded(object);
 const etag=typeof object.etag==='string'&&object.etag?object.etag:null;
 if(etag&&cached&&cached.version===etag){await adminDiscardBody(object);return {present:true,version:etag,etag,uploaded,body:cached.body,reused:true};}
 if(etag)return {present:true,version:etag,etag,uploaded,body:await object.json(),reused:false};
 const text=typeof object.text==='function'?await object.text():JSON.stringify(await object.json());
 return {present:true,version:await adminDigest(text),etag:null,uploaded,body:JSON.parse(text),reused:false};
}
function adminClock(value){if(typeof value!=='string'||!value)return null;const parsed=Date.parse(value);return Number.isFinite(parsed)?parsed:null;}
function adminTuple(run,pointer,programme,titles,people,reviews){
 return {programmeRunId:run,generationEtag:pointer.version,programmeEtag:programme.version,titlesVersion:titles.present?titles.version:null,peopleVersion:people.present?people.version:null,reviewsVersion:reviews.present?reviews.version:null};
}
function adminSameTuple(left,right){
 return !!left&&!!right&&left.programmeRunId===right.programmeRunId&&left.generationEtag===right.generationEtag&&left.programmeEtag===right.programmeEtag&&left.titlesVersion===right.titlesVersion&&left.peopleVersion===right.peopleVersion&&left.reviewsVersion===right.reviewsVersion;
}
function adminEncodePin(tuple){
 return ['2',tuple.programmeRunId,tuple.generationEtag,tuple.programmeEtag,tuple.titlesVersion??'',tuple.peopleVersion??'',tuple.reviewsVersion??''].map(part=>encodeURIComponent(part)).join('|');
}
function adminDecodePin(raw){
 if(typeof raw!=='string'||!raw||raw.length>ADMIN_PIN_MAX)return null;
 const parts=raw.split('|');
 if(parts.length!==7||parts[0]!=='2')return null;
 let decoded;
 try{decoded=parts.map(part=>decodeURIComponent(part));}catch{return null;}
 if(!decoded[1]||!decoded[2]||!decoded[3])return null;
 return {programmeRunId:decoded[1],generationEtag:decoded[2],programmeEtag:decoded[3],titlesVersion:decoded[4]||null,peopleVersion:decoded[5]||null,reviewsVersion:decoded[6]||null};
}
// The page cursor carries the pin it was minted under in front of the library cursor, so a cursor from another snapshot is
// refused even when the projection happens to be identical.
function adminEncodeCursor(tuple,inner){return encodeURIComponent(adminEncodePin(tuple))+'~'+inner;}
function adminDecodeCursor(raw,tuple){
 const at=raw.indexOf('~');
 if(at<=0)return null;
 let pin;
 try{pin=adminDecodePin(decodeURIComponent(raw.slice(0,at)));}catch{return null;}
 if(!pin||!adminSameTuple(pin,tuple))return null;
 return raw.slice(at+1)||null;
}
// D1 dictionaries are read with the snapshot and have no clock of their own, so they cannot be skewed. Only the local stand-in, which has none, reports a reason.
function adminSkew(programmeAt,gate){
 if(gate?.mode==='d1')return [];
 return ['dictionary_missing',...(adminClock(programmeAt)===null?['timestamp_missing']:[])];
}
function adminConflicts(list){
 return (Array.isArray(list)?list:[]).filter(item=>item&&typeof item==='object').map(item=>({value:item.value??null,source:item.source??null,reason:item.reason??null,authority:item.authority??null}));
}
// A Film record of the query library from one programme film: identity from the stored ids, localization from the owner
// dictionary and the provisional title cache, metadata from the fields the film already carries. The dimensions this
// snapshot cannot see (fingerprint, prediction) are left off the record instead of being reported as missing.
// filmView only seeds the original and EPG titles. The published film's own alias list and the
// dictionary entry's aliases are known title variants too, and the picker is built from this record.
function adminExtraTitleAliases(film,dictionary,preferred){
 const incoming=[];
 const push=(value,provenance)=>{
  if(typeof value!=='string')return;
  const text=value.replace(/\s+/g,' ').trim();
  if(!text||text===preferred)return;
  incoming.push({kind:'title',value:text,provenance:provenance||{source:'programme'}});
 };
 for(const alias of Array.isArray(film?.aliases)?film.aliases:[]){
  if(typeof alias==='string')push(alias,{source:'programme'});
  else if(alias&&typeof alias.value==='string')push(alias.value,alias.provenance||{source:'programme'});
 }
 for(const alias of Array.isArray(dictionary?.aliases)?dictionary.aliases:[])push(alias,{source:'dictionary'});
 return incoming;
}
function adminFilmRecord(film,titles,clock,reviews){
 if(!film||typeof film!=='object')return null;
 const id=film.id==null?'':String(film.id);
 if(!id)return null;
 const letterboxdId=id.startsWith('tmdb_')?null:id;
 const tmdbId=film.tmdbId==null||film.tmdbId===''?null:String(film.tmdbId);
 const original=film.original||null,titleRu=film.titleRu||null;
 const dictionary=reviewedTitle(film)||null;
 const facts={
  letterboxdId,tmdbId,conflictingTmdbIds:null,localId:letterboxdId?'film:'+letterboxdId:null,now:clock,decision:null,
  metadata:{present:!!(film.metadataAt||film.discoveredAt||film.synopsis),metadataAt:film.metadataAt||film.discoveredAt||null,peopleVersion:film.peopleVersion??((film.directors||film.actors)?1:null),peopleNamesVersion:film.peopleNamesVersion,synopsisPresent:!!(film.synopsis||film.synopsisFetchedAt),failure:null,source:letterboxdId?'letterboxd':'tmdb'},
  title:{original,titleRu,titleStatus:film.titleStatus||null,dictionary,provisional:titles?.[id]||null,epgTitle:film.title&&film.title!==original&&film.title!==titleRu?film.title:null},
  fingerprint:{present:false},prediction:{present:false},
 };
 const view=filmView(facts);
 if(!view)return null;
 const {fingerprint,prediction,predictionHistory,...record}=view;
 const preferred=view.localization?.value??null;
 const aliases=typeof mergeAliases==='function'?mergeAliases(record.aliases,adminExtraTitleAliases(film,dictionary,preferred)):record.aliases;
 return adminApplyOwnerFilm({...record,aliases,storedId:id,preferred,year:Number.isFinite(film.year)?film.year:null,localizationConflicts:adminConflicts(film.titleConflicts)},reviews&&reviews[id]);
}
function adminMergeFilmAliases(viewAliases,storedAliases){
 const merged=typeof mergeAliases==='function'?mergeAliases(storedAliases||[],viewAliases||[]):[...(storedAliases||[]),...(viewAliases||[])];
 const stamped=new Map();
 for(const alias of storedAliases||[]){
  if(!alias?.value)continue;
  const provenance=alias.provenance;
  if(provenance?.previousPreferred||provenance?.authority==='owner'||provenance?.added==='alias')stamped.set((alias.kind||'title')+'\0'+alias.value,alias);
 }
 if(!stamped.size)return merged;
 return merged.map(alias=>stamped.get((alias.kind||'title')+'\0'+alias.value)||alias);
}
function adminApplyOwnerFilm(record,entry){
 if(!entry||typeof entry!=='object')return record;
 const localization=entry.localization;
 const owner=localization&&localization.status==='reviewed'&&localization.provenance?.authority==='owner';
 const storedAliases=Array.isArray(entry.aliases)?entry.aliases:[];
 const hasAliases=storedAliases.length>0;
 const hasReviews=Array.isArray(entry.titleReviews)&&entry.titleReviews.length>0;
 if(!owner&&!hasAliases&&!hasReviews)return record;
 const aliases=adminMergeFilmAliases(record.aliases,storedAliases);
 const titleReviews=hasReviews?entry.titleReviews:(Array.isArray(record.titleReviews)?record.titleReviews:[]);
 const localizationConflicts=Array.isArray(entry.localizationConflicts)?entry.localizationConflicts:record.localizationConflicts;
 if(!owner)return {...record,aliases,titleReviews,localizationConflicts};
 return {...record,localization,aliases,titleReviews,localizationConflicts,preferred:localization.value??null};
}
function adminTitleReview(film){return typeof titleReviewState==='function'?titleReviewState(film):null;}
function adminPersonSlicePresent(stored){
 if(!stored||typeof stored!=='object')return false;
 if(stored.localization)return true;
 if(Array.isArray(stored.aliases)&&stored.aliases.length)return true;
 if(Array.isArray(stored.nameReviews)&&stored.nameReviews.length)return true;
 if(Array.isArray(stored.roleLinks)&&stored.roleLinks.length)return true;
 if(Array.isArray(stored.localizationConflicts)&&stored.localizationConflicts.length)return true;
 return false;
}
function adminMergePersonAliases(viewAliases,storedAliases){
 const merged=typeof mergeAliases==='function'?mergeAliases(viewAliases||[],storedAliases||[]):(storedAliases||viewAliases||[]);
 const stamped=new Map();
 for(const alias of storedAliases||[]){
  if(!alias?.value)continue;
  const provenance=alias.provenance;
  if(provenance?.previousPreferred||provenance?.authority==='owner'||provenance?.added==='alias')stamped.set((alias.kind||'name')+'\0'+alias.value,alias);
 }
 if(!stamped.size)return merged;
 return merged.map(alias=>stamped.get((alias.kind||'name')+'\0'+alias.value)||alias);
}
function adminPersonSubject(view,stored,clock){
 if(!view)return null;
 if(!adminPersonSlicePresent(stored))return {...view,preferred:view.localization?.value??null,nameReviews:Array.isArray(view.nameReviews)?view.nameReviews:[],roleLinks:Array.isArray(view.roleLinks)?view.roleLinks:[]};
 const ownerLocalization=stored.localization?.status==='reviewed'&&stored.localization?.provenance?.authority==='owner'?stored.localization:null;
 let subject={...view,localization:ownerLocalization||view.localization,aliases:adminMergePersonAliases(view.aliases,stored.aliases),localizationConflicts:Array.isArray(stored.localizationConflicts)?stored.localizationConflicts.slice():[],nameReviews:Array.isArray(stored.nameReviews)?stored.nameReviews.slice():[],roleLinks:Array.isArray(stored.roleLinks)?stored.roleLinks.slice():[]};
 const live=view.localization;
 if(ownerLocalization&&live?.value&&subject.localization?.value!==live.value&&typeof reconcilePersonName==='function')subject=reconcilePersonName(subject,{status:live.status,value:live.value,source:live.source||null,authority:live.provenance?.authority||null,provenance:live.provenance||null},clock);
 return {...subject,preferred:subject.localization?.value??null};
}
function adminPersonRecord(person,people,clock,reviews){
 const roleId=typeof person?.id==='string'?person.id:'';
 if(!roleId)return null;
 const cache=people?.[roleId]&&typeof people[roleId]==='object'?people[roleId]:null;
 const original=person.original||cache?.original||null;
 const storedReviewed=cache?.status==='reviewed'&&cache.name?{status:'reviewed',value:cache.name,authority:cache.authority||null,source:cache.source||null}:null;
 const cacheName=storedReviewed?null:(cache?.name||(original&&typeof person.name==='string'&&person.name!==original?person.name:null));
 const view=personView({roleId,original,cacheName,storedReviewed,now:clock});
 const stored=reviews?.[view?.id]||null;
 const subject=adminPersonSubject(view,stored,clock);
 if(!subject)return null;
 const {nameReviews,roleLinks,...record}=subject;
 const conflicts=adminMergeConflicts(adminConflicts(person.nameConflicts),adminConflicts(subject.localizationConflicts));
 return {record:{...record,localizationConflicts:conflicts},subject};
}
function adminMergeConflicts(left,right){
 const out=[];
 for(const item of [...left,...right])if(item&&!out.some(have=>have.value===item.value&&have.reason===item.reason&&have.source===item.source))out.push(item);
 return out;
}
function adminProjection(programme,titles,people,clock,reviews){
 const films=[],seenFilms=new Set();
 const filmReviews=reviews&&typeof reviews.films==='object'&&!Array.isArray(reviews.films)?reviews.films:{};
 for(const film of Array.isArray(programme?.films)?programme.films:[]){
  const record=adminFilmRecord(film,titles,clock,filmReviews);
  if(!record||seenFilms.has(record.storedId))continue;
  seenFilms.add(record.storedId);films.push(record);
 }
 films.sort((left,right)=>left.storedId.localeCompare(right.storedId,'en'));
 const persons=[],personSubjects={},seenPeople=new Set();
 const personReviews=reviews&&typeof reviews.people==='object'&&!Array.isArray(reviews.people)?reviews.people:{};
 const embedded=[...(programme?.people?.directors||[]),...(programme?.people?.actors||[]),...(Array.isArray(programme?.films)?programme.films:[]).flatMap(film=>[...(film?.directors||[]),...(film?.actors||[])])];
 for(const person of embedded){
  const roleId=typeof person?.id==='string'?person.id:'';
  if(!roleId||seenPeople.has(roleId))continue;
  const built=adminPersonRecord(person,people,clock,personReviews);
  if(!built)continue;
  seenPeople.add(roleId);persons.push(built.record);personSubjects[built.subject.id]=built.subject;
 }
 persons.sort((left,right)=>left.roleId.localeCompare(right.roleId,'en'));
 return {films,people:persons,personSubjects};
}
// While the published EPG marker is d1, the pointer and the programme body come from D1.
// A missing document or a failed read does not fall through to another R2 generation.
// The body is the sealed document: no Admin answer uses a show field, so the shows Discovery assigned are not read (ADR 0248 decision 14, AIR-857).
// Dictionaries: canonical D1 only (AIR-819).
// PublishedEpg is absent in tests that load this file alone.
async function adminD1Programme(env){
 if(typeof PublishedEpg==='undefined'||typeof PublishedEpg.currentGeneration!=='function')return null;
 const live=await PublishedEpg.currentGeneration(env);
 if(!live)return null;
 const run=typeof live.programmeRunId==='string'&&ADMIN_RUN_ID.test(live.programmeRunId)?live.programmeRunId:null;
 if(!run)return {error:'programme_unavailable'};
 const body=await PublishedEpg.readDocument(env,run,'programme');
 if(!body||body.runId!==run)return {error:'programme_unavailable'};
 const again=await PublishedEpg.currentGeneration(env);
 if(!again||again.fence!==live.fence||again.programmeRunId!==run)return {moved:true};
 const programmeVersion=await adminDigest(JSON.stringify(body));
 const uploaded=typeof body.updatedAt==='string'&&body.updatedAt?body.updatedAt:null;
 return {
  run,
  pointer:{present:true,version:live.fence,etag:live.fence,uploaded,authority:'d1',body:{programmeRunId:run,phase:'published'}},
  programme:{present:true,version:programmeVersion,etag:programmeVersion,uploaded,body},
 };
}
// The snapshot read in the order the contract fixes: pointer, generation programme, pointer again, dictionaries. One retry
// when the pointer moved between the two reads; a second move is a failure, not a page of mixed generations.
async function adminLoadSnapshot(env,hasPin,passedGate){
 const bucket=env.BUCKET,cache=ADMIN_SNAPSHOT_CACHE;
 const filmPersonGate=passedGate!==undefined?passedGate:(typeof CanonicalCatalogReader==='undefined'?null:await CanonicalCatalogReader.catalogReaderGate(env));
 for(let attempt=1;attempt<=2;attempt++){
  const d1=await adminD1Programme(env);
  let pointer,run,programme;
  if(d1){
   if(d1.error)return {error:d1.error};
   if(d1.moved){if(attempt===1)continue;return {error:hasPin?'stale_pin':'programme_unavailable'};}
   pointer=d1.pointer;run=d1.run;programme=d1.programme;
  }else{
   pointer=await adminReadObject(bucket,EPG_GENERATION_KEY,null);
   run=pointer.present&&pointer.body?.phase==='published'&&typeof pointer.body.programmeRunId==='string'&&ADMIN_RUN_ID.test(pointer.body.programmeRunId)?pointer.body.programmeRunId:null;
   if(!run)return {error:'programme_unavailable'};
   programme=await adminReadObject(bucket,epgGenerationKey(run,'programme.json'),cache&&cache.tuple.programmeRunId===run?cache.programme:null);
   if(!programme.present||programme.body?.runId!==run)return {error:'programme_unavailable'};
   const again=await adminReadObject(bucket,EPG_GENERATION_KEY,null);
   if(!again.present||again.version!==pointer.version||again.body?.programmeRunId!==run){
    if(attempt===1)continue;
    return {error:hasPin?'stale_pin':'programme_unavailable'};
   }
  }
  const dictionaries=await adminLoadDictionaries(env,programme,filmPersonGate);
  const titles=dictionaries.titles,people=dictionaries.people;
  let reviews=null;
  if(typeof OwnerReview!=='undefined'&&typeof OwnerReview.loadSnapshotReviews==='function')reviews=await OwnerReview.loadSnapshotReviews(env,cache?.reviews||null);
  if(!reviews)reviews=await adminReadObject(bucket,'admin/owner-reviews.json',cache?.reviews||null);
  const tuple=adminTuple(run,pointer,programme,titles,people,reviews);
  if(cache&&adminSameTuple(cache.tuple,tuple))return cache;
  const programmeUpdatedAt=typeof programme.body.updatedAt==='string'&&programme.body.updatedAt?programme.body.updatedAt:programme.uploaded||(typeof pointer.body.publishedAt==='string'?pointer.body.publishedAt:null);
  const skewReasons=adminSkew(programmeUpdatedAt,filmPersonGate);
  const clockMs=adminClock(programmeUpdatedAt),clock=clockMs===null?null:new Date(clockMs).toISOString();
  const reviewBody=reviews.present&&reviews.body&&typeof reviews.body==='object'&&!Array.isArray(reviews.body)?reviews.body:{};
  const records=adminProjection(programme.body,titles.present&&titles.body&&typeof titles.body==='object'?titles.body:{},people.present&&people.body&&typeof people.body==='object'?people.body:{},clock,reviewBody);
  const snapshot={
   tuple,filmPersonGate,reviewEtag:reviews.etag||null,reviewCache:reviews.present?{version:reviews.version,body:reviews.body}:null,pointer:{version:pointer.version,body:pointer.body,...(pointer.authority?{authority:pointer.authority}:{})},programme:{version:programme.version,body:programme.body},titles:{version:titles.version,body:titles.body},people:{version:people.version,body:people.body},reviews:{version:reviews.version,body:reviews.present?reviews.body:null,present:reviews.present},records,
   info:{programmeRunId:run,programmeUpdatedAt,titlesUpdatedAt:null,peopleUpdatedAt:null,skew:skewReasons.length>0,skewReasons,films:records.films.length,people:records.people.length},
  };
  ADMIN_SNAPSHOT_CACHE=snapshot;
  return snapshot;
 }
 return {error:'programme_unavailable'};
}
function adminError(error,status){return json({error},status);}
// AIR-936/AIR-940 (ADR 0243 S8/S10): Admin free-text and id Film search and detail by film.id over the shared canonical read contract. Both routes are
// separate from the snapshot routes above: they never call adminLoadSnapshot for search, add no resolver, index or cache, and write nothing.
// Catalogue Film search is GET /api/admin/film-search. GET /api/admin/films?q= without a quality queue is refused. Queue listing and queue-scoped
// snapshot search stay. SEARCH: the reader's own answer, body and status unchanged (`film-search/1`), so Admin and Main receive one contract for one request.
async function adminCanonicalSearch(env,url){
 if(typeof FilmSearchReader==='undefined'||typeof FilmSearchReader.filmSearchResponse!=='function')return json({contract:'film-search/1',error:{code:'unavailable',reason:'reader_unloaded'}},503);
 const answered=await FilmSearchReader.filmSearchResponse(env,Object.fromEntries(url.searchParams.entries()),{availability:(searchEnv,options)=>AvailabilityReader.openAvailabilityWindow(searchEnv,options)});
 return json(answered.body,answered.http);
}
// ---- the review record (AIR-1027, ADR 0273 slice S5): a point read of one Film, never the programme snapshot ----
// The owner-review document with the revision the title review writes against. The R2 object answers only for the explicit local stand-in, as in the snapshot.
async function adminLoadReviews(env){
 let reviews=null;
 if(typeof OwnerReview!=='undefined'&&typeof OwnerReview.loadSnapshotReviews==='function')reviews=await OwnerReview.loadSnapshotReviews(env);
 return reviews||await adminReadObject(env.BUCKET,'admin/owner-reviews.json',null);
}
// The Film record the review shows and changes, from the owning facts. The effective title is the shared display title; the variants are persisted ones only (effective, original, `film_alias` rows,
// owner-stored aliases). Nothing comes from the programme document or the built-in dictionary. `id` and the overlay follow the stored member key, as the stored reviews do.
// `updatedAt` stays null: the version token covers the localization envelope and must not move between two reads of the same facts.
function adminReviewRecord(found,entry){
 const {facts,key}=found,{tier,value,source}=facts.title;
 const status=tier==='owner'||tier==='reviewed'?'reviewed':tier==='automatic'?'provisional':'missing';
 const authority=tier==='owner'?'owner':null;
 const localization=dimensionState('localization',{status,updatedAt:null,source:tier==='owner'?'owner':source,value,provenance:value===null?null:{value,...(authority?{authority}:{})}});
 const proven=scheme=>facts.externalIds.find(item=>item.scheme===scheme&&item.trusted&&!item.conflicting);
 const tmdb=proven('tmdb')||proven('tmdb_tv');
 const original=facts.originalTitle;
 const variants=[...(original?[{value:original,provenance:{source:'letterboxd'}}]:[]),...found.aliases].filter(alias=>alias.value&&alias.value!==value).map(alias=>({kind:'title',value:alias.value,provenance:alias.provenance}));
 return adminApplyOwnerFilm({contractVersion:DOMAIN_CONTRACT_VERSION,id:canonicalFilmId(key),canonicalIdentity:facts.identity.status==='resolved'&&tmdb?tmdb.scheme+':'+tmdb.value:null,externalIds:facts.externalIds,
  aliases:mergeAliases([],variants),originalTitle:original,epgTitle:null,
  // The reader's conflicts only (AIR-1024): an owner conflict and stored rows that involve a human decision. The title review copies them into the owner review.
  localizationConflicts:adminConflicts(facts.localizationConflicts),
  identity:dimensionState('identity',{status:facts.identity.status}),metadata:{dimension:'metadata',status:facts.metadata.status,nextAction:'none'},localization,redirects:[],storedId:key,preferred:value,year:facts.year},entry);
}
// {filmId} or {storedId} -> {state:'member', record, reviews} | {state:'not_member'} | {state:'ambiguous'}. The reviews are read FIRST: a write between the two reads fails the compare-and-set.
async function adminReviewSubject(env,subject){
 const reviews=await adminLoadReviews(env);
 const found=await AdminLiveReader.readAdminLiveReview(env,subject);
 if(found.state!=='member')return found;
 const films=reviews.present&&reviews.body&&typeof reviews.body.films==='object'&&!Array.isArray(reviews.body.films)?reviews.body.films:{};
 return {state:'member',record:adminReviewRecord(found,films?.[found.key]),reviews};
}
// The review record (review overlay and review actions) of one canonical Film, attached only when the subject is proven:
//  - exactly one `programme` member of the current published run maps to the Film; none is `not_in_snapshot`, several is `ambiguous_review_subject`: no action target is ever chosen among them;
//  - the member's stored key is resolved through the existing typed identity read and must name the same canonical Film;
//  - that read and the one the detail verdict was built on are fenced again after the record, so a claim moved in between withdraws the overlay.
// Any failed proof leaves the canonical verdict untouched with a typed `unavailable` review and no record, so no owner action is exposed. There is no pin: a `pin` of an older page is ignored.
async function adminCanonicalReview(env,verdict,witness){
 const refuse=reason=>({state:'unavailable',reason});
 try{
  const subject=await adminReviewSubject(env,{filmId:verdict.filmId});
  if(subject.state==='not_member')return {state:'not_in_snapshot'};
  // The card says which of the two it is: a repeat helps with neither.
  if(subject.state==='ambiguous')return refuse(subject.ownerEntries?'two_owner_entries':'ambiguous_review_subject');
  const record=subject.record;
  if(typeof FilmAggregateResolver==='undefined')return refuse('review_identity_unproven');
  const proof=await FilmAggregateResolver.resolveFilmIdentity(env,record.storedId,{budget:FilmAggregateResolver.createStatementBudget()});
  if(!proof||(proof.verdict!=='found'&&proof.verdict!=='redirected')||proof.filmId!==verdict.filmId)return refuse('review_identity_mismatch');
  if(!witness||typeof FilmAggregateResolver.fenceFilmIdentity!=='function')return refuse('review_identity_unproven');
  const closing=FilmAggregateResolver.createStatementBudget();
  if(!closing.reserve(2*FilmAggregateResolver.IDENTITY_FENCE_STATEMENTS))return refuse('budget_exceeded');
  for(const resolution of [witness,proof]){
   const fenced=await FilmAggregateResolver.fenceFilmIdentity(env,resolution,closing);
   if(!fenced.ok)return refuse(fenced.reason==='identity_moved'?'identity_moved':'review_identity_unproven');
  }
  return {state:'member',item:{...record,titleReview:adminTitleReview(record)}};
 }catch(error){
  return refuse(typeof error?.code==='string'?error.code:'snapshot_unavailable');
 }
}
// DETAIL: the shared identity verdict and display title (`film-detail/1`) plus the Film's aliases from the same canonical read the verdict's
// sections make (captured, not read twice). A conflict or unverified verdict carries only the resolver's reason code, never a competing id.
async function adminCanonicalDetail(env,segment){
 if(typeof FilmDetailRoute==='undefined'||typeof FilmDetailRoute.filmDetailVerdict!=='function')return json({contract:'admin-film-detail/1',verdict:{verdict:'unavailable',reason:'route_unloaded'}},503);
 let captured=null;
 const deps=typeof CanonicalReadModel!=='undefined'&&typeof CanonicalReadModel.readFilms==='function'
  ?{readFilms:async(readEnv,ids,options)=>{const read=await CanonicalReadModel.readFilms(readEnv,ids,options);captured=read?.items?.get?.(ids[0])||null;return read;}}
  :{};
 // The detail resolution is kept internally (never on the public body) so the overlay can fence it again at its closing boundary.
 let witness=null;
 if(typeof FilmAggregateResolver!=='undefined'&&typeof FilmAggregateResolver.resolveFilmIdentity==='function'&&typeof FilmAggregateResolver.createStatementBudget==='function'){
  const budget=FilmAggregateResolver.createStatementBudget();
  if(budget.reserve(FilmAggregateResolver.IDENTITY_FENCE_STATEMENTS)){
   deps.budget=budget;
   deps.identity=async input=>{witness=await FilmAggregateResolver.resolveFilmIdentity(env,input,{budget});return witness;};
  }
 }
 const verdict=await FilmDetailRoute.filmDetailVerdict(env,segment,deps);
 const body={contract:'admin-film-detail/1',verdict};
 if(verdict.verdict==='found'||verdict.verdict==='redirected'){
  body.aliases=captured&&captured.id===verdict.filmId&&Array.isArray(captured.aliases)?captured.aliases:null;
  body.review=await adminCanonicalReview(env,verdict,witness);
 }
 return json(body,verdict.apiStatus);
}
// AIR-982 S4 (ADR 0270 decision 5): Admin Person search, detail and paginated filmography over the shared `person-search/1` reader and the S7 canonical Person reader. Like the Film routes these never call
// adminLoadSnapshot, add no resolver, index or cache, write nothing and call no provider. Every route requires the Person authority mode `canonical`: any other mode is a typed `unavailable` /
// `person_authority_legacy`, never a programme fallback. The legacy `people` routes below stay for the queues, health and programme-subject views.
async function adminPersonSearch(env,url){
 if(typeof PersonSearchReader==='undefined'||typeof PersonSearchReader.personSearchResponse!=='function')return json({contract:'person-search/1',error:{code:'unavailable',reason:'reader_unloaded'}},503);
 const answered=await PersonSearchReader.personSearchResponse(env,Object.fromEntries(url.searchParams.entries()),{requireCanonical:true});
 return json(answered.body,answered.http);
}
async function adminPersonDetail(env,segment,url,filmography){
 if(typeof PersonDetailRoute==='undefined')return json({contract:filmography?'admin-person-filmography/1':'admin-person-detail/1',verdict:'unavailable',reason:'route_unloaded'},503);
 const verdict=filmography?await PersonDetailRoute.personFilmographyResponse(env,segment,url.searchParams,{requireCanonical:true}):await PersonDetailRoute.personDetailVerdict(env,segment,{requireCanonical:true});
 const {apiStatus,...body}=verdict;
 return json(body,apiStatus);
}
// AIR-1024 / ADR 0273 slice S2: the Film quality queues of `GET /api/admin/overview` and `GET /api/admin/films`, read live from the owning D1 facts over the programme of the current published run.
// The facts are `AdminLiveReader`'s and the predicates `AdminQuery`'s: this code states no rule about a Film. No snapshot, pin or data version; a keyset cursor over the stored member key. SELECTs only.
// The queue card of a Film is the canonical Film card (`film-id/<film.id>`).
const ADMIN_LIVE_FILM_CURSOR='admin-live-films/1';
// ADR 0245 owns the facts of these two; Admin does not read them, so they are visible and unavailable, never zero.
const ADMIN_LIVE_FILM_UNAVAILABLE={'fingerprint-not-current':'predictions_domain_not_read','prediction-not-current':'predictions_domain_not_read'};
const adminLiveLoaded=()=>typeof AdminLiveReader!=='undefined';
// AIR-1026 / ADR 0273 slice S4: every queue answers over the programme (default) or, asked explicitly, over all catalogue.
function adminLivePopulation(params){
 const value=params.get('population');
 return value===null||value==='programme'?'programme':value==='all'?'all':null;
}
// Over all catalogue only these Film queues have a number; title and name queues and the Person external-id conflict are opened and walked without one.
const ADMIN_LIVE_ALL_COUNTED=['identity-unresolved','metadata-missing','metadata-failed','external-id-conflict'];
async function adminLiveCatalogueOverview(env){
 const codes=[...ADMIN_FILM_QUEUES,...ADMIN_UNAVAILABLE_QUEUES];
 const film=(code,fields)=>({code,kind:'film',...fields}),person=(code,fields)=>({code,kind:'person',...fields});
 if(!adminLiveLoaded())return json({population:'all',counts:{films:null,people:null},queues:[...codes.map(code=>film(code,{count:null,unavailable:ADMIN_LIVE_FILM_UNAVAILABLE[code]||'reader_unloaded'})),...ADMIN_PERSON_QUEUES.map(code=>person(code,{count:null,unavailable:'reader_unloaded'}))],unavailableQueues:ADMIN_UNAVAILABLE_QUEUES});
 const read=await AdminLiveReader.countAdminLiveCatalogue(env);
 const films=codes.map(code=>{
  const reason=ADMIN_LIVE_FILM_UNAVAILABLE[code]||read.unavailable[code];
  if(reason)return film(code,{count:null,unavailable:reason});
  if(!ADMIN_LIVE_ALL_COUNTED.includes(code))return film(code,{count:null,uncounted:true});
  return film(code,{count:read.counts[code],...(code==='metadata-failed'?{evaluated:read.evaluated,population:read.films}:{})});
 });
 const people=ADMIN_PERSON_QUEUES.map(code=>person(code,read.personUnavailable?{count:null,unavailable:read.personUnavailable}:{count:null,uncounted:true}));
 return json({population:'all',counts:{films:read.films,people:read.people},filmRead:{runId:null,readAt:read.readAt},personRead:{runId:null,readAt:read.readAt},queues:[...films,...people],unavailableQueues:ADMIN_UNAVAILABLE_QUEUES});
}
// The search inside a queue over all catalogue (ADR 0273 section 4): one page of the shared search reader, then the queue predicate over the records it named. The queue's cursor carries the reader's own.
// -> {ids, next, typed} | {unavailable: reason} | {refused: Response}
// `typed`: identity verdicts of an id query that name no Film (conflict, unreadable, unverified, cycle, retired). They are shown as they are: without them the page would read as "nothing found".
// A proven absence or a malformed id is an honest empty answer.
const ADMIN_LIVE_EMPTY_VERDICTS=['absent','invalid'];
async function adminLiveSearchPage(env,kind,query,after,limit){
 // The shared reader browses a query with no letters or digits; inside a queue that text matches nothing.
 if(!AdminQuery.queryHasText(query))return {ids:[],next:null,typed:[]};
 const request={q:query,limit,...(after===null?{}:{cursor:after})};
 const answered=kind==='film'?await FilmSearchReader.filmSearchResponse(env,request):await PersonSearchReader.personSearchResponse(env,request,{requireCanonical:true});
 const {http,body}=answered;
 if(http===200){
  const idOf=item=>kind==='film'?item.filmId??item.film?.filmId:item.personId??item.person?.personId;
  const ids=body.items.map(idOf).filter(Boolean);
  const typed=kind!=='film'?[]:body.items.filter(item=>item.kind==='identity'&&!idOf(item)&&!ADMIN_LIVE_EMPTY_VERDICTS.includes(item.verdict)).map(item=>({verdict:item.verdict,reason:item.reason??null,requested:item.requested??null}));
  return {ids:[...new Set(ids)],next:body.next??null,typed};
 }
 if(body.state==='unavailable')return {unavailable:body.reason};
 if(http===409||body.error?.code==='cursor_mismatch'||body.error?.code==='invalid_cursor')return {refused:adminError('stale_cursor',400)};
 if(http===400)return {refused:adminError('invalid_query',400)};
 return {unavailable:body.error?.reason||'search_unavailable'};
}
// Two members of one Film are one row.
function adminLiveDistinct(records){
 const seen=new Set();
 return records.filter(record=>!seen.has(record.id)&&seen.add(record.id));
}
function adminLiveFilmRow(record){
 const {id,storedId,filmId,mapping,preferred,originalTitle,epgTitle,year,localization,identity,metadata,localizationConflicts,externalIds,collision}=record;
 return {live:true,id,storedId,filmId,mapping,preferred:preferred??null,originalTitle:originalTitle??null,epgTitle:epgTitle??null,year:year??null,localization:localization??null,identity:identity??null,metadata:metadata??null,
  localizationConflicts:localizationConflicts||[],externalIds:externalIds||[],...(collision?{collision:true}:{})};
}
// The Film half of the overview. A count is the number of distinct records the queue's list would serve; a predicate that could not be read is `count:null` with its reason.
async function adminLiveFilmOverview(env,source){
 const unavailableOf=(reason,code)=>({code,kind:'film',count:null,unavailable:ADMIN_LIVE_FILM_UNAVAILABLE[code]||reason});
 const codes=[...ADMIN_FILM_QUEUES,...ADMIN_UNAVAILABLE_QUEUES];
 if(!adminLiveLoaded())return {films:null,runId:null,readAt:null,queues:codes.map(code=>unavailableOf('reader_unloaded',code))};
 const read=await AdminLiveReader.readAdminLiveProgramme(env,{kind:'film',programmeInputs:false,source});
 const records=adminLiveDistinct(read.items),counts=AdminQuery.filmQueueCounts(records);
 const queues=codes.map(code=>{
  const reason=ADMIN_LIVE_FILM_UNAVAILABLE[code]||read.unavailable[code];
  if(reason)return unavailableOf(reason,code);
  // `metadata-failed` covers only the Films the enrichment producer has a state for: the answer says how many of the population that is.
  return {code,kind:'film',count:counts[code],...(code==='metadata-failed'?{evaluated:records.filter(record=>record.metadata?.enrichmentState===true).length,population:records.length}:{})};
 });
 return {films:records.length,runId:read.runId,readAt:read.readAt,queues};
}
function adminLiveEncodeCursor(value){
 return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value)))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
function adminLiveDecodeCursor(raw,bound){
 try{
  const text=atob(raw.replaceAll('-','+').replaceAll('_','/'));
  const value=JSON.parse(new TextDecoder().decode(Uint8Array.from(text,char=>char.charCodeAt(0))));
  return Object.keys(bound).every(name=>value?.[name]===bound[name])&&typeof value.after==='string'&&value.after?value.after:null;
 }catch{return null;}
}
// One page: at most ADMIN_LIVE_BATCH members after the cursor are examined, so a page may be empty and still have a next cursor. The programme document is read only for a queue-scoped search, whose inputs
// (EPG title, programme aliases) no owning fact holds. A `pin` of an older tab is ignored.
async function adminLiveFilmQueue(env,url){
 const params=url.searchParams;
 let limit=ADMIN_LIMIT_DEFAULT,query=null;
 if(params.has('limit')){const raw=params.get('limit');if(!/^(?:[1-9]|1\d|2[0-5])$/.test(raw))return adminError('invalid_limit',400);limit=Number(raw);}
 if(params.has('q')){query=params.get('q');if(query.trim()===''||query.length>ADMIN_QUERY_MAX)return adminError('invalid_query',400);}
 const queue=params.get('queue');
 // Catalogue Film search is `film-search`: without a queue there is no list here.
 if(queue===null)return adminError('invalid_query',400);
 if(!ADMIN_FILM_QUEUES.includes(queue)&&!ADMIN_UNAVAILABLE_QUEUES.includes(queue))return adminError('unknown_queue',400);
 const population=adminLivePopulation(params);
 if(population===null)return adminError('invalid_population',400);
 const bound={v:ADMIN_LIVE_FILM_CURSOR,route:'films',population,queue,query,limit};
 let after=null;
 if(params.has('cursor')){
  const raw=params.get('cursor');
  after=raw&&raw.length<=ADMIN_CURSOR_MAX?adminLiveDecodeCursor(raw,bound):null;
  if(after===null)return adminError('stale_cursor',400);
 }
 const base={kind:'film',population,queue,query,limit};
 const unavailable=reason=>json({...base,runId:null,readAt:new Date().toISOString(),items:[],nextCursor:null,unavailable:{reason}});
 if(ADMIN_LIVE_FILM_UNAVAILABLE[queue])return unavailable(ADMIN_LIVE_FILM_UNAVAILABLE[queue]);
 if(!adminLiveLoaded())return json({error:'storage_unavailable',reason:'reader_unloaded'},503);
 const searched=population==='all'&&query!==null;
 try{
  // ADR 0296 amendment: «Нет названия по-русски» over all catalogue is served most useful first.
  if(population==='all'&&queue==='localization-missing'&&query===null){
   const untitled=await AdminLiveReader.readAdminLiveUntitled(env,{after,limit});
   if(untitled.unavailable[queue])return unavailable(untitled.unavailable[queue]);
   return json({...base,runId:null,readAt:untitled.readAt,examined:untitled.examined,items:AdminQuery.filmQueueMatches(untitled.items,queue,null).map(adminLiveFilmRow),nextCursor:untitled.next===null?null:adminLiveEncodeCursor({...bound,after:untitled.next})});
  }
  let members,typed=[];
  if(searched){
   const page=await adminLiveSearchPage(env,'film',query,after,limit);
   if(page.refused)return page.refused;
   if(page.unavailable)return unavailable(page.unavailable);
   typed=page.typed;
   members={runId:null,readAt:new Date().toISOString(),items:page.ids.map(id=>({key:id,filmId:id,mapping:'mapped'})),next:page.next};
  }else members=await AdminLiveReader.readAdminLivePopulation(env,{kind:'film',population,after});
  const facts=await AdminLiveReader.readAdminLiveFilms(env,members.items,{runId:query===null?null:members.runId,readAt:members.readAt});
  if(facts.unavailable[queue])return unavailable(facts.unavailable[queue]);
  // A search page of the shared reader is already matched by text: only the predicate is left, and every match of the page is served (the reader's page is its bound).
  const found=AdminQuery.filmQueueMatches(adminLiveDistinct(facts.items),queue,searched?null:query);
  const items=searched?found:found.slice(0,limit);
  const cut=!searched&&found.length>limit;
  const next=cut?items[limit-1].storedId:members.next;
  // A page cut at the limit counts the members up to its cursor only: the next page examines the rest.
  const examined=cut?members.items.findIndex(member=>member.key===next)+1:members.items.length;
  return json({...base,runId:members.runId,readAt:members.readAt,examined,...(typed.length?{typed}:{}),items:items.map(adminLiveFilmRow),nextCursor:next===null?null:adminLiveEncodeCursor({...bound,after:next})});
 }catch(error){
  const refused=adminStorageRefusal(error);if(refused)return refused;
  if(error?.code==='programme_unavailable')return adminError('programme_unavailable',503);
  return adminError('storage_unavailable',503);
 }
}
// AIR-1025 / ADR 0273 slice S3: the Person quality queues, read live the same way. Programme People are listed by canonical Person id; the queue card is the canonical Person card (`person-id/<id>`).
// Both reads require the canonical Person authority: in any other mode a queue is visible and `unavailable`, never a programme fallback and never zero.
const ADMIN_LIVE_PERSON_CURSOR='admin-live-people/1';
function adminLivePersonRow(record){
 const {id,preferred,original,localization,localizationConflicts,externalIds,collision}=record;
 return {live:true,canonicalPerson:true,id,personId:id,preferred:preferred??null,original:original??null,localization:localization??null,
  localizationConflicts:localizationConflicts||[],externalIds:externalIds||[],...(collision?{collision:true}:{})};
}
async function adminLivePersonOverview(env,source){
 const unavailableOf=(reason,code)=>({code,kind:'person',count:null,unavailable:reason});
 const none=reason=>({people:null,runId:null,readAt:null,queues:ADMIN_PERSON_QUEUES.map(code=>unavailableOf(reason,code))});
 if(!adminLiveLoaded())return none('reader_unloaded');
 let read;
 try{read=await AdminLiveReader.readAdminLiveProgramme(env,{kind:'person',counting:true,source});}
 catch(error){if(error?.code==='person_authority_legacy')return none(error.code);throw error;}
 const records=read.items.filter(record=>!record.state),counts=AdminQuery.personQueueCounts(records);
 return {people:records.length,runId:read.runId,readAt:read.readAt,queues:ADMIN_PERSON_QUEUES.map(code=>read.unavailable[code]?unavailableOf(read.unavailable[code],code):{code,kind:'person',count:counts[code]})};
}
async function adminLivePersonQueue(env,url){
 const params=url.searchParams;
 let limit=ADMIN_LIMIT_DEFAULT,query=null;
 if(params.has('limit')){const raw=params.get('limit');if(!/^(?:[1-9]|1\d|2[0-5])$/.test(raw))return adminError('invalid_limit',400);limit=Number(raw);}
 if(params.has('q')){query=params.get('q');if(query.trim()===''||query.length>ADMIN_QUERY_MAX)return adminError('invalid_query',400);}
 const queue=params.get('queue');
 if(ADMIN_UNAVAILABLE_QUEUES.includes(queue))return adminError('queue_unavailable',400);
 if(!ADMIN_PERSON_QUEUES.includes(queue))return adminError('unknown_queue',400);
 const population=adminLivePopulation(params);
 if(population===null)return adminError('invalid_population',400);
 const bound={v:ADMIN_LIVE_PERSON_CURSOR,route:'people',population,queue,query,limit};
 let after=null;
 if(params.has('cursor')){
  const raw=params.get('cursor');
  after=raw&&raw.length<=ADMIN_CURSOR_MAX?adminLiveDecodeCursor(raw,bound):null;
  if(after===null)return adminError('stale_cursor',400);
 }
 const base={kind:'person',population,queue,query,limit};
 const unavailable=reason=>json({...base,runId:null,readAt:new Date().toISOString(),items:[],nextCursor:null,unavailable:{reason}});
 if(!adminLiveLoaded())return json({error:'storage_unavailable',reason:'reader_unloaded'},503);
 try{
  if(population==='all'&&query!==null){
   const found=await adminLiveSearchPage(env,'person',query,after,limit);
   if(found.refused)return found.refused;
   if(found.unavailable)return unavailable(found.unavailable);
   const read=await AdminLiveReader.readAdminLivePeople(env,found.ids);
   if(read.unavailable[queue])return unavailable(read.unavailable[queue]);
   return json({...base,runId:null,readAt:read.readAt,examined:found.ids.length,total:null,items:AdminQuery.personQueueMatches(read.items,queue,null).map(adminLivePersonRow),nextCursor:found.next===null?null:adminLiveEncodeCursor({...bound,after:found.next})});
  }
  const page=await AdminLiveReader.readAdminLivePersonQueue(env,{queue,population,query,after,limit,matches:(records,text)=>AdminQuery.personQueueMatches(records,queue,text)});
  if(page.unavailable[queue])return unavailable(page.unavailable[queue]);
  return json({...base,runId:page.runId,readAt:page.readAt,examined:page.examined,total:page.total,items:page.items.map(adminLivePersonRow),nextCursor:page.next===null?null:adminLiveEncodeCursor({...bound,after:page.next})});
 }catch(error){
  if(error?.code==='person_authority_legacy')return unavailable(error.code);
  const refused=adminStorageRefusal(error);if(refused)return refused;
  if(error?.code==='programme_unavailable')return adminError('programme_unavailable',503);
  return adminError('storage_unavailable',503);
 }
}
// The overview reads no snapshot: both halves are live (ADR 0273 S2 and S3).
async function adminLiveOverview(env,url){
 const population=adminLivePopulation(url.searchParams);
 if(population===null)return adminError('invalid_population',400);
 try{
  if(population==='all')return await adminLiveCatalogueOverview(env);
  // One read of the run, its members and the owner reviews for both halves (AIR-1037).
  const source=adminLiveLoaded()?AdminLiveReader.adminLiveProgrammeSource(env):undefined;
  const [films,people]=await Promise.all([adminLiveFilmOverview(env,source),adminLivePersonOverview(env,source)]);
  return json({counts:{films:films.films,people:people.people},filmRead:{runId:films.runId,readAt:films.readAt},personRead:{runId:people.runId,readAt:people.readAt},queues:[...films.queues,...people.queues],unavailableQueues:ADMIN_UNAVAILABLE_QUEUES});
 }catch(error){
  const refused=adminStorageRefusal(error);if(refused)return refused;
  if(error?.code==='programme_unavailable')return adminError('programme_unavailable',503);
  return adminError('storage_unavailable',503);
 }
}
async function adminLivePersonDuplicates(env){
 if(!adminLiveLoaded())return adminError('storage_unavailable',503);
 try{return json({contract:'admin-person-duplicates/1',...await AdminLiveReader.readAdminLivePersonDuplicates(env)});}
 catch(error){
  const refused=adminStorageRefusal(error);if(refused)return refused;
  if(error?.code==='programme_unavailable')return adminError('programme_unavailable',503);
  return adminError('storage_unavailable',503);
 }
}
async function adminReadRoute(request,env,url){
 if(request.method!=='GET')return adminError('method_not_allowed',405);
 const rest=url.pathname.slice('/api/admin/'.length);
 if(rest==='film-search'){
  try{return await adminCanonicalSearch(env,url);}
  catch(error){return json({contract:'film-search/1',error:{code:'unavailable',reason:'film_search_unavailable'}},503);}
 }
 if(rest.startsWith('film-id/')){
  const segment=rest.slice('film-id/'.length);
  if(!segment||segment.includes('/'))return adminError('not_found',404);
  try{return await adminCanonicalDetail(env,segment);}
  catch(error){return json({contract:'admin-film-detail/1',verdict:{verdict:'unavailable',reason:'canonical_read_unavailable'}},503);}
 }
 if(rest==='person-search'){
  try{return await adminPersonSearch(env,url);}
  catch(error){return json({contract:'person-search/1',error:{code:'unavailable',reason:'person_search_unavailable'}},503);}
 }
 if(rest.startsWith('person-id/')){
  const parts=rest.slice('person-id/'.length).split('/');
  const filmography=parts.length===2&&parts[1]==='filmography';
  if(!parts[0]||(parts.length!==1&&!filmography))return adminError('not_found',404);
  try{return await adminPersonDetail(env,parts[0],url,filmography);}
  catch(error){return json({contract:filmography?'admin-person-filmography/1':'admin-person-detail/1',verdict:'unavailable',reason:'person_read_unavailable'},503);}
 }
 // ADR 0273 (AIR-1024): the Film queues are read live from the owning facts, without a snapshot or a pin.
 if(rest==='films')return adminLiveFilmQueue(env,url);
 // ADR 0273 (AIR-1025): so are the Person queues and the overview. `people` without a queue and `people/<id>` stay on the snapshot until slice S9.
 if(rest==='people'&&url.searchParams.has('queue'))return adminLivePersonQueue(env,url);
 if(rest==='overview')return adminLiveOverview(env,url);
 // AIR-1113: the duplicate candidates, computed on read. Matched before `people/<id>`.
 if(rest==='people/duplicates')return adminLivePersonDuplicates(env);
 let kind=null,id=null;
 if(rest==='people')kind='person';
 else if(rest.startsWith('films/')){kind='film';id=rest.slice('films/'.length);}
 else if(rest.startsWith('people/')){kind='person';id=rest.slice('people/'.length);}
 else return adminError('not_found',404);
 if(id!==null){
  try{id=decodeURIComponent(id);}catch{return adminError('not_found',404);}
  if(!id||id.length>ADMIN_ID_MAX)return adminError('not_found',404);
 }
 const params=url.searchParams;
 let pin=null;
 if(params.has('pin')){pin=adminDecodePin(params.get('pin'));if(!pin)return adminError('invalid_pin',400);}
 let limit=ADMIN_LIMIT_DEFAULT,query=null,cursor=null;
 if(kind&&id===null){
  if(params.has('limit')){const raw=params.get('limit');if(!/^(?:[1-9]|1\d|2[0-5])$/.test(raw))return adminError('invalid_limit',400);limit=Number(raw);}
  if(params.has('q')){query=params.get('q');if(query.trim()===''||query.length>ADMIN_QUERY_MAX)return adminError('invalid_query',400);}
  if(query===null)return adminError('invalid_query',400);
  if(params.has('cursor')){cursor=params.get('cursor');if(!cursor||cursor.length>ADMIN_CURSOR_MAX)return adminError('stale_cursor',400);}
 }
 let snapshot;
 try{snapshot=await adminLoadSnapshot(env,pin!==null);}
 catch(error){const refused=adminStorageRefusal(error);if(refused)return refused;if(error?.code==='owner_review_unavailable')return json({error:'storage_unavailable',reason:'owner_review_unavailable'},503);return adminError('storage_unavailable',503);}
 if(snapshot.error)return adminError(snapshot.error,snapshot.error==='stale_pin'?409:503);
 if(pin&&!adminSameTuple(pin,snapshot.tuple))return adminError('stale_pin',409);
 const finish=async(body,status)=>adminFinish(env,snapshot.filmPersonGate,json(body,status));
 try{
  const base={pin:adminEncodePin(snapshot.tuple),snapshot:snapshot.info};
  const {films,people}=snapshot.records;
  if(id!==null){
   const item=kind==='film'?AdminQuery.getFilm(films,id):AdminQuery.getPerson(people,id);
   if(!item)return await finish({...base,error:'not_found'},404);
   if(kind==='film'){
    // AIR-1027: the Film page no longer calls this route (AIR-1024), but it still answers `titleReview`, and the title review POST checks that version. It comes from the same point read. No subject or an unreadable one: no form.
    let titleReview=null;
    try{const subject=await adminReviewSubject(env,{storedId:item.storedId});if(subject.state==='member')titleReview=adminTitleReview(subject.record);}catch{titleReview=null;}
    return await finish({...base,kind,item:{...item,titleReview}});
   }
   // AIR-982: in canonical authority mode the snapshot name review is retired (the same predicate as its POST), so the record carries no `nameReview` and tells the page to open the canonical Person card.
   if(kind==='person'&&typeof CanonicalPersonOwnerPreview!=='undefined'&&await CanonicalPersonOwnerPreview.canonicalMode(env))return await finish({...base,kind,item:{...item,canonicalPerson:true}});
   if(kind==='person'&&typeof personNameState==='function'){
    const subjects=snapshot.records.personSubjects||{};
    const subject=subjects[item.id]||item;
    return await finish({...base,kind,item:{...item,nameReview:personNameState(subject,Object.values(subjects))}});
   }
   return await finish({...base,kind,item});
  }
  const options={limit};
  if(cursor!==null){const inner=adminDecodeCursor(cursor,snapshot.tuple);if(!inner)return adminError('stale_cursor',400);options.cursor=inner;}
  const result=AdminQuery.searchPeople(people,{...options,query});
  if(result.error)return adminError(result.error,400);
  return await finish({...base,kind,query,queue:null,limit,items:result.items,nextCursor:result.nextCursor?adminEncodeCursor(snapshot.tuple,result.nextCursor):null});
 }catch(error){const refused=adminStorageRefusal(error);if(refused)return refused;if(error?.code==='programme_unavailable')return adminError('programme_unavailable',503);throw error;}
}
