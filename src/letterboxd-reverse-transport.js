// AIR-825 / ADR 0241 slice S4b (preparation, review round 1). The concrete Letterboxd transport of the dormant reverse adapter (AIR-824): it implements that adapter's injected
// transport contract (`{authorized:true, scope:'letterboxd', readState({tmdb}), resolveOrImport({tmdb})}`) over the repository's existing bounded-fetch and shared-coordinator patterns.
// DORMANT: nothing in the Worker imports this module, it is not bundled, and it makes no request unless a later, separately owner-authorized composition hands it a real fetch,
// `authorized:true` and — for the import operation alone — `allowImport:true` (default false: a transport composed without it can read but structurally cannot import).
//
// IDENTITY. The only identity is the composing fetch (in the Worker, the default Cloudflare egress fetch): no cookie, no Authorization header, no account session, no extra
// User-Agent — exactly the `Accept: text/html` shape of the existing film-page reads. Every request is sent with `redirect:'manual'`.
//
// OPERATION ALLOWLISTS, checked before EVERY actual request (initial and every hop), never only on the final URL:
//   - read chains: the initial request may be only the exact known `boxd.it/<lid>` for this operation, an exact `/film/<slug>/` landing, or the exact search URL
//     `/search/tmdb%3A<id>/` for this operation; every later request (hop or search candidate) may be only a `letterboxd.com/film/<slug>/` landing. `/tmdb/…` is never
//     allowed in a read chain, so a readState redirect to an import URL is a transport failure and that URL is never requested.
//   - the import chain: the initial request may be only the exact `/tmdb/<tmdb>` for this operation; every later request may be only a film landing. A redirect back to
//     any `/tmdb/…` (the same id included) is a transport failure: the import request is sent at most once per operation, physically, not only logically.
// A disallowed, off-site or unparseable hop target is a transport failure and is never fetched.
//
// GATES AT THE SEND BOUNDARY (review rounds 1-2). When the composition supplies the shared coordinator (and, for the strict read, the env), they are consulted before EVERY
// actual request (each hop and the search-to-candidate follow included, sharing one per-operation budget below): the priority probe must answer exactly `false`; a narrow
// STRICT cooldown read for this composition (the coordinator's own two SELECTs, fail-closed: mode row must read `enforce`, cooldown row must be readable and not cooling —
// the coordinator's fail-open peek semantics for other callers are unchanged) must pass; sends go through the coordinator's `guard` path (the caller owns the body),
// each bounded body — redirects included — is recorded once via `coordinator.after` before any follow decision, and a signal response on any hop is returned at once
// and never followed regardless of whether recording persisted. Every gate refusal is ONE typed stop shape `{kind:'failure', stop:true, until, reason, retry}` that the
// adapter's classification carries intact, so no reconciliation ever follows a stop. Per operation (one readState or one resolveOrImport, candidate follow included) at
// most REVERSE_TRANSPORT_MAX_REQUESTS physical requests and REVERSE_TRANSPORT_OPERATION_MS wall time; each hop's timeout is the smaller of its per-hop limit and the
// time left. The adapter's logical gates remain in force around the operation; this layer closes the gap between logical calls and hops.
//
// readState IS READ-ONLY and NEVER touches `/tmdb/<id>` (any request to that path, a HEAD included, can import server-side before it redirects). In order:
//   1. a landing the caller already knows (`knownLanding({tmdb})`, injected; in a Worker composition an indexed D1 read of the trusted claim/slug the TMDB owner already
//      holds): a lid is followed `boxd.it/<lid>` exactly like the existing bounded follow, a `/film/<slug>/` path is read directly. An invalid or throwing lookup fails
//      closed; it never falls through to search.
//   2. otherwise the site search the official documentation describes (`tmdb:<id>` returns films by TMDB ID): one GET of the exact search URL, candidates extracted with
//      the same LazyPoster `data-item-link` grammar the Watchlist parser proves. Exactly one candidate is followed and its landing answer returned.
// `not_imported` — the only answer that permits an import — additionally requires ALL of: the final URL is exactly the requested search URL (no redirect to another
// query); status 200; not a challenge page; the body complete (`</html>` present) and NOT truncated at the byte cap (truncation is tracked, never silently dropped);
// zero candidates; no next page; and the composition-supplied `recognizeZeroResult({tmdb, html, finalUrl})` affirmatively recognising this exact zero-result page. No
// stored legitimate zero-result fixture exists yet, so the default transport has no recognizer and NEVER answers `not_imported`: an unrecognised zero-candidate page is
// returned as the response it is (the adapter classifies it unresolved) and the import stays unreachable until a read-only phase captures the real signal and a reviewed
// slice teaches the recognizer from that fixture. Every `/tmdb/` request is a side-effecting attempt regardless of any expected upstream idempotence.
// A generic 404 is a response, never `not_imported` and never absence.
//
// resolveOrImport IS THE SIDE EFFECT, enabled only by `allowImport:true`: one manual-redirect GET of the exact `/tmdb/<movie id>` (the documented browser shortcut),
// film-landing hops only, the final answer returned in the contract shape. A timeout is a `failure` of cause `timeout`; the adapter then reconciles with one readState
// and never replays this call. The transport never names a policy refusal: page text is never classified as one.
import {allowedHop,isChallenge,isFilmPage} from './letterboxd-identity.js';

