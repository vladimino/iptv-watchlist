// AIR-982 S5 (ADR 0270 decision 5, Accepted): the browser client of the canonical Person reads of Admin. It calls ONLY the three GET routes of S4 (`/person-search`, `/person-id/<segment>`,
// `/person-id/<segment>/filmography`) through `adminCall` and turns each answer into a typed view model. It sends no snapshot pin, reads no snapshot, calls no provider and has no write path. Every typed state
// the routes answer stays a distinct state in the view (never an empty list, never a fallback to the programme people): found, redirected, conflict, absent, ambiguous, invalid, unavailable (with its reason,
// among them `person_search_index_unbuilt` and `person_authority_legacy`), a stale cursor and a filmography whose membership moved (merge or split).
const ADMIN_PERSON_SEARCH='/person-search';
const ADMIN_PERSON_SEARCH_CONTRACT='person-search/1';
const ADMIN_PERSON_DETAIL_CONTRACT='admin-person-detail/1';
const ADMIN_PERSON_FILMOGRAPHY_CONTRACT='admin-person-filmography/1';
const ADMIN_PERSON_FILM_PAGE=25;
const ADMIN_PERSON_DETAIL_VERDICTS=['found','redirected','conflict','absent','ambiguous','invalid','unavailable'];

function adminPersonPath(segment,suffix){return '/person-id/'+encodeURIComponent(segment)+(suffix||'');}
// Same fold as the Film catalogue: a query defaults to relevance, browsing without one is alphabetical; the sort is part of the traversal key.
function adminPersonSort(state){return state&&state.q&&state.q.trim()&&state.sort!=='alphabetical'?'relevance':'alphabetical';}
function adminPersonKey(state){return JSON.stringify([state?.q||'',adminPersonSort(state)]);}
function adminPersonParams(state,cursor){return {q:state.q&&state.q.trim()?state.q:null,sort:adminPersonSort(state),limit:ADMIN_PAGE_LIMIT,cursor:cursor||null};}

