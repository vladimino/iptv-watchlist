// AIR-825 / ADR 0241 slice S4b (preparation, DORMANT): the concrete reverse transport (src/letterboxd-reverse-transport.js) over in-process fake fetches, composed with the REAL
// dormant adapter (src/letterboxd-reverse-resolve.js) and the REAL page parser on the stored real markup. No request leaves this process. Covered: the read-only readState order
// (known landing by lid/path, then the documented `tmdb:<id>` site search), `not_imported` only on a complete zero-candidate search page, generic 404 and ambiguity never permitting
// an import, exactly one `/tmdb/<id>` request per uncertain import with read-first reconciliation and never a replay, manual-redirect handling through allowed hops only, the closed
// header identity, and that the transport names no refusal from page text. Nothing here wires the transport to a live path.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {loadPageTools} from '../scripts/letterboxd-identity-resolve.mjs';
import {createReverseAcquire} from '../src/letterboxd-reverse-resolve.js';
import * as TRANSPORT from '../src/letterboxd-reverse-transport.js';
import {createReverseTransport,searchFilmPaths} from '../src/letterboxd-reverse-transport.js';

const tools=loadPageTools();
const dir='tests/fixtures/air-678-letterboxd-real-markup/';
const REAL=fs.readFileSync(dir+'movie-with-tmdb-id.html','utf8'); // toy-soldiers, lid 1Vuo, TMDB movie 10750
const TMDB_ID='10750';
const LANDING='/film/toy-soldiers/';
const headersOf=map=>({get:key=>map[String(key).toLowerCase()]??null});
const fakeResponse=(status,html='',extra={})=>({status,headers:headersOf(extra.headers||{}),body:null,text:async()=>html});

function router(routes){
 const calls=[];
 const fetchImpl=async(url,init={})=>{
  const target=String(url);
  calls.push({url:target,init});
  for(const [needle,answer] of routes){
   if(target.includes(needle))return typeof answer==='function'?answer(target,init):answer;
  }
  throw new Error('no fake route for '+target);
 };
 return {calls,fetchImpl};
}
const searchHtml=(paths=[],extra='')=>`<html><body>${paths.map(p=>`<div data-component-class="LazyPoster" data-item-name="x" data-item-link="${p}"></div>`).join('')}${extra}</body></html>`;
const cooldownStub=()=>{
 const calls=[];
 return {calls,peek:async()=>({mode:'enforce',skip:false}),after:async(scope,answer)=>{calls.push({scope,status:answer.status});return null;}};
};
const acquireFor=(transport,cooldown,over={})=>createReverseAcquire({tmdb:TMDB_ID,route:'watchlist_admission',tools,transport,cooldown,yieldToWatchlist:async()=>false,...over});
const importCalls=calls=>calls.filter(c=>c.url.includes('/tmdb/'));
const assertRequestShape=calls=>{
 for(const call of calls){
  assert.equal(call.init.redirect,'manual',call.url);
  assert.deepEqual(Object.keys(call.init.headers).sort(),['Accept'],call.url);
  assert.equal(call.init.headers.Accept,'text/html',call.url);
  assert.ok(call.init.signal,`a timeout signal rides ${call.url}`);
 }
};

