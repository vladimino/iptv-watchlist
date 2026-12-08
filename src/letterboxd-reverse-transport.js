// AIR-825 / ADR 0241 slice S4b (preparation). The concrete Letterboxd transport of the dormant reverse adapter (AIR-824): it implements that adapter's injected transport contract
// (`{authorized:true, scope:'letterboxd', readState({tmdb}), resolveOrImport({tmdb})}`) over the repository's existing bounded-fetch pattern. DORMANT: nothing in the Worker imports this
// module, it is not bundled, and it makes no request unless a later, separately owner-authorized composition hands it a real fetch and `authorized:true`. It adds no table, queue, flag,
// scheduler or store, and it never names a policy refusal: a refusal the transport cannot name from a closed, documented signal is returned as an ordinary response or failure and the
// adapter classifies it unresolved, never as typed refusal evidence and never as absence.
//
// IDENTITY AND REDIRECTS. The only identity is the fetch the composing slice supplies (in the Worker, the default Cloudflare egress fetch): no cookie, no Authorization header, no
// account session and no User-Agent beyond the fetch default, exactly the header shape of the existing film-page reads (`Accept: text/html`). Every request is sent with
// `redirect:'manual'` and hops are followed here, at most four, only through `allowedHop` (https on letterboxd.com or boxd.it); any other hop, a missing Location or a fifth hop is a
// transport failure, so a lost or blocked answer reconciles by reading (the adapter's rule), never by replaying the import.
//
// readState IS READ-ONLY and NEVER touches `/tmdb/<id>` (any request to that path, a HEAD included, can import server-side before it redirects). In order:
//   1. a landing the caller already knows (`knownLanding({tmdb})`, injected; in a Worker composition an indexed D1 read of the trusted claim/slug the TMDB owner already holds):
//      a lid is followed `boxd.it/<lid>` exactly like the existing bounded follow, a `/film/<slug>/` path is read directly. An invalid or throwing lookup fails closed as a
//      transport failure; it never falls through to search.
//   2. otherwise the site search the official documentation describes (`tmdb:<id>` returns films by TMDB id): one GET of `/search/tmdb%3A<id>/`, film candidates extracted with the
//      same LazyPoster `data-item-link` grammar the Watchlist parser proves. Zero candidates on a complete 200 page with no next page is the ONLY `not_imported` answer (the only
//      answer that permits an import); exactly one candidate is followed and its own answer returned; more than one candidate, a next page, a challenge behind a 200, a non-200 (a generic 404 included), a
//      truncated body or a final URL outside `/search/` and the film landing is returned as the response it is, so the adapter classifies it unresolved, never permission to import.
//      `not_imported` is not proof of absence for admission; a false negative only sends the documented `/tmdb/` request, which redirects to the existing page when the film is
//      already imported, and a false positive can never verify because the landing's own movie id must still equal the request.
//
// resolveOrImport IS THE SIDE EFFECT, called by the adapter at most once per attempt: one manual-redirect GET of `/tmdb/<movie id>` (the documented browser shortcut), hops followed
// as above, the final answer returned in the contract shape. A timeout is a `failure` of cause `timeout`; the adapter then reconciles with one readState and never replays this call.
import {allowedHop,isChallenge,isFilmPage} from './letterboxd-identity.js';

export const REVERSE_TRANSPORT_PAGE_MS=25000;
export const REVERSE_TRANSPORT_IMPORT_MS=30000;
export const REVERSE_TRANSPORT_MAX_BYTES=2*1024*1024;
export const REVERSE_TRANSPORT_MAX_HOPS=4;

const TMDB=/^[1-9]\d{0,11}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const failure=cause=>({kind:'failure',cause});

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

async function boundedText(response,maxBytes){
 try{
  const body=response?.body;
  if(body&&typeof body.getReader==='function'){
   const reader=body.getReader(),chunks=[];
   let total=0;
   while(total<maxBytes){
    const step=await reader.read();
    if(step.done)break;
    const value=step.value||new Uint8Array(0);
    chunks.push(value.byteLength>maxBytes-total?value.subarray(0,maxBytes-total):value);
    total+=Math.min(value.byteLength,maxBytes-total);
   }
   try{const cancelled=reader.cancel();if(cancelled&&typeof cancelled.catch==='function')cancelled.catch(()=>{});}catch{/* the rest of the body is discarded */}
   const bytes=new Uint8Array(total);
   let offset=0;
   for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
   return new TextDecoder('utf-8',{fatal:false}).decode(bytes);
  }
  if(typeof response?.text==='function')return String(await response.text()).slice(0,maxBytes);
 }catch{/* an unreadable body is an empty body: the status and headers still classify */}
 return '';
}

