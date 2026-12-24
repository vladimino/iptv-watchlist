// Browser client of the owner-only admin API behind the same Cloudflare Access session as the page. It sends GET
// requests to /api/admin/*, assembles the view of one section («Фильмы» or «Люди») from its search and its detail read, and
// reports the error states of each answer. The recovery reads of «Лимб» pass the pin they hold. It stores nothing and sends no
// credential: the browser session is the only authorization. The Person name confirmation posts from its own client.
const ADMIN_API='/api/admin';
const ADMIN_PAGE_LIMIT=25;
function adminSearchParams(params,pin){
 const search=new URLSearchParams();
 for(const [name,value] of Object.entries(params||{})){
  if(value===null||value===undefined||value==='')continue;
  if(Array.isArray(value)){for(const item of value)if(item!==null&&item!==undefined&&item!=='')search.append(name,String(item));continue;}
  search.set(name,String(value));
 }
 if(pin)search.set('pin',pin);
 const text=search.toString();
 return text?'?'+text:'';
}
// One GET. The answer is {ok, status, error, body}: `error` is the server code, `network` when the request did not reach
// the Worker, `aborted` when the caller cancelled it, `http_<status>` when the body carried no code.
async function adminCall(path,params,options={}){
 const fetchImpl=options.fetch||globalThis.fetch;
 let response;
 try{response=await fetchImpl(ADMIN_API+path+adminSearchParams(params,options.pin),{headers:{Accept:'application/json'},credentials:'same-origin',...(options.signal?{signal:options.signal}:{})});}
 catch(error){return {ok:false,status:0,error:error&&error.name==='AbortError'?'aborted':'network',body:null};}
 let body=null;
 try{body=await response.json();}catch{body=null;}
 if(!response.ok)return {ok:false,status:response.status,error:body&&typeof body.error==='string'?body.error:body&&body.error&&typeof body.error==='object'&&typeof (body.error.reason||body.error.code)==='string'?(body.error.reason||body.error.code):'http_'+response.status,body};
 return {ok:true,status:response.status,error:null,body};
}
function adminDetailPath(kind,id){return (kind==='person'?'/people/':'/films/')+encodeURIComponent(id);}
function adminEmptyView(state){
 return {demo:false,limit:ADMIN_PAGE_LIMIT,mode:'ready',error:null,query:state.q,kind:state.kind,id:state.id,entity:null,entityMissing:false,filmResults:[],personResults:[],filmNext:null,personNext:null,partial:{}};
}
// Canonical Film search and detail by film.id over the shared read contract (ADR 0243 S8, S10).
// «Фильмы» uses GET /api/admin/film-search and GET /api/admin/film-id/<segment>; «Люди» uses the canonical Person reads below.
const ADMIN_CANONICAL_SEARCH='/film-search';
const ADMIN_CANONICAL_CONTRACT='film-search/1';
// Without a query the catalogue is browsed alphabetically; with one the default is relevance. The sort is part of the traversal key.
function adminCanonicalSort(state){return state&&state.q&&state.sort!=='alphabetical'?'relevance':'alphabetical';}
function adminCanonicalKey(state){return JSON.stringify([state?.q||'',adminCanonicalSort(state)]);}
function adminCanonicalParams(state,cursor){return {q:state.q||null,sort:adminCanonicalSort(state),limit:ADMIN_PAGE_LIMIT,cursor:cursor||null};}
// Fail closed: an answer that is not exactly the film-search envelope is an error, never an empty list.
function adminCanonicalEnvelope(body){
 if(!body||typeof body!=='object'||body.contract!==ADMIN_CANONICAL_CONTRACT||!Array.isArray(body.items))return false;
 if(body.next!==undefined&&body.next!==null&&(typeof body.next!=='string'||!body.next))return false;
 return body.items.every(item=>item&&typeof item==='object'&&(item.kind==='identity'?typeof item.verdict==='string':typeof item.filmId==='string'&&item.filmId!==''));
}
function adminCanonicalFilm(item){
 const title=item.title&&typeof item.title.value==='string'?item.title.value:null;
 return {id:item.filmId,canonical:true,preferred:title,originalTitle:item.originalTitle??null,year:item.year??null,titleState:item.titleState||null,titleConflict:item.titleConflict||null,titleFallback:item.titleFallback||null,matched:item.matched||null,matchedStale:item.matchedStale===true,inWatchlist:item.inWatchlist===true,permalink:item.permalink||null};
}
// One result item as a page row: a Film row with its film id (an id verdict that names a Film keeps the verdict), or a typed row with no link and no competing id.
function adminCanonicalRow(item){
 if(!item||typeof item!=='object')return null;
 if(item.kind==='identity'){
  const requested=item.requested&&typeof item.requested==='object'&&typeof item.requested.input==='string'?item.requested.input:null;
  if(item.film)return {...adminCanonicalFilm(item.film),verdict:item.verdict||'found',...(item.verdict==='redirected'?{redirectedFrom:requested}:{}),reason:item.reason||null};
  return {id:null,canonical:true,verdict:item.verdict||'unavailable',reason:item.reason||null,requested};
 }
 return item.filmId?adminCanonicalFilm(item):null;
}
function adminCanonicalRowKey(row){return row.id?'film:'+row.id:'verdict:'+row.verdict+':'+(row.requested||'');}
// Append a continuation page to what is shown, once per film.id: a live keyset can repeat a Film that moved, and a repeat is dropped, not shown twice.
function adminCanonicalAppend(shown,incoming){
 const seen=new Set((shown||[]).map(adminCanonicalRowKey)),fresh=[];
 for(const row of incoming||[]){const key=adminCanonicalRowKey(row);if(seen.has(key))continue;seen.add(key);fresh.push(row);}
 return fresh;
}
function adminCanonicalPage(body){
 return {items:body.items.map(adminCanonicalRow).filter(Boolean),next:typeof body.next==='string'&&body.next?body.next:null,unavailable:Array.isArray(body.unavailable)?body.unavailable:[],workBound:body.workBound===true,indexLag:Number(body.indexLag)||0};
}
function adminCanonicalDetailView(result){
 const body=result.body||{};
 const verdict=body.verdict&&typeof body.verdict==='object'?body.verdict:null;
 let review=body.review&&typeof body.review==='object'?{state:body.review.state,reason:body.review.reason||null}:null;
 const detail={verdict:verdict?.verdict||'unavailable',reason:verdict?.reason||null,filmId:verdict?.filmId||null,redirectedFrom:Array.isArray(verdict?.redirectedFrom)?verdict.redirectedFrom:[],permalink:verdict?.permalink||null,display:verdict?.display||null,claims:Array.isArray(verdict?.claims)?verdict.claims:[],sections:verdict?.sections||null,aliases:Array.isArray(body.aliases)?body.aliases:null,review};
 const entity=body.review&&body.review.state==='member'?body.review.item||null:null;
 return {detail,entity,missing:detail.verdict==='absent'||detail.verdict==='invalid',hasVerdict:!!verdict};
}
// AIR-649: the facts under the canonical Film card (score, forecast, people, showings) are the typed Film read of the public film page,
// `GET /api/catalog/film-id/<film.id>` with its four domain sections. Nothing is saved; a failed or foreign answer is a typed state with
// no facts in it, never a "no".
const ADMIN_FILM_SECTIONS='watchlist,availability,personal,predictions';
function adminFilmReadId(detail){
 return detail&&(detail.verdict==='found'||detail.verdict==='redirected')&&typeof detail.filmId==='string'&&detail.filmId?detail.filmId:null;
}
function adminFilmReadView(filmId,response,body){
 const verdict=body&&typeof body==='object'?body.verdict:null;
 if(response.ok&&body?.contract==='film-detail/1'&&(verdict==='found'||verdict==='redirected')&&body.filmId===filmId&&body.sections&&typeof body.sections==='object')return {state:'found',filmId,sections:body.sections};
 if(verdict==='absent'||verdict==='retired'||verdict==='conflict')return {state:verdict,filmId};
 if(verdict==='unavailable'||response.status===503)return {state:'unavailable',filmId};
 return {state:'error',filmId};
}
async function adminFilmRead(filmId,options={}){
 const fetchImpl=options.fetch||globalThis.fetch;
 let response;
 try{response=await fetchImpl('/api/catalog/film-id/'+encodeURIComponent(filmId)+'?sections='+ADMIN_FILM_SECTIONS,{headers:{Accept:'application/json'},credentials:'same-origin',...(options.signal?{signal:options.signal}:{})});}
 catch(error){return error&&error.name==='AbortError'?{state:'aborted',filmId}:{state:'error',filmId};}
 let body=null;
 try{body=await response.json();}catch{body=null;}
 return adminFilmReadView(filmId,response,body);
}
function adminPersonDetailInto(view,loaded){
 const films=loaded.films&&loaded.films.state==='ready'?loaded.films:null;
 view.personDetail={detail:loaded.detail,films:loaded.films,shown:films?films.films.slice():[],next:films?films.next:null};
 view.entityMissing=loaded.detail.verdict==='absent'||loaded.detail.verdict==='invalid';
}
// The page view of one section for one URL state: its search and the opened record. Every typed state of an answer stays on screen as such.
async function loadAdminLive(state,options={}){
 const view=adminEmptyView(state);
 const people=state.kind==='person';
 view.canonicalKey=adminCanonicalKey(state);
 const plain={fetch:options.fetch,signal:options.signal};
 const settled=promise=>promise.then(value=>value.state==='aborted'?{error:'aborted'}:{ok:true,view:value});
 const calls=[];
 // AIR-982 S5: the Person group and card are the canonical Person reads (person-search, person-id), never the programme snapshot.
 if(people)calls.push(['search',settled(loadAdminPersonSearch(state,plain))]);
 else calls.push(['search',adminCall(ADMIN_CANONICAL_SEARCH,adminCanonicalParams(state),plain)]);
 if(state.id&&people)calls.push(['person',settled(loadAdminPersonDetail(state.id,plain))]);
 else if(state.id)calls.push(['film',adminCall('/film-id/'+encodeURIComponent(state.id),{},plain)]);
 const answers=await Promise.all(calls.map(([name,promise])=>promise.then(result=>[name,result])));
 if(answers.some(([,result])=>result.error==='aborted')){view.mode='aborted';return view;}
 const by=Object.fromEntries(answers);
 if(people){
  const found=by.search.view;
  view.personCanonical=found.state==='ready'?{state:'ready',rows:found.items,indexLag:found.indexLag,indexDropped:found.indexDropped,workBound:found.workBound,notice:null}:{...found,rows:[],notice:null};
  view.personResults=view.personCanonical.rows;view.personNext=found.state==='ready'?found.next:null;
  if(by.person)adminPersonDetailInto(view,by.person.view);
  return view;
 }
 // canonical search: explicit error, no fallback to the snapshot
 const search=by.search;
 if(!search.ok){view.mode='error';view.error=search.error;return view;}
 if(!adminCanonicalEnvelope(search.body)){view.mode='error';view.error='bad_envelope';return view;}
 const page=adminCanonicalPage(search.body);
 view.filmResults=page.items;view.filmNext=page.next;view.canonicalSearch=page;
 if(by.film){
  const built=adminCanonicalDetailView(by.film);
  view.canonicalDetail=built.detail;
  if(!built.hasVerdict)view.partial.detail=by.film.error;
  else{view.entity=built.entity;view.entityMissing=built.missing;}
  if(!await adminAttachFilmRead(view,options)){view.mode='aborted';return view;}
 }
 return view;
}
// The typed public facts under the canonical Film card (AIR-649). False only when the read was cancelled.
async function adminAttachFilmRead(view,options){
 const readId=adminFilmReadId(view.canonicalDetail);
 if(!readId)return true;
 const filmRead=await adminFilmRead(readId,{fetch:options.fetch,signal:options.signal});
 if(filmRead.state==='aborted')return false;
 view.canonicalDetail={...view.canonicalDetail,filmRead};
 return true;
}
// The next page of one group. A stale cursor or a failed read is reported, never silently refilled.
async function loadAdminMore(state,kind,cursor,options={}){
 if(kind==='person'){
  const page=await loadAdminPersonSearch(state,{cursor,fetch:options.fetch,signal:options.signal});
  if(page.state==='aborted')return {mode:'aborted',error:'aborted',items:[],nextCursor:null};
  if(page.state==='ready')return {mode:'ready',error:null,items:page.items,nextCursor:page.next,person:true};
  if(page.state==='stale_cursor')return {mode:'person_stale',error:'stale_cursor',items:[],nextCursor:null,person:true};
  return {mode:'error',error:page.reason||page.code||'person_search_unavailable',items:[],nextCursor:null,person:true};
 }
 const canonical=await adminCall(ADMIN_CANONICAL_SEARCH,adminCanonicalParams(state,cursor),{fetch:options.fetch,signal:options.signal});
 if(!canonical.ok)return {mode:'error',error:canonical.error,items:[],nextCursor:null};
 if(!adminCanonicalEnvelope(canonical.body))return {mode:'error',error:'bad_envelope',items:[],nextCursor:null};
 const page=adminCanonicalPage(canonical.body);
 return {mode:'ready',error:null,items:page.items,nextCursor:page.next};
}