// ===== 1. dormant surface, closed identity, fail closed without composition =====
{
 assert.deepEqual(Object.keys(TRANSPORT).sort(),['REVERSE_TRANSPORT_IMPORT_MS','REVERSE_TRANSPORT_MAX_BYTES','REVERSE_TRANSPORT_MAX_HOPS','REVERSE_TRANSPORT_PAGE_MS','createReverseTransport','searchFilmPaths'].sort());
 assert.equal(fs.readFileSync('build.mjs','utf8').includes('letterboxd-reverse-transport'),false,'not bundled');
 const importers=fs.readdirSync('src',{recursive:true}).filter(file=>String(file).endsWith('.js')&&/from\s+['"][^'"]*letterboxd-reverse-transport/.test(fs.readFileSync(path.join('src',String(file)),'utf8')));
 assert.deepEqual(importers,[],'no source file imports the dormant transport');
 for(const options of [{},{authorized:true},{fetchImpl:async()=>fakeResponse(200,REAL)}]){
  const transport=createReverseTransport(options);
  assert.equal(transport.authorized,false,'not composed without authorized:true and a fetch');
  assert.deepEqual(await transport.readState({tmdb:TMDB_ID}),{kind:'failure',cause:'network'});
  assert.deepEqual(await transport.resolveOrImport({tmdb:TMDB_ID}),{kind:'failure',cause:'network'});
 }
 const {calls,fetchImpl}=router([]);
 const disabled=createReverseTransport({authorized:true,fetchImpl});
 assert.equal(disabled.authorized,true);
 assert.deepEqual(await disabled.readState({tmdb:'tmdb_10750'}),{kind:'failure',cause:'network'});
 assert.deepEqual(await disabled.resolveOrImport({tmdb:'../x'}),{kind:'failure',cause:'network'});
 assert.equal(calls.length,0,'an invalid movie id makes no request');
 // an unauthorized transport composed into the real adapter fails closed before any call
 const refused=await acquireFor(createReverseTransport({fetchImpl}),cooldownStub())({requestId:'r',attempt:1});
 assert.deepEqual([refused.ok,refused.reason,refused.calls.read,refused.calls.import],[false,'transport_not_authorized',0,0]);
 assert.equal(calls.length,0);
}

// ===== 2. search extraction grammar (the proven LazyPoster shape, nothing broader) =====
{
 assert.deepEqual(searchFilmPaths(searchHtml([LANDING,LANDING,'/film/other/','https://evil.test/film/x/','/film/UPPER/'])),['/film/other/','/film/toy-soldiers/']);
 assert.deepEqual(searchFilmPaths(`<div data-component-class="LazyPoster" data-item-link='/film/single-quoted/'></div>`),['/film/single-quoted/']);
 assert.deepEqual(searchFilmPaths('<a href="/film/not-a-poster/">x</a>'),[]);
 assert.deepEqual(searchFilmPaths(''),[]);
}

// ===== 3. readState by a known lid: the existing bounded follow, no import =====
{
 const {calls,fetchImpl}=router([
  ['boxd.it/1Vuo',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com'+LANDING}})],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl,knownLanding:async({tmdb})=>tmdb===TMDB_ID?{lid:'1Vuo'}:null});
 const out=await acquireFor(transport,cooldownStub())({requestId:'r',attempt:1});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual([out.pair.tmdb,out.pair.lid],[TMDB_ID,'1Vuo']);
 assert.deepEqual(calls.map(c=>c.url),['https://boxd.it/1Vuo','https://letterboxd.com'+LANDING]);
 assert.equal(importCalls(calls).length,0,'a known landing settles by reading, never by import');
 assertRequestShape(calls);
}
// a known path is read directly; an invalid known landing fails closed and never falls through to search
{
 const {calls,fetchImpl}=router([['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)]]);
 const byPath=createReverseTransport({authorized:true,fetchImpl,knownLanding:async()=>({path:LANDING})});
 const out=await acquireFor(byPath,cooldownStub())({requestId:'r',attempt:1});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual(calls.map(c=>c.url),['https://letterboxd.com'+LANDING]);
 for(const known of [async()=>({lid:'bad lid!'}),async()=>({path:'/search/x/'}),async()=>{throw new Error('lookup down');},async()=>'nope']){
  const fake=router([]);
  const transport=createReverseTransport({authorized:true,fetchImpl:fake.fetchImpl,knownLanding:known});
  assert.deepEqual(await transport.readState({tmdb:TMDB_ID}),{kind:'failure',cause:'network'});
  assert.equal(fake.calls.length,0,'an invalid or failing known-landing lookup makes no request and no search');
 }
}

// ===== 4. readState by search: one candidate follows its landing; zero complete candidates is the only not_imported =====
{
 const {calls,fetchImpl}=router([
  ['/search/',()=>fakeResponse(200,searchHtml([LANDING]))],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 const out=await acquireFor(transport,cooldownStub())({requestId:'r',attempt:1});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.ok(calls[0].url.startsWith('https://letterboxd.com/search/tmdb%3A'+TMDB_ID+'/'),calls[0].url);
 assert.equal(importCalls(calls).length,0);
 assertRequestShape(calls);
}
{
 const {fetchImpl}=router([['/search/',()=>fakeResponse(200,searchHtml([]))]]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 assert.deepEqual(await transport.readState({tmdb:TMDB_ID}),{kind:'not_imported'});
}
for(const [name,searchAnswer] of [
 ['generic 404',()=>fakeResponse(404,'<html><body>missing</body></html>')],
 ['truncated zero page',()=>fakeResponse(200,searchHtml([]).slice(0,20))],
 ['zero with a next page',()=>fakeResponse(200,searchHtml([],'<a class="next" href="/search/tmdb%3A10750/page/2/">next</a>'))],
 ['two candidates',()=>fakeResponse(200,searchHtml([LANDING,'/film/other-film/']))],
 ['redirect off site',()=>fakeResponse(302,'',{headers:{location:'https://evil.test/film/toy-soldiers/'}})],
]){
 const {calls,fetchImpl}=router([['/search/',searchAnswer]]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 const out=await acquireFor(transport,cooldownStub())({requestId:'r',attempt:1});
 assert.equal(out.ok,false,name);
 assert.equal(out.calls.import,0,name+': never an import');
 assert.equal(importCalls(calls).length,0,name);
 assertRequestShape(calls);
}

// ===== 5. the import: exactly one /tmdb/ request, hops followed, lost reply reconciled by reading =====
{
 const {calls,fetchImpl}=router([
  ['/search/',()=>fakeResponse(200,searchHtml([]))],
  ['/tmdb/'+TMDB_ID,()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com'+LANDING}})],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 const out=await acquireFor(transport,cooldownStub())({requestId:'r',attempt:1});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.equal(importCalls(calls).length,1,'exactly one import request');
 assert.deepEqual([out.calls.read,out.calls.import],[1,1]);
 assertRequestShape(calls);
}
// a lost import reply (timeout) reconciles by one readState and never replays the import
{
 let searches=0;
 const {calls,fetchImpl}=router([
  ['/search/',()=>++searches===1?fakeResponse(200,searchHtml([])):fakeResponse(200,searchHtml([LANDING]))],
  ['/tmdb/'+TMDB_ID,()=>{const error=new Error('timed out');error.name='TimeoutError';throw error;}],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 const out=await acquireFor(transport,cooldownStub())({requestId:'r',attempt:1});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.equal(importCalls(calls).length,1,'the import is never replayed after an uncertain outcome');
 assert.equal(searches,2,'read first, then one reconciling read');
 assert.deepEqual([out.calls.read,out.calls.import],[2,1]);
}
// a blocked import redirect is one import request and a failure the adapter can only reconcile by reading
{
 const {calls,fetchImpl}=router([
  ['/search/',()=>fakeResponse(200,searchHtml([]))],
  ['/tmdb/'+TMDB_ID,()=>fakeResponse(302,'',{headers:{location:'https://evil.test/takeover'}})],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 const out=await acquireFor(transport,cooldownStub())({requestId:'r',attempt:1});
 assert.equal(out.ok,false,JSON.stringify(out));
 assert.deepEqual([out.calls.read,out.calls.import,out.importSent],[2,1,true]);
 assert.equal(importCalls(calls).length,1,'no second /tmdb/ request after a blocked redirect');
 assert.equal(calls.some(c=>c.url.includes('evil.test')),false,'an off-site hop is never requested');
}

// ===== 6. stops and refusals: the transport names no refusal; signals stay the adapter's =====
{
 const refusalWords='<html><body>adult video tv import refused</body></html>';
 const {fetchImpl}=router([['/tmdb/'+TMDB_ID,()=>fakeResponse(200,refusalWords)]]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 const answer=await transport.resolveOrImport({tmdb:TMDB_ID});
 assert.equal(answer.kind,'response','page text never becomes a named refusal');
 const out=await createReverseAcquire({tmdb:TMDB_ID,route:'watchlist_admission',tools,transport:{authorized:true,scope:'letterboxd',readState:async()=>({kind:'not_imported'}),resolveOrImport:transport.resolveOrImport},cooldown:cooldownStub(),yieldToWatchlist:async()=>false})({requestId:'r',attempt:1});
 assert.deepEqual([out.ok,out.outcome,out.refusalRecorded],[false,'unresolved',undefined],'an un-named refusal-shaped page creates no evidence and no absence');
}
{
 const {calls,fetchImpl}=router([['/search/',()=>fakeResponse(403,'<html><body>forbidden</body></html>')]]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 const cooldown=cooldownStub();
 const out=await acquireFor(transport,cooldown)({requestId:'r',attempt:1});
 assert.deepEqual([out.ok,out.reason,out.stop],[false,'forbidden',true]);
 assert.deepEqual(cooldown.calls.map(c=>[c.scope,c.status]),[['letterboxd',403]],'the sent 403 is recorded once in the shared scope by the adapter');
 assert.equal(calls.length,1,'nothing is read or sent after the stop');
 assert.equal(importCalls(calls).length,0);
}
// a challenge behind a search 200 is a response answer the adapter stops on, not a zero-candidate page
{
 const challengeHtml='<html><head><title>Just a moment...</title></head><body>cf-chl</body></html>';
 const {fetchImpl}=router([['/search/',()=>fakeResponse(200,challengeHtml)]]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 assert.equal((await transport.readState({tmdb:TMDB_ID})).kind,'response');
 const out=await acquireFor(transport,cooldownStub())({requestId:'r',attempt:1});
 assert.deepEqual([out.ok,out.reason,out.stop,out.calls.import],[false,'challenge',true,0]);
}

console.log('letterboxd-reverse-transport: ok');