export function createReverseTransport(options={}){
 const fetchImpl=typeof options.fetchImpl==='function'?options.fetchImpl:null;
 const enabled=options.authorized===true&&fetchImpl!==null;
 const pageMs=Number.isFinite(options.pageMs)&&options.pageMs>0?options.pageMs:REVERSE_TRANSPORT_PAGE_MS;
 const importMs=Number.isFinite(options.importMs)&&options.importMs>0?options.importMs:REVERSE_TRANSPORT_IMPORT_MS;
 const maxBytes=Number.isFinite(options.maxBytes)&&options.maxBytes>0?options.maxBytes:REVERSE_TRANSPORT_MAX_BYTES;
 const knownLanding=typeof options.knownLanding==='function'?options.knownLanding:null;

 // One manual-redirect request chain: {kind:'response',status,headers,html,finalUrl} or a failure. A thrown timeout keeps its own cause; every other throw is a network failure.
 async function fetchFinal(startUrl,timeoutMs){
  let url=startUrl;
  for(let hop=0;hop<=REVERSE_TRANSPORT_MAX_HOPS;hop++){
   let response;
   try{response=await fetchImpl(url,{redirect:'manual',headers:{Accept:'text/html'},signal:AbortSignal.timeout(timeoutMs)});}
   catch(error){return failure(error?.name==='TimeoutError'||error?.name==='AbortError'?'timeout':'network');}
   const status=response?.status;
   if(!Number.isInteger(status))return failure('network');
   if(status>=300&&status<400){
    const next=allowedHop(response.headers?.get?.('location'),url);
    if(!next||hop===REVERSE_TRANSPORT_MAX_HOPS)return failure('network');
    url=next.toString();
    continue;
   }
   const html=await boundedText(response,maxBytes);
   return {kind:'response',status,headers:response.headers,html,finalUrl:url};
  }
  return failure('network');
 }

 async function readState(input={}){
  const tmdb=typeof input.tmdb==='number'?String(input.tmdb):input.tmdb;
  if(!enabled||typeof tmdb!=='string'||!TMDB.test(tmdb))return failure('network');
  if(knownLanding){
   let known;
   try{known=await knownLanding({tmdb});}catch{return failure('network');}
   if(known!==null&&known!==undefined){
    if(!plain(known))return failure('network');
    if(typeof known.lid==='string'){
     if(!LID.test(known.lid))return failure('network');
     return fetchFinal('https://boxd.it/'+known.lid,pageMs);
    }
    if(typeof known.path==='string'){
     let landing=null;
     try{landing=new URL('https://letterboxd.com'+known.path);}catch{landing=null;}
     if(!landing||!isFilmPage(landing))return failure('network');
     return fetchFinal(landing.toString(),pageMs);
    }
    return failure('network');
   }
  }
  const search=await fetchFinal('https://letterboxd.com/search/'+encodeURIComponent('tmdb:'+tmdb)+'/',pageMs);
  if(search.kind!=='response'||search.status!==200)return search;
  // a challenge page behind a 200 is a blocked answer, never a zero-candidate search page
  if(isChallenge(search.status,search.headers,search.html))return search;
  let finalUrl=null;
  try{finalUrl=new URL(search.finalUrl);}catch{finalUrl=null;}
  if(!finalUrl)return failure('network');
  if(isFilmPage(finalUrl))return search;
  if(!finalUrl.pathname.startsWith('/search/'))return search;
  if(!/<\/html\s*>\s*$/i.test(search.html))return search;
  const paths=searchFilmPaths(search.html);
  if(paths.length>1||hasNextPage(search.html))return search;
  if(paths.length===1)return fetchFinal('https://letterboxd.com'+paths[0],pageMs);
  return {kind:'not_imported'};
 }

 async function resolveOrImport(input={}){
  const tmdb=typeof input.tmdb==='number'?String(input.tmdb):input.tmdb;
  if(!enabled||typeof tmdb!=='string'||!TMDB.test(tmdb))return failure('network');
  return fetchFinal('https://letterboxd.com/tmdb/'+tmdb,importMs);
 }

 return Object.freeze({authorized:enabled,scope:'letterboxd',readState,resolveOrImport});
}