function adminPersonCard(item){
 const name=typeof item.name==='string'&&item.name?item.name:null;
 const fallback=item.nameFallback&&typeof item.nameFallback.value==='string'?item.nameFallback.value:null;
 return {
  id:item.personId,name,nameState:item.nameState||'resolved',nameTier:item.nameTier||null,nameFallback:fallback,nameConflict:item.nameConflict&&Array.isArray(item.nameConflict.candidates)?item.nameConflict.candidates:null,
  originalName:item.originalName??null,roles:Array.isArray(item.roles)?item.roles:[],...(item.gender?{gender:item.gender}:{}),matched:item.matched&&typeof item.matched==='object'?item.matched:null,matchedStale:item.matchedStale===true,
  indexed:item.indexed||null,...(Number.isInteger(item.films)?{films:item.films}:{}),
 };
}
// One result item as a page row. A Person row has a `personId` and a link; a typed identity verdict without a Person is a row with no link and no competing id (an ambiguous key never names its holders).
function adminPersonRow(item){
 if(!item||typeof item!=='object')return null;
 if(item.kind==='identity'){
  const requested=item.requested&&typeof item.requested==='object'&&typeof item.requested.input==='string'?item.requested.input:null;
  const typed={verdict:item.verdict||'unavailable',reason:item.reason||null,requested,redirectedFrom:typeof item.redirectedFrom==='string'?item.redirectedFrom:null,via:item.via||null};
  if(item.person&&typeof item.person.personId==='string'&&item.person.personId)return {...adminPersonCard(item.person),...typed,canonicalPerson:true};
  return {id:null,canonicalPerson:true,...typed};
 }
 return typeof item.personId==='string'&&item.personId?{...adminPersonCard(item),verdict:'found',reason:null,requested:null,redirectedFrom:null,canonicalPerson:true}:null;
}
function adminPersonRowKey(row){return row.id?'person:'+row.id:'verdict:'+row.verdict+':'+(row.requested||'');}
// Append a continuation page once per Person: a live keyset can repeat a Person that moved, and a repeat is dropped, not shown twice.
function adminPersonAppend(shown,incoming){
 const seen=new Set((shown||[]).map(adminPersonRowKey)),fresh=[];
 for(const row of incoming||[]){const key=adminPersonRowKey(row);if(seen.has(key))continue;seen.add(key);fresh.push(row);}
 return fresh;
}
function adminPersonSearchEnvelope(body){
 if(!body||typeof body!=='object'||body.contract!==ADMIN_PERSON_SEARCH_CONTRACT||!Array.isArray(body.items))return false;
 if(body.next!==undefined&&body.next!==null&&(typeof body.next!=='string'||!body.next))return false;
 return body.items.every(item=>item&&typeof item==='object'&&(item.kind==='identity'?typeof item.verdict==='string':typeof item.personId==='string'&&item.personId!==''));
}
// One answer of person-search -> {state: ready|unavailable|stale_cursor|error, ...}. Fail closed: an answer that is not exactly the envelope is an error, never an empty list.
function adminPersonSearchView(result){
 const body=result&&result.body&&typeof result.body==='object'?result.body:null;
 if(result&&result.ok){
  if(!adminPersonSearchEnvelope(body))return {state:'error',code:'bad_envelope',reason:null};
  return {state:'ready',items:body.items.map(adminPersonRow).filter(Boolean),next:typeof body.next==='string'&&body.next?body.next:null,workBound:body.workBound===true,indexLag:Number(body.indexLag)||0,indexDropped:Number(body.indexDropped)||0};
 }
 if(body&&body.state==='unavailable'&&typeof body.reason==='string')return {state:'unavailable',reason:body.reason,unaffected:Array.isArray(body.unaffected)?body.unaffected.filter(item=>typeof item==='string'):[]};
 const error=body&&body.error&&typeof body.error==='object'?body.error:null;
 if(error&&error.code==='stale_cursor')return {state:'stale_cursor',reason:error.reason||null};
 if(error&&error.code==='unavailable')return {state:'unavailable',reason:error.reason||'person_search_unavailable',unaffected:[]};
 if(error&&typeof error.code==='string')return {state:'error',code:error.code,reason:error.reason||null};
 return {state:'error',code:result&&result.error?result.error:'person_search_unavailable',reason:null};
}
async function loadAdminPersonSearch(state,options={}){
 const result=await adminCall(ADMIN_PERSON_SEARCH,adminPersonParams(state,options.cursor),{fetch:options.fetch,signal:options.signal});
 if(result.error==='aborted')return {state:'aborted'};
 return adminPersonSearchView(result);
}

