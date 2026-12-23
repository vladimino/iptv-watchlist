// Browser client of the owner-only admin API behind the same Cloudflare Access session as the page. It sends GET
// requests to /api/admin/* with the snapshot pin it holds, assembles one page view from the overview, the two searches
// and the detail read, and reports the pin and error states of each answer. It stores nothing and sends no
// credential: the browser session is the only authorization. The Person name confirmation posts from its own client.
const ADMIN_API='/api/admin';
const ADMIN_PAGE_LIMIT=25;
const ADMIN_FILM_QUEUE_CODES=['localization-missing','localization-provisional','localization-conflict','identity-unresolved','metadata-missing','metadata-failed','external-id-conflict','fingerprint-not-current','prediction-not-current'];
const ADMIN_PERSON_QUEUE_CODES=['localization-missing','localization-provisional','localization-conflict','external-id-conflict'];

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
function adminQueueKinds(queue){
 return {film:!queue||ADMIN_FILM_QUEUE_CODES.includes(queue),person:!queue||ADMIN_PERSON_QUEUE_CODES.includes(queue)};
}
function adminEmptyView(state,options){
 return {demo:false,pin:options.pin||null,snapshot:options.snapshot||null,limit:ADMIN_PAGE_LIMIT,mode:'ready',error:null,query:state.q,queue:state.queue,kind:state.kind,id:state.id,entity:null,entityMissing:false,filmResults:[],personResults:[],filmNext:null,personNext:null,queues:options.queues||[],unavailableQueues:options.unavailableQueues||[],scope:state.q||state.queue?'results':'overview'};
}
// Canonical Film search and detail by film.id over the shared read contract (ADR 0243 S8, S10).
// The Film group and Film detail use GET /api/admin/film-search and GET /api/admin/film-id/<segment> whenever no quality queue is chosen.
// A queue shows its own lists: Film queues are live reads of the owning facts with no pin (ADR 0273), Person queues keep the pinned snapshot. There is no consumer constant and no `?search=canonical` dual path.
const ADMIN_CANONICAL_SEARCH='/film-search';
const ADMIN_CANONICAL_CONTRACT='film-search/1';
function adminCanonicalOn(state){return !!state&&!state.queue;}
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
function adminCanonicalDetailView(result,heldPin){
 const body=result.body||{};
 const verdict=body.verdict&&typeof body.verdict==='object'?body.verdict:null;
 let review=body.review&&typeof body.review==='object'?{state:body.review.state,reason:body.review.reason||null}:null;
 const detail={verdict:verdict?.verdict||'unavailable',reason:verdict?.reason||null,filmId:verdict?.filmId||null,redirectedFrom:Array.isArray(verdict?.redirectedFrom)?verdict.redirectedFrom:[],permalink:verdict?.permalink||null,display:verdict?.display||null,claims:Array.isArray(verdict?.claims)?verdict.claims:[],sections:verdict?.sections||null,aliases:Array.isArray(body.aliases)?body.aliases:null,review};
 const entity=body.review&&body.review.state==='member'?body.review.item||null:null;
 return {detail,entity,pin:entity&&typeof body.review.pin==='string'?body.review.pin:null,missing:detail.verdict==='absent'||detail.verdict==='invalid',hasVerdict:!!verdict};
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
// The page view in canonical mode. The canonical search and detail answers stand on their own: a failing or stale snapshot-dependent answer (queue overview,
// Person group, Person detail, review overlay) marks only its own part in `view.partial` and never replaces or hides them. A held pin is neither dropped nor
// mixed: snapshot answers that disagree with it, or with each other, are all marked stale and none is adopted.
async function loadAdminCanonical(state,options={}){
 const view=adminEmptyView(state,options);
 view.canonical=true;view.partial={};view.canonicalKey=adminCanonicalKey(state);
 const pin=options.pin||null,common={fetch:options.fetch,signal:options.signal,pin};
 const plain={fetch:options.fetch,signal:options.signal};
 const calls=[];
 calls.push(['canonicalFilms',adminCall(ADMIN_CANONICAL_SEARCH,adminCanonicalParams(state),plain)]);
 if(!options.queues)calls.push(['overview',adminCall('/overview',{},common)]);
 // AIR-982 S5: the Person group and the Person card are the canonical Person reads (person-search, person-id), never the programme snapshot. They carry no pin and their typed states stay on screen as such.
 const settled=promise=>promise.then(value=>value.state==='aborted'?{error:'aborted'}:{ok:true,view:value});
 calls.push(['canonicalPeople',settled(loadAdminPersonSearch(state,plain))]);
 if(state.id&&state.kind==='person')calls.push(['canonicalPerson',settled(loadAdminPersonDetail(state.id,plain))]);
 else if(state.id)calls.push(['canonicalDetail',adminCall('/film-id/'+encodeURIComponent(state.id),{},plain)]);
 const answers=await Promise.all(calls.map(([name,promise])=>promise.then(result=>[name,result])));
 if(answers.some(([,result])=>result.error==='aborted')){view.mode='aborted';return view;}
 const by=Object.fromEntries(answers);
 // canonical search: explicit error, no fallback to the snapshot
 const search=by.canonicalFilms;
 if(!search.ok){view.mode='error';view.error=search.error;view.pin=pin;return view;}
 if(!adminCanonicalEnvelope(search.body)){view.mode='error';view.error='bad_envelope';view.pin=pin;return view;}
 const page=adminCanonicalPage(search.body);
 view.filmResults=page.items;view.filmNext=page.next;view.canonicalSearch=page;
 // snapshot-dependent answers: collect the pins, then decide together
 const snapshotAnswers=[];
 for(const name of ['overview']){
  const result=by[name];
  if(!result)continue;
  if(result.ok&&typeof result.body?.pin==='string')snapshotAnswers.push([name,result.body.pin]);
 }
 const detailAnswer=by.canonicalDetail;
 const built=detailAnswer?adminCanonicalDetailView(detailAnswer):null;
 const pins=new Set(snapshotAnswers.map(([,value])=>value));
 const disagree=pins.size>1||(pin&&pins.size===1&&!pins.has(pin));
 const adopt=snapshotAnswers.length>0&&!disagree?[...pins][0]:null;
 // AIR-1024 (ADR 0273): the Film card carries no page pin: its review answer is never compared with, or adopted as, the snapshot pin of the Person parts.
 for(const [name,result] of Object.entries(by)){
  if(name==='canonicalFilms'||name==='canonicalDetail'||name==='canonicalPeople'||name==='canonicalPerson')continue;
  if(!result.ok){view.partial[name]=result.status===409?'stale_pin':result.error;continue;}
  if(disagree){view.partial[name]='stale_pin';continue;}
  const body=result.body||{};
  if(name==='overview'){view.queues=body.queues||[];view.unavailableQueues=body.unavailableQueues||[];}
  if(body.snapshot)view.snapshot=body.snapshot;
 }
 const people=by.canonicalPeople.view;
 view.personCanonical=people.state==='ready'?{state:'ready',rows:people.items,indexLag:people.indexLag,workBound:people.workBound,notice:null}:{...people,rows:[],notice:null};
 view.personResults=view.personCanonical.rows;view.personNext=people.state==='ready'?people.next:null;
 if(by.canonicalPerson){
  adminPersonDetailInto(view,by.canonicalPerson.view);
 }
 if(adopt)view.pin=adopt;else view.pin=pin;
 if(built){
  view.canonicalDetail=built.detail;
  if(!built.hasVerdict)view.partial.detail=detailAnswer.error;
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
// The page view for one URL state. `options.pin`, `options.queues` and `options.snapshot` are what the page already holds;
// the overview is fetched only when no queue list is held. Answers from different snapshots, or a 409, make the view
// `stale`: the page keeps what it shows and asks the owner to reload without the pin.
async function loadAdminLive(state,options={}){
 if(adminCanonicalOn(state))return loadAdminCanonical(state,options);
 const view=adminEmptyView(state,options);
 const pin=options.pin||null,common={fetch:options.fetch,signal:options.signal,pin};
 const kinds=adminQueueKinds(state.queue);
 if(state.queue&&!kinds.film&&!kinds.person){view.mode='error';view.error='unknown_queue';return view;}
 const calls=[];
 if(!options.queues)calls.push(['overview',adminCall('/overview',{},common)]);
 // ADR 0273: a Film queue is a live read (no pin) and its card is the canonical Film card by film.id; a Person queue and card stay on the snapshot.
 const plain={fetch:options.fetch,signal:options.signal};
 if(state.q||state.queue){
  const params={q:state.q||null,queue:state.queue||null,limit:ADMIN_PAGE_LIMIT};
  if(kinds.film)calls.push(['films',adminCall('/films',params,plain)]);
  if(kinds.person)calls.push(['people',adminCall('/people',params,common)]);
 }
 if(state.id&&state.kind==='person')calls.push(['detail',adminCall(adminDetailPath(state.kind,state.id),{},common)]);
 else if(state.id)calls.push(['canonicalDetail',adminCall('/film-id/'+encodeURIComponent(state.id),{},plain)]);
 const answers=await Promise.all(calls.map(([name,promise])=>promise.then(result=>[name,result])));
 if(answers.some(([,result])=>result.error==='aborted')){view.mode='aborted';return view;}
 const pins=new Set();
 for(const [name,result] of answers){
  if(name==='canonicalDetail')continue;
  if(result.status===409||(name==='detail'&&result.status===404&&result.body?.pin&&pin&&result.body.pin!==pin)){view.mode='stale';view.error='stale_pin';return view;}
  if(result.body&&typeof result.body.pin==='string')pins.add(result.body.pin);
 }
 if(pins.size>1){view.mode='stale';view.error='stale_pin';return view;}
 const failed=answers.find(([name,result])=>!result.ok&&name!=='canonicalDetail'&&!(name==='detail'&&result.status===404));
 if(failed){view.mode='error';view.error=failed[1].error;view.pin=pin;return view;}
 for(const [name,result] of answers){
  const body=result.body||{};
  if(body.pin){view.pin=body.pin;view.snapshot=body.snapshot||view.snapshot;}
  if(name==='overview'){view.queues=body.queues||[];view.unavailableQueues=body.unavailableQueues||[];}
  if(name==='films'){view.filmResults=body.items||[];view.filmNext=body.nextCursor||null;view.filmUnavailable=body.unavailable?.reason||null;}
  if(name==='people'){view.personResults=body.items||[];view.personNext=body.nextCursor||null;}
  if(name==='detail'){if(result.status===404)view.entityMissing=true;else view.entity=body.item||null;}
 }
 // AIR-982: a queue keeps its snapshot groups, but a canonical-mode Person opens the canonical Person card (the server marks the record).
 if(state.kind==='person'&&view.entity?.canonicalPerson){
  const loaded=await loadAdminPersonDetail(state.id,{fetch:options.fetch,signal:options.signal});
  if(loaded.state==='aborted'){view.mode='aborted';return view;}
  adminPersonDetailInto(view,loaded);
 }
 const card=answers.find(([name])=>name==='canonicalDetail')?.[1];
 if(card){
  const built=adminCanonicalDetailView(card);
  view.canonicalDetail=built.detail;
  if(!built.hasVerdict){view.mode='error';view.error=card.error;return view;}
  view.entity=built.entity;view.entityMissing=built.missing;
  if(!await adminAttachFilmRead(view,options)){view.mode='aborted';return view;}
 }
 return view;
}
// The next page of one group under the held pin. A 409 or a stale cursor is reported, never silently refilled.
async function loadAdminMore(state,kind,cursor,options={}){
 if(kind==='film'&&adminCanonicalOn(state)){
  const canonical=await adminCall(ADMIN_CANONICAL_SEARCH,adminCanonicalParams(state,cursor),{fetch:options.fetch,signal:options.signal});
  if(!canonical.ok)return {mode:'error',error:canonical.error,items:[],nextCursor:null};
  if(!adminCanonicalEnvelope(canonical.body))return {mode:'error',error:'bad_envelope',items:[],nextCursor:null};
  const page=adminCanonicalPage(canonical.body);
  return {mode:'ready',error:null,items:page.items,nextCursor:page.next};
 }
 if(kind==='person'&&adminCanonicalOn(state)){
  const page=await loadAdminPersonSearch(state,{cursor,fetch:options.fetch,signal:options.signal});
  if(page.state==='aborted')return {mode:'aborted',error:'aborted',items:[],nextCursor:null};
  if(page.state==='ready')return {mode:'ready',error:null,items:page.items,nextCursor:page.next,person:true};
  if(page.state==='stale_cursor')return {mode:'person_stale',error:'stale_cursor',items:[],nextCursor:null,person:true};
  return {mode:'error',error:page.reason||page.code||'person_search_unavailable',items:[],nextCursor:null,person:true};
 }
 const held=kind==='person'?options.pin:null;
 const result=await adminCall(kind==='person'?'/people':'/films',{q:state.q||null,queue:state.queue||null,limit:ADMIN_PAGE_LIMIT,cursor},{fetch:options.fetch,signal:options.signal,pin:held});
 if(result.status===409)return {mode:'stale',error:'stale_pin',items:[],nextCursor:null};
 if(!result.ok)return {mode:'error',error:result.error,items:[],nextCursor:null};
 if(held&&result.body?.pin&&result.body.pin!==held)return {mode:'stale',error:'stale_pin',items:[],nextCursor:null};
 return {mode:'ready',error:null,items:result.body.items||[],nextCursor:result.body.nextCursor||null};
}