export const REVERSE_TRANSPORT_PAGE_MS=25000;
export const REVERSE_TRANSPORT_IMPORT_MS=30000;
export const REVERSE_TRANSPORT_MAX_BYTES=2*1024*1024;
export const REVERSE_TRANSPORT_MAX_REQUESTS=4;
export const REVERSE_TRANSPORT_OPERATION_MS=60000;

const TMDB=/^[1-9]\d{0,11}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const failure=cause=>({kind:'failure',cause});
const urlOf=value=>{try{return new URL(String(value));}catch{return null;}};
const isFilmUrl=url=>!!url&&url.origin==='https://letterboxd.com'&&isFilmPage(url);
const isExactSearchUrl=(url,tmdb)=>!!url&&url.origin==='https://letterboxd.com'&&!url.search&&url.pathname==='/search/'+encodeURIComponent('tmdb:'+tmdb)+'/';
const isExactImportUrl=(url,tmdb)=>!!url&&url.origin==='https://letterboxd.com'&&!url.search&&url.pathname==='/tmdb/'+tmdb;

// One attribute of one tag, single or double quoted (the shapes the existing parsers read); anything else is absent, never guessed.
function attrOf(tag,name){
 const match=String(tag).match(new RegExp('\\b'+name+'\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')','i'));
 return match?(match[1]??match[2]??null):null;
}

// The distinct film paths a search page offers, in the LazyPoster grammar the Watchlist parser already proves on the same site. Order is not trusted: the caller refuses ambiguity.
export function searchFilmPaths(html){
 const paths=new Set();
 for(const tag of String(html||'').matchAll(/<div\b[^>]*data-component-class="LazyPoster"[^>]*>/gi)){
  const link=attrOf(tag[0],'data-item-link');
  if(link&&/^\/film\/[a-z0-9-]+\/$/.test(link))paths.add(link);
 }
 return [...paths].sort();
}

const hasNextPage=html=>/<a\b[^>]*class="[^"]*\bnext\b[^"]*"/i.test(String(html||''));

// A bounded body read that KEEPS the truncation fact: `truncated` is true exactly when the body exceeded the cap (stream or whole-text), so completeness is never inferred from a sliced prefix.
async function boundedText(response,maxBytes){
 try{
  const body=response?.body;
  if(body&&typeof body.getReader==='function'){
   const reader=body.getReader(),chunks=[];
   let total=0,truncated=false;
   while(!truncated){
    const step=await reader.read();
    if(step.done)break;
    const value=step.value||new Uint8Array(0);
    if(value.byteLength>maxBytes-total){truncated=true;if(total<maxBytes){chunks.push(value.subarray(0,maxBytes-total));total=maxBytes;}break;}
    chunks.push(value);total+=value.byteLength;
   }
   try{const cancelled=reader.cancel();if(cancelled&&typeof cancelled.catch==='function')cancelled.catch(()=>{});}catch{/* the rest of the body is discarded */}
   const bytes=new Uint8Array(total);
   let offset=0;
   for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
   return {text:new TextDecoder('utf-8',{fatal:false}).decode(bytes),truncated};
  }
  if(typeof response?.text==='function'){
   const full=String(await response.text());
   return {text:full.slice(0,maxBytes),truncated:full.length>maxBytes};
  }
 }catch{/* an unreadable body is an empty body: the status and headers still classify */}
 return {text:'',truncated:false};
}

export function createReverseTransport(options={}){
 const fetchImpl=typeof options.fetchImpl==='function'?options.fetchImpl:null;
 const enabled=options.authorized===true&&fetchImpl!==null;
 const importEnabled=enabled&&options.allowImport===true;
 const pageMs=Number.isFinite(options.pageMs)&&options.pageMs>0?options.pageMs:REVERSE_TRANSPORT_PAGE_MS;
 const importMs=Number.isFinite(options.importMs)&&options.importMs>0?options.importMs:REVERSE_TRANSPORT_IMPORT_MS;
 const maxBytes=Number.isFinite(options.maxBytes)&&options.maxBytes>0?options.maxBytes:REVERSE_TRANSPORT_MAX_BYTES;
 const maxRequests=Number.isInteger(options.maxRequests)&&options.maxRequests>0?options.maxRequests:REVERSE_TRANSPORT_MAX_REQUESTS;
 const operationMs=Number.isFinite(options.operationMs)&&options.operationMs>0?options.operationMs:REVERSE_TRANSPORT_OPERATION_MS;
 const knownLanding=typeof options.knownLanding==='function'?options.knownLanding:null;
 const recognizeZeroResult=typeof options.recognizeZeroResult==='function'?options.recognizeZeroResult:null;
 const yieldToWatchlist=typeof options.yieldToWatchlist==='function'?options.yieldToWatchlist:null;
 const coordinator=plain(options.coordinator)&&typeof options.coordinator.fetch==='function'&&typeof options.coordinator.peek==='function'&&typeof options.coordinator.after==='function'?options.coordinator:null;
 const env=plain(options.env)&&options.env.DB&&typeof options.env.DB.prepare==='function'?options.env:null;
 // The guard path for a caller that owns the body (the coordinator's own contract): sends peek through the coordinator, this transport records each read body once via after.
 const guardedFetch=coordinator&&typeof coordinator.guard==='function'?coordinator.guard(fetchImpl):null;

 const newChain=()=>({sent:0,deadline:Date.now()+operationMs});
 // The ONE typed stop shape at this boundary: a failure the adapter classification carries with stop/until/retry intact, so no reconciliation follows it.
 const stopFailure=(reason,{until=null,retry='transport',cause='network'}={})=>({kind:'failure',cause,stop:true,until,reason,retry});

 // Narrow STRICT cooldown read for this composition only (the coordinator's own fail-open reads serve other callers unchanged): the mode row must exist and read
 // `enforce`, and the cooldown row must actually be readable; any D1 error, absence or non-enforce mode refuses. SQL is the coordinator's own two reads.
 async function strictCooldownStop(){
  if(env){
   try{
    const modeRow=await env.DB.prepare('SELECT mode FROM upstream_coordination WHERE id = 1').first();
    if(!modeRow||modeRow.mode!=='enforce')return stopFailure('cooldown_not_enforced');
    const row=await env.DB.prepare('SELECT until_at FROM upstream_cooldown WHERE scope = ?').bind('letterboxd').first();
    if(row&&Number(row.until_at)>Date.now())return stopFailure('upstream_cooldown',{until:Number(row.until_at)});
   }catch{return stopFailure('cooldown_unreadable');}
   return null;
  }
  if(coordinator){
   let gate;
   try{gate=await coordinator.peek('letterboxd');}catch{return stopFailure('cooldown_unreadable');}
   if(!plain(gate)||gate.mode!=='enforce')return stopFailure('cooldown_not_enforced');
   if(gate.skip!==false)return stopFailure('upstream_cooldown',{until:gate.until??null});
  }
  return null;
 }

 // Before one actual send: the priority probe (exactly false), the strict cooldown read, the shared physical-request budget and the operation deadline.
 // Any refusal is a typed stop and sends nothing.
 async function gate(chain){
  if(yieldToWatchlist){
   let due;
   try{due=await yieldToWatchlist();}catch{return stopFailure('yield_to_watchlist',{retry:'not_now'});}
   if(due!==false)return stopFailure('yield_to_watchlist',{retry:'not_now'});
  }
  const cooldownStop=await strictCooldownStop();
  if(cooldownStop)return cooldownStop;
  if(chain.sent>=maxRequests)return stopFailure('operation_budget_exhausted');
  const remaining=chain.deadline-Date.now();
  if(!(remaining>0))return stopFailure('operation_deadline_exceeded',{cause:'timeout'});
  return {remaining};
 }

 // One manual-redirect chain under an operation allowlist. Returns {answer, truncated}; the answer is in the adapter's contract shape, `truncated` is transport-internal.
 async function fetchChain(startUrl,{perHopMs,chain,allow}){
  let url=startUrl,initial=true;
  for(;;){
   const target=urlOf(url);
   if(!target||!allow(target,initial))return {answer:failure('network'),truncated:false};
   const gateResult=await gate(chain);
   if(gateResult.kind)return {answer:gateResult,truncated:false};
   chain.sent++;
   let response;
   try{
    const init={redirect:'manual',headers:{Accept:'text/html'},signal:AbortSignal.timeout(Math.min(perHopMs,gateResult.remaining))};
    response=guardedFetch?await guardedFetch(target.toString(),init):coordinator?await coordinator.fetch(fetchImpl,target.toString(),init,{scope:'letterboxd'}):await fetchImpl(target.toString(),init);
   }catch(error){
    // a coordinator skip at the send (the cooldown became active since the strict read) is a typed stop with its until; a thrown timeout stays a plain failure the adapter reconciles
    if(error?.code==='upstream_cooldown')return {answer:stopFailure('upstream_cooldown',{until:error.until??null}),truncated:false};
    return {answer:failure(error?.name==='TimeoutError'||error?.name==='AbortError'?'timeout':'network'),truncated:false};
   }
   const status=response?.status;
   if(!Number.isInteger(status))return {answer:failure('network'),truncated:false};
   // the body is read (bounded) for EVERY response, redirects included, and recorded once through the coordinator before any follow decision:
   // a signal on any hop is returned at once and never followed, regardless of whether recording it persisted.
   const {text,truncated}=await boundedText(response,maxBytes);
   if(coordinator){try{await coordinator.after('letterboxd',{status,headers:response.headers,html:text});}catch{/* coordination never fails a read */}}
   const answer={kind:'response',status,headers:response.headers,html:text,finalUrl:target.toString()};
   if(isChallenge(status,response.headers,text)||status===403||status===429)return {answer,truncated};
   if(status>=300&&status<400){
    const next=allowedHop(response.headers?.get?.('location'),target);
    if(!next)return {answer:failure('network'),truncated:false};
    url=next.toString();initial=false;
    continue;
   }
   return {answer,truncated};
  }
 }

 const filmOnly=(target,initial)=>isFilmUrl(target);

 async function readState(input={}){
  const tmdb=typeof input.tmdb==='number'?String(input.tmdb):input.tmdb;
  if(!enabled||typeof tmdb!=='string'||!TMDB.test(tmdb))return failure('network');
  const chain=newChain();
  if(knownLanding){
   let known;
   try{known=await knownLanding({tmdb});}catch{return failure('network');}
   if(known!==null&&known!==undefined){
    if(!plain(known))return failure('network');
    if(typeof known.lid==='string'){
     if(!LID.test(known.lid))return failure('network');
     const lid=known.lid;
     return (await fetchChain('https://boxd.it/'+lid,{perHopMs:pageMs,chain,allow:(target,initial)=>initial?(target.origin==='https://boxd.it'&&target.pathname==='/'+lid&&!target.search):isFilmUrl(target)})).answer;
    }
    if(typeof known.path==='string'){
     const landing=urlOf('https://letterboxd.com'+known.path);
     if(!landing||!isFilmUrl(landing))return failure('network');
     return (await fetchChain(landing.toString(),{perHopMs:pageMs,chain,allow:filmOnly})).answer;
    }
    return failure('network');
   }
  }
  const searchUrl='https://letterboxd.com/search/'+encodeURIComponent('tmdb:'+tmdb)+'/';
  const found=await fetchChain(searchUrl,{perHopMs:pageMs,chain,allow:(target,initial)=>initial?isExactSearchUrl(target,tmdb):isFilmUrl(target)});
  const search=found.answer;
  if(search.kind!=='response'||search.status!==200)return search;
  // a challenge page behind a 200 is a blocked answer, never a zero-candidate search page
  if(isChallenge(search.status,search.headers,search.html))return search;
  const finalUrl=urlOf(search.finalUrl);
  if(!finalUrl)return failure('network');
  if(isFilmUrl(finalUrl))return search;
  if(!isExactSearchUrl(finalUrl,tmdb))return search;
  if(found.truncated||!/<\/html\s*>\s*$/i.test(search.html))return search;
  const paths=searchFilmPaths(search.html);
  if(paths.length>1||hasNextPage(search.html))return search;
  if(paths.length===1)return (await fetchChain('https://letterboxd.com'+paths[0],{perHopMs:pageMs,chain,allow:filmOnly})).answer;
  // zero candidates is permission to import ONLY behind an affirmative, composition-supplied recognition of this exact page; without one the import stays unreachable
  if(recognizeZeroResult){
   let recognized=false;
   try{recognized=await recognizeZeroResult({tmdb,html:search.html,finalUrl:search.finalUrl});}catch{recognized=false;}
   if(recognized===true)return {kind:'not_imported'};
  }
  return search;
 }

 async function resolveOrImport(input={}){
  const tmdb=typeof input.tmdb==='number'?String(input.tmdb):input.tmdb;
  if(!importEnabled||typeof tmdb!=='string'||!TMDB.test(tmdb))return failure('network');
  const chain=newChain();
  return (await fetchChain('https://letterboxd.com/tmdb/'+tmdb,{perHopMs:importMs,chain,allow:(target,initial)=>initial?isExactImportUrl(target,tmdb):isFilmUrl(target)})).answer;
 }

 return Object.freeze({authorized:enabled,scope:'letterboxd',readState,resolveOrImport});
}
