// Owner-only read API behind the existing Cloudflare Access application: GET /api/admin/*. Every answer is composed, at request time, from the facts of
// their owning domains in D1 (ADR 0273): there is no Admin snapshot, pin or Admin-owned read model. No Admin read opens the published programme
// document (ADR 0273 amendment 9). Nothing here writes, starts work or calls another service.
// The contract is docs/reference/api/admin.md; the read model is docs/reference/domain/admin-read-contract.md.
const ADMIN_FILM_PERSON_REFUSALS=['film_person_held','film_person_unavailable','film_person_generation_moved','canonical_read_unavailable','canonical_read_not_authoritative'];
const adminStorageRefusal=error=>ADMIN_FILM_PERSON_REFUSALS.includes(error?.code)?json({error:'storage_unavailable',reason:error.code},503):null;
const ADMIN_LIMIT_DEFAULT=25,ADMIN_QUERY_MAX=200,ADMIN_CURSOR_MAX=4000,ADMIN_ID_MAX=200;
const ADMIN_FILM_QUEUES=['localization-missing','localization-provisional','localization-conflict','identity-unresolved','metadata-missing','metadata-failed','external-id-conflict'];
const ADMIN_PERSON_QUEUES=['localization-missing','localization-provisional','localization-conflict','external-id-conflict'];
// The live Film facts carry no fingerprint or prediction state; those queues live in facts this read does not load.
const ADMIN_UNAVAILABLE_QUEUES=['fingerprint-not-current','prediction-not-current'];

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
function adminConflicts(list){
 return (Array.isArray(list)?list:[]).filter(item=>item&&typeof item==='object').map(item=>({value:item.value??null,source:item.source??null,reason:item.reason??null,authority:item.authority??null}));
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
function adminError(error,status){return json({error},status);}
// AIR-936/AIR-940 (ADR 0243 S8/S10): Admin free-text and id Film search and detail by film.id over the shared canonical read contract. Both routes add
// no resolver, index or cache, and write nothing. Catalogue Film search is GET /api/admin/film-search; GET /api/admin/films is the quality queues only.
// SEARCH: the reader's own answer, body and status unchanged (`film-search/1`), so Admin and Main receive one contract for one request.
async function adminCanonicalSearch(env,url){
 if(typeof FilmSearchReader==='undefined'||typeof FilmSearchReader.filmSearchResponse!=='function')return json({contract:'film-search/1',error:{code:'unavailable',reason:'reader_unloaded'}},503);
 const answered=await FilmSearchReader.filmSearchResponse(env,Object.fromEntries(url.searchParams.entries()),{availability:(searchEnv,options)=>AvailabilityReader.openAvailabilityWindow(searchEnv,options)});
 return json(answered.body,answered.http);
}
// ---- the review record (AIR-1027, ADR 0273 slice S5): a point read of one Film, never the programme document ----
// The owner-review document with the revision the title review writes against. The R2 object answers only for the explicit local stand-in.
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
   deps.followReplaced=true;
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
// AIR-982 S4 (ADR 0270 decision 5): Admin Person search, detail and paginated filmography over the shared `person-search/1` reader and the S7 canonical Person reader. Like the Film routes these
// add no resolver, index or cache, write nothing and call no provider. Every route requires the Person authority mode `canonical`: any other mode is a typed `unavailable` /
// `person_authority_legacy`, never a programme fallback.
async function adminPersonSearch(env,url){
 if(typeof PersonSearchReader==='undefined'||typeof PersonSearchReader.personSearchResponse!=='function')return json({contract:'person-search/1',error:{code:'unavailable',reason:'reader_unloaded'}},503);
 const answered=await PersonSearchReader.personSearchResponse(env,Object.fromEntries(url.searchParams.entries()),{requireCanonical:true});
 // AIR-1310: the film count beside each name, so that namesakes can be told apart. A count that cannot be read is left out; the search is answered without it.
 let body=answered.body;
 if(answered.http===200&&typeof PersonPageRoute!=='undefined'&&Array.isArray(body.items)){
  const idOf=item=>item.personId??item.person?.personId;
  const films=await PersonPageRoute.readPersonFilmCounts(env,body.items.map(idOf).filter(Boolean)).catch(()=>new Map());
  const counted=item=>films.has(idOf(item))?(item.personId?{...item,films:films.get(item.personId)}:{...item,person:{...item.person,films:films.get(item.person.personId)}}):item;
  body={...body,items:body.items.map(counted)};
 }
 return json(body,answered.http);
}
async function adminPersonDetail(env,segment,url,filmography){
 if(typeof PersonDetailRoute==='undefined')return json({contract:filmography?'admin-person-filmography/1':'admin-person-detail/1',verdict:'unavailable',reason:'route_unloaded'},503);
 let verdict=filmography?await PersonDetailRoute.personFilmographyResponse(env,segment,url.searchParams,{requireCanonical:true}):await PersonDetailRoute.personDetailVerdict(env,segment,{requireCanonical:true});
 // The counts beside the portrait, by the counter of the public Person page. Unreadable counts are null and have no row.
 if(!filmography&&verdict.person&&typeof PersonPageRoute!=='undefined')verdict={...verdict,person:{...verdict.person,counters:await PersonPageRoute.readPersonCounters(env,verdict.person.personId).catch(()=>({films:null,watched:null}))}};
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
 const {id,storedId,filmId,mapping,preferred,originalTitle,year,localization,identity,metadata,localizationConflicts,externalIds,collision}=record;
 return {live:true,id,storedId,filmId,mapping,preferred:preferred??null,originalTitle:originalTitle??null,year:year??null,localization:localization??null,identity:identity??null,metadata:metadata??null,
  localizationConflicts:localizationConflicts||[],externalIds:externalIds||[],...(collision?{collision:true}:{})};
}
// The Film half of the overview. A count is the number of distinct records the queue's list would serve; a predicate that could not be read is `count:null` with its reason.
async function adminLiveFilmOverview(env,source){
 const unavailableOf=(reason,code)=>({code,kind:'film',count:null,unavailable:ADMIN_LIVE_FILM_UNAVAILABLE[code]||reason});
 const codes=[...ADMIN_FILM_QUEUES,...ADMIN_UNAVAILABLE_QUEUES];
 if(!adminLiveLoaded())return {films:null,runId:null,readAt:null,queues:codes.map(code=>unavailableOf('reader_unloaded',code))};
 const read=await AdminLiveReader.readAdminLiveProgramme(env,{kind:'film',source});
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
// One page: at most ADMIN_LIVE_BATCH members after the cursor are examined, so a page may be empty and still have a next cursor. A queue-scoped search matches the facts of the records only. A `pin` of an older tab is ignored.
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
  const facts=await AdminLiveReader.readAdminLiveFilms(env,members.items,{readAt:members.readAt});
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
// AIR-1151 (ADR 0273 amendment 9): the People automatic enrichment cannot name, one keyset batch of the owner's Films per page; each candidate is judged by the `localization-missing` rule.
const ADMIN_NAME_DEAD_END_CURSOR='admin-name-dead-end/1';
async function adminLiveNameDeadEnd(env,url){
 const params=url.searchParams;
 let limit=ADMIN_LIMIT_DEFAULT,after=null;
 if(params.has('limit')){const raw=params.get('limit');if(!/^(?:[1-9]|1\d|2[0-5])$/.test(raw))return adminError('invalid_limit',400);limit=Number(raw);}
 const bound={v:ADMIN_NAME_DEAD_END_CURSOR,route:'people/name-dead-end',limit};
 if(params.has('cursor')){
  const raw=params.get('cursor');
  try{after=raw&&raw.length<=ADMIN_CURSOR_MAX?JSON.parse(adminLiveDecodeCursor(raw,bound)):null;}catch{}
  if(!Array.isArray(after)||after.length!==2||!after.every(part=>typeof part==='string'))return adminError('stale_cursor',400);
 }
 const answer=body=>json({contract:'admin-name-dead-end/1',limit,readAt:new Date().toISOString(),items:[],nextCursor:null,...body});
 if(!adminLiveLoaded())return json({error:'storage_unavailable',reason:'reader_unloaded'},503);
 try{
  const found=await AdminNameDeadEnd.readNameDeadEnd(env,{after,limit});
  if(found.unavailable)return answer({unavailable:{reason:found.unavailable}});
  let items=[];
  if(found.ids.length){
   const read=await AdminLiveReader.readAdminLivePeople(env,found.ids);
   if(read.unavailable['localization-missing'])return answer({unavailable:{reason:read.unavailable['localization-missing']}});
   items=AdminQuery.personQueueMatches(read.items,'localization-missing',null).map(adminLivePersonRow);
  }
  return answer({examined:found.examined,items,nextCursor:found.next===null?null:adminLiveEncodeCursor({...bound,after:JSON.stringify(found.next)})});
 }catch(error){
  if(error?.code==='person_authority_legacy')return answer({unavailable:{reason:error.code}});
  const refused=adminStorageRefusal(error);if(refused)return refused;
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
 // ADR 0273 (AIR-1025): so are the Person queues and the overview. `people` is the queues only: Person search and cards are `person-search` and `person-id`.
 if(rest==='people'&&url.searchParams.has('queue'))return adminLivePersonQueue(env,url);
 if(rest==='overview')return adminLiveOverview(env,url);
  // AIR-1113: the duplicate candidates, computed on read.
  if(rest==='people/duplicates')return adminLivePersonDuplicates(env);
  if(rest==='people/name-dead-end')return adminLiveNameDeadEnd(env,url);
 return adminError('not_found',404);
}
