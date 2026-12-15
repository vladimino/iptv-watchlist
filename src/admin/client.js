// Browser client of the owner-only admin API behind the same Cloudflare Access session as the page. It sends GET
// requests to /api/admin/* with the snapshot pin it holds, assembles one page view from the overview, the two searches
// and the detail read, and reports the pin and error states of each answer. It stores nothing and sends no
// credential: the browser session is the only authorization. The Person name confirmation posts from its own client.
const ADMIN_API='/api/admin';
const ADMIN_PAGE_LIMIT=25;
const ADMIN_FILM_QUEUE_CODES=['localization-missing','localization-provisional','localization-conflict','identity-unresolved','identity-ambiguous','identity-rejected','metadata-missing','metadata-stale','metadata-failed','external-id-conflict'];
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
// AIR-936 (ADR 0243 slice S8): the opt-in canonical Film search and detail by film.id. `state.canonical` is the explicit page switch
// (`?search=canonical`); without it every call below is skipped and the page behaves exactly as before. Search never carries a snapshot pin.
const ADMIN_CANONICAL_SEARCH='/film-search';
function adminCanonicalOn(state){return !!state&&state.canonical===true;}
function adminCanonicalSearching(state){return adminCanonicalOn(state)&&!!state.q&&!state.queue;}
function adminCanonicalFilm(item){
 const title=item.title&&typeof item.title.value==='string'?item.title.value:null;
 return {id:item.filmId,canonical:true,preferred:title,originalTitle:item.originalTitle??null,year:item.year??null,titleState:item.titleState||null,titleConflict:item.titleConflict||null,matched:item.matched||null,matchedStale:item.matchedStale===true,inWatchlist:item.inWatchlist===true,permalink:item.permalink||null};
}
// One canonical result item as a page row. A film item is a row with its film id; an id verdict that names a Film (found, redirected, or an unverified slug
// candidate the reader lists) is that row with the verdict named; every other verdict is a typed row with no link (a conflict never carries a competing id).
function adminCanonicalRow(item){
 if(!item||typeof item!=='object')return null;
 if(item.kind==='identity'){
  const requested=item.requested&&typeof item.requested==='object'&&typeof item.requested.input==='string'?item.requested.input:null;
  if(item.film)return {...adminCanonicalFilm(item.film),verdict:item.verdict||'found',...(item.verdict==='redirected'?{redirectedFrom:requested}:{}),reason:item.reason||null};
  return {id:null,canonical:true,verdict:item.verdict||'unavailable',reason:item.reason||null,requested};
 }
 return item.filmId?adminCanonicalFilm(item):null;
}
function adminCanonicalPage(body){
 return {items:(Array.isArray(body?.items)?body.items:[]).map(adminCanonicalRow).filter(Boolean),next:typeof body?.next==='string'&&body.next?body.next:null,unavailable:Array.isArray(body?.unavailable)?body.unavailable:[],workBound:body?.workBound===true,indexLag:Number(body?.indexLag)||0};
}
// The canonical detail answer as a page view: the shared verdict and display title, the Film's aliases and, when the Film is in the published
// programme, the existing review record (its owner actions stay as they are). A Film outside the programme has no review record and no actions.
function adminCanonicalDetailView(result){
 const body=result.body||{};
 const verdict=body.verdict&&typeof body.verdict==='object'?body.verdict:null;
 const detail={verdict:verdict?.verdict||'unavailable',reason:verdict?.reason||null,filmId:verdict?.filmId||null,redirectedFrom:Array.isArray(verdict?.redirectedFrom)?verdict.redirectedFrom:[],permalink:verdict?.permalink||null,display:verdict?.display||null,claims:Array.isArray(verdict?.claims)?verdict.claims:[],sections:verdict?.sections||null,aliases:Array.isArray(body.aliases)?body.aliases:null,review:body.review&&typeof body.review==='object'?{state:body.review.state,reason:body.review.reason||null}:null};
 const entity=body.review&&body.review.state==='member'?body.review.item||null:null;
 return {detail,entity,pin:entity&&typeof body.review.pin==='string'?body.review.pin:null,missing:detail.verdict==='absent'||detail.verdict==='invalid'};
}
// The page view for one URL state. `options.pin`, `options.queues` and `options.snapshot` are what the page already holds;
// the overview is fetched only when no queue list is held. Answers from different snapshots, or a 409, make the view
// `stale`: the page keeps what it shows and asks the owner to reload without the pin.
async function loadAdminLive(state,options={}){
 const view=adminEmptyView(state,options);
 const pin=options.pin||null,common={fetch:options.fetch,signal:options.signal,pin};
 const kinds=adminQueueKinds(state.queue);
 if(state.queue&&!kinds.film&&!kinds.person){view.mode='error';view.error='unknown_queue';return view;}
 const calls=[];
 if(!options.queues)calls.push(['overview',adminCall('/overview',{},common)]);
 if(state.q||state.queue){
  const params={q:state.q||null,queue:state.queue||null,limit:ADMIN_PAGE_LIMIT};
  if(adminCanonicalSearching(state)&&kinds.film)calls.push(['canonicalFilms',adminCall(ADMIN_CANONICAL_SEARCH,{q:state.q,limit:ADMIN_PAGE_LIMIT},{fetch:options.fetch,signal:options.signal})]);
  else if(kinds.film)calls.push(['films',adminCall('/films',params,common)]);
  if(kinds.person)calls.push(['people',adminCall('/people',params,common)]);
 }
 const canonicalDetail=adminCanonicalOn(state)&&state.kind!=='person'&&!!state.id;
 if(canonicalDetail)calls.push(['canonicalDetail',adminCall('/film-id/'+encodeURIComponent(state.id),{},{fetch:options.fetch,signal:options.signal})]);
 else if(state.id)calls.push(['detail',adminCall(adminDetailPath(state.kind,state.id),{},common)]);
 const answers=await Promise.all(calls.map(([name,promise])=>promise.then(result=>[name,result])));
 if(answers.some(([,result])=>result.error==='aborted')){view.mode='aborted';return view;}
 const pins=new Set();
 for(const [name,result] of answers){
  if(name==='canonicalFilms'||name==='canonicalDetail'){if(name==='canonicalDetail'&&result.body?.review?.pin)pins.add(result.body.review.pin);continue;}
  if(result.status===409||(name==='detail'&&result.status===404&&result.body?.pin&&pin&&result.body.pin!==pin)){view.mode='stale';view.error='stale_pin';return view;}
  if(result.body&&typeof result.body.pin==='string')pins.add(result.body.pin);
 }
 if(pins.size>1){view.mode='stale';view.error='stale_pin';return view;}
 const failed=answers.find(([name,result])=>!result.ok&&!(name==='detail'&&result.status===404)&&!(name==='canonicalDetail'&&result.body?.verdict));
 if(failed){view.mode='error';view.error=failed[1].error;view.pin=pin;return view;}
 for(const [name,result] of answers){
  const body=result.body||{};
  if(body.pin){view.pin=body.pin;view.snapshot=body.snapshot||view.snapshot;}
  if(name==='overview'){view.queues=body.queues||[];view.unavailableQueues=body.unavailableQueues||[];}
  if(name==='films'){view.filmResults=body.items||[];view.filmNext=body.nextCursor||null;}
  if(name==='people'){view.personResults=body.items||[];view.personNext=body.nextCursor||null;}
  if(name==='detail'){if(result.status===404)view.entityMissing=true;else view.entity=body.item||null;}
  if(name==='canonicalFilms'){const page=adminCanonicalPage(body);view.filmResults=page.items;view.filmNext=page.next;view.canonicalSearch=page;}
  if(name==='canonicalDetail'){const built=adminCanonicalDetailView(result);view.canonicalDetail=built.detail;view.entity=built.entity;view.entityMissing=built.missing;if(built.pin)view.pin=built.pin;}
 }
 return view;
}
// The next page of one group under the held pin. A 409 or a stale cursor is reported, never silently refilled.
async function loadAdminMore(state,kind,cursor,options={}){
 if(kind==='film'&&adminCanonicalSearching(state)){
  const canonical=await adminCall(ADMIN_CANONICAL_SEARCH,{q:state.q,limit:ADMIN_PAGE_LIMIT,cursor},{fetch:options.fetch,signal:options.signal});
  if(!canonical.ok)return {mode:'error',error:canonical.error,items:[],nextCursor:null};
  const page=adminCanonicalPage(canonical.body);
  return {mode:'ready',error:null,items:page.items,nextCursor:page.next};
 }
 const result=await adminCall(kind==='person'?'/people':'/films',{q:state.q||null,queue:state.queue||null,limit:ADMIN_PAGE_LIMIT,cursor},{fetch:options.fetch,signal:options.signal,pin:options.pin});
 if(result.status===409)return {mode:'stale',error:'stale_pin',items:[],nextCursor:null};
 if(!result.ok)return {mode:'error',error:result.error,items:[],nextCursor:null};
 if(options.pin&&result.body?.pin&&result.body.pin!==options.pin)return {mode:'stale',error:'stale_pin',items:[],nextCursor:null};
 return {mode:'ready',error:null,items:result.body.items||[],nextCursor:result.body.nextCursor||null};
}