// ---- detail and filmography ------------------------------------------------------------------------------------------------------------------------
function adminPersonFilm(item){
 if(!item||typeof item.filmId!=='string'||!item.filmId)return null;
 if(item.readable===false)return {filmId:item.filmId,readable:false,roles:Array.isArray(item.roles)?item.roles:[]};
 return {
  filmId:item.filmId,readable:true,roles:Array.isArray(item.roles)?item.roles:[],title:item.title&&typeof item.title.value==='string'?item.title.value:null,titleState:item.titleState||null,
  titleFallback:item.titleFallback&&typeof item.titleFallback.value==='string'?item.titleFallback.value:null,titleConflict:item.titleConflict&&Array.isArray(item.titleConflict.candidates)?item.titleConflict.candidates:null,
  originalTitle:item.originalTitle??null,year:item.year??null,inWatchlist:item.inWatchlist===true,
 };
}
function adminPersonFilmAppend(shown,incoming){
 const seen=new Set((shown||[]).map(item=>item.filmId)),fresh=[];
 for(const film of incoming||[]){if(seen.has(film.filmId))continue;seen.add(film.filmId);fresh.push(film);}
 return fresh;
}
// One filmography answer -> {state: ready|typed|aborted|error, ...}. `typed` carries the route verdict and reason (a moved membership is `person_cursor_stale`, a retired Film `person_filmography_noncanonical`).
function adminPersonFilmographyView(result){
 const body=result&&result.body&&typeof result.body==='object'?result.body:null;
 if(body&&body.contract===ADMIN_PERSON_FILMOGRAPHY_CONTRACT&&typeof body.verdict==='string'){
  if((body.verdict==='found'||body.verdict==='redirected')&&Array.isArray(body.films)){
   return {state:'ready',verdict:body.verdict,films:body.films.map(adminPersonFilm).filter(Boolean),next:typeof body.next==='string'&&body.next?body.next:null,complete:body.complete===true,redirectedFrom:typeof body.redirectedFrom==='string'?body.redirectedFrom:null,personId:body.personId||null};
  }
  return {state:'typed',verdict:body.verdict,reason:body.reason||null,filmId:body.filmId||null,redirectedTo:body.redirectedTo||null};
 }
 return {state:'error',code:result&&result.error?result.error:'person_read_unavailable'};
}
function adminPersonDetailView(result){
 const body=result&&result.body&&typeof result.body==='object'?result.body:null;
 if(!body||body.contract!==ADMIN_PERSON_DETAIL_CONTRACT||!ADMIN_PERSON_DETAIL_VERDICTS.includes(body.verdict)){
  return {verdict:'unavailable',reason:result&&result.error?result.error:'person_read_unavailable',person:null,requestedId:null};
 }
 const present=(body.verdict==='found'||body.verdict==='redirected'||body.verdict==='conflict')&&body.person&&typeof body.person==='object'&&typeof body.person.personId==='string';
 return {
  verdict:present||!['found','redirected','conflict'].includes(body.verdict)?body.verdict:'unavailable',reason:body.reason||(present||!['found','redirected','conflict'].includes(body.verdict)?null:'bad_envelope'),
  requestedId:body.requestedId||null,personId:body.personId||null,redirectedFrom:typeof body.redirectedFrom==='string'?body.redirectedFrom:null,authority:body.authority&&typeof body.authority==='object'?body.authority:null,
  person:present?body.person:null,conflicts:body.conflicts&&typeof body.conflicts==='object'?body.conflicts:{name:null,keys:[]},portrait:body.portrait&&typeof body.portrait==='object'?body.portrait:null,
  enrichment:body.enrichment&&typeof body.enrichment==='object'?body.enrichment:null,
 };
}
async function loadAdminPersonFilmography(segment,options={}){
 const result=await adminCall(adminPersonPath(segment,'/filmography'),{limit:options.limit||ADMIN_PERSON_FILM_PAGE,cursor:options.cursor||null},{fetch:options.fetch,signal:options.signal});
 if(result.error==='aborted')return {state:'aborted'};
 return adminPersonFilmographyView(result);
}
// The detail and its first filmography page. The filmography is asked only when the detail names a Person, and for the SAME segment, because its cursor is bound to it.
async function loadAdminPersonDetail(segment,options={}){
 const result=await adminCall(adminPersonPath(segment),{},{fetch:options.fetch,signal:options.signal});
 if(result.error==='aborted')return {state:'aborted',error:'aborted'};
 const detail=adminPersonDetailView(result);
 if(!detail.person)return {state:'ready',detail,films:null};
 const films=await loadAdminPersonFilmography(segment,{fetch:options.fetch,signal:options.signal});
 if(films.state==='aborted')return {state:'aborted',error:'aborted'};
 return {state:'ready',detail,films};
}

// AIR-1196: the People lists read their lines' cards through one gate, at most two at a time over all of them (D1 load).
const ADMIN_LIST_READS = 2;
const adminListGate = {active: 0, waiting: []};
async function adminListRead(task) {
  if (adminListGate.active >= ADMIN_LIST_READS) await new Promise(free => adminListGate.waiting.push(free));
  else adminListGate.active += 1;
  try {
    return await task();
  } finally {
    const next = adminListGate.waiting.shift();
    if (next) next();
    else adminListGate.active -= 1;
  }
}
// A read of those lists is given up after this long, so a request that hangs on D1 does not hold a place of the gate.
const ADMIN_LIST_TIMEOUT_MS = 20000;
function adminListOptions(fetchImpl) {
  const signal = typeof AbortSignal === 'function' && AbortSignal.timeout ? AbortSignal.timeout(ADMIN_LIST_TIMEOUT_MS) : undefined;
  return {fetch: fetchImpl, signal};
}
