// AIR-825 / ADR 0241 slice S4b (preparation, DORMANT): the concrete reverse transport (src/letterboxd-reverse-transport.js) over in-process fake fetches, composed with the REAL
// dormant adapter (src/letterboxd-reverse-resolve.js) and the REAL page parser on the stored real markup. No request leaves this process. Covered: the read-only readState order
// (known landing by lid/path, then the documented `tmdb:<id>` site search), `not_imported` only on a complete zero-candidate search page, generic 404 and ambiguity never permitting
// an import, exactly one `/tmdb/<id>` request per uncertain import with read-first reconciliation and never a replay, manual-redirect handling through allowed hops only, the closed
// header identity, and that the transport names no refusal from page text. Nothing here wires the transport to a live path.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {loadPageTools} from '../scripts/letterboxd-identity-resolve.mjs';
import {classifyReverseAnswer,createReverseAcquire} from '../src/letterboxd-reverse-resolve.js';
import * as TRANSPORT from '../src/letterboxd-reverse-transport.js';
import {createReverseTransport,searchFilmPaths} from '../src/letterboxd-reverse-transport.js';
import {createCoordinator} from '../src/upstream-cooldown.js';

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
 assert.deepEqual(Object.keys(TRANSPORT).sort(),['REVERSE_TRANSPORT_IMPORT_MS','REVERSE_TRANSPORT_MAX_BYTES','REVERSE_TRANSPORT_MAX_REQUESTS','REVERSE_TRANSPORT_OPERATION_MS','REVERSE_TRANSPORT_PAGE_MS','createReverseTransport','searchFilmPaths'].sort());
 // AIR-825 S4b composition: bundled only for the inactive Phase 1 verification, whose module is the ONLY importer and always composes allowImport:false without a recognizer.
 const importers=fs.readdirSync('src',{recursive:true}).filter(file=>String(file).endsWith('.js')&&/from\s+['"][^'"]*letterboxd-reverse-transport/.test(fs.readFileSync(path.join('src',String(file)),'utf8')));
 assert.deepEqual(importers.map(file=>String(file).replace(/\\/g,'/')),['letterboxd-reverse-verification.js'],'only the inactive Phase 1 verification module imports the transport');
 const composed=fs.readFileSync('src/letterboxd-reverse-verification.js','utf8').replace(/\/\/.*$/gm,'');
 assert.match(composed,/createReverseTransport\(\{authorized:true,allowImport:false,/,'always composed read-only');
 assert.equal(/allowImport:true|recognizeZeroResult/.test(composed),false,'no import and no recognizer in the composition');
 for(const options of [{},{authorized:true},{fetchImpl:async()=>fakeResponse(200,REAL)}]){
  const transport=createReverseTransport(options);
  assert.equal(transport.authorized,false,'not composed without authorized:true and a fetch');
  assert.deepEqual(await transport.readState({tmdb:TMDB_ID}),{kind:'failure',cause:'network'});
  assert.deepEqual(await transport.resolveOrImport({tmdb:TMDB_ID}),{kind:'failure',cause:'network'});
 }
 const {calls,fetchImpl}=router([]);
 const disabled=createReverseTransport({authorized:true,fetchImpl});
 assert.equal(disabled.authorized,true);
 assert.deepEqual(await disabled.resolveOrImport({tmdb:TMDB_ID}),{kind:'failure',cause:'network'},'without allowImport the import operation is structurally incapable and fetches nothing');
 assert.equal(calls.length,0);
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
 const recognizing=createReverseTransport({authorized:true,fetchImpl,recognizeZeroResult:async({tmdb,finalUrl})=>tmdb===TMDB_ID&&finalUrl==='https://letterboxd.com/search/tmdb%3A'+TMDB_ID+'/'});
 assert.deepEqual(await recognizing.readState({tmdb:TMDB_ID}),{kind:'not_imported'},'only an affirmative recognizer over the exact search URL permits not_imported');
 const unrecognizing=createReverseTransport({authorized:true,fetchImpl});
 assert.equal((await unrecognizing.readState({tmdb:TMDB_ID})).kind,'response','without a recognizer a zero-candidate page is a response, never permission to import');
 const refusing=createReverseTransport({authorized:true,fetchImpl,recognizeZeroResult:async()=>false});
 assert.equal((await refusing.readState({tmdb:TMDB_ID})).kind,'response');
 const throwing=createReverseTransport({authorized:true,fetchImpl,recognizeZeroResult:async()=>{throw new Error('no');}});
 assert.equal((await throwing.readState({tmdb:TMDB_ID})).kind,'response','a throwing recognizer recognises nothing');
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
 const transport=createReverseTransport({authorized:true,allowImport:true,fetchImpl,recognizeZeroResult:async()=>true});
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
 const transport=createReverseTransport({authorized:true,allowImport:true,fetchImpl,recognizeZeroResult:async()=>true});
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
 const transport=createReverseTransport({authorized:true,allowImport:true,fetchImpl,recognizeZeroResult:async()=>true});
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
 const transport=createReverseTransport({authorized:true,allowImport:true,fetchImpl});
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

// ===== 7. operation allowlists: a read never reaches /tmdb/, an import chain never re-enters it (review P1.1) =====
{
 // search redirecting to the import URL: the hop is refused before it is fetched
 const {calls,fetchImpl}=router([['/search/',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com/tmdb/'+TMDB_ID}})]]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 assert.deepEqual(await transport.readState({tmdb:TMDB_ID}),{kind:'failure',cause:'network'});
 assert.deepEqual(calls.map(c=>c.url),['https://letterboxd.com/search/tmdb%3A'+TMDB_ID+'/'],'the import URL is never requested by a read');
}
{
 // known-lid redirect to a DIFFERENT import URL: refused before fetch
 const {calls,fetchImpl}=router([['boxd.it/1Vuo',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com/tmdb/99999'}})]]);
 const transport=createReverseTransport({authorized:true,fetchImpl,knownLanding:async()=>({lid:'1Vuo'})});
 assert.deepEqual(await transport.readState({tmdb:TMDB_ID}),{kind:'failure',cause:'network'});
 assert.equal(calls.length,1);
 assert.equal(importCalls(calls).length,0);
}
for(const target of ['https://letterboxd.com/tmdb/'+TMDB_ID,'https://letterboxd.com/tmdb/99999']){
 // import redirecting to an import URL (itself or another id): exactly one physical import request, then failure
 const {calls,fetchImpl}=router([['/tmdb/'+TMDB_ID,()=>fakeResponse(302,'',{headers:{location:target}})]]);
 const transport=createReverseTransport({authorized:true,allowImport:true,fetchImpl});
 assert.deepEqual(await transport.resolveOrImport({tmdb:TMDB_ID}),{kind:'failure',cause:'network'},target);
 assert.equal(calls.length,1,target);
 assert.equal(importCalls(calls).length,1,'the pinned import URL is sent once and never as a hop');
}
// a search redirect to a DIFFERENT search query is refused as a hop and never interpreted as this query's result
{
 const {calls,fetchImpl}=router([['/search/',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com/search/tmdb%3A99999/'}})]]);
 const transport=createReverseTransport({authorized:true,fetchImpl,recognizeZeroResult:async()=>true});
 assert.deepEqual(await transport.readState({tmdb:TMDB_ID}),{kind:'failure',cause:'network'});
 assert.equal(calls.length,1);
}

// ===== 8. gates at the send boundary and the shared operation budget (review P1.2) =====
function fakeCoordinator(){
 const records=[],seen=new Map();
 const coordinator={
  records,skip:false,
  peek:async()=>coordinator.skip?{mode:'enforce',skip:true,until:1893456000000,reason:'rate_limited'}:{mode:'enforce',skip:false,until:null},
  after:async(scope,{status,headers})=>{
   if(headers&&seen.has(headers))return seen.get(headers);
   const signal=(status===403||status===429)?{reason:'signal'}:null;
   if(signal){if(headers)seen.set(headers,signal);records.push({scope,status});}
   return signal;
  },
  fetch:async(fetchImpl,url,init)=>{
   const gate=await coordinator.peek('letterboxd');
   if(gate.skip)throw Object.assign(new Error('upstream_cooldown'),{code:'upstream_cooldown',until:gate.until});
   const response=await fetchImpl(url,init);
   await coordinator.after('letterboxd',{status:response.status,headers:response.headers,html:''});
   return response;
  },
 };
 return coordinator;
}
{
 // Watchlist becomes due after the first (redirect) response: the hop is never sent
 let probes=0;
 const {calls,fetchImpl}=router([
  ['boxd.it/1Vuo',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com'+LANDING}})],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl,knownLanding:async()=>({lid:'1Vuo'}),yieldToWatchlist:async()=>++probes>1});
 const gated=await transport.readState({tmdb:TMDB_ID});
 assert.deepEqual([gated.kind,gated.cause,gated.stop,gated.reason,gated.retry],['failure','network',true,'yield_to_watchlist','not_now'],'a mid-chain priority yield is a typed stop');
 assert.deepEqual(calls.map(c=>c.url),['https://boxd.it/1Vuo'],'no send after Watchlist becomes due mid-chain');
}
{
 // cooldown becomes active after the search response: the candidate follow is never sent (coordinator.fetch peek at the send)
 const coordinator=fakeCoordinator();
 const inner=router([
  ['/search/',()=>{coordinator.skip=true;return fakeResponse(200,searchHtml([LANDING]));}],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl:inner.fetchImpl,coordinator});
 const answer=await transport.readState({tmdb:TMDB_ID});
 assert.deepEqual([answer.kind,answer.stop,answer.reason],['failure',true,'upstream_cooldown'],'a cooldown skip at the candidate send is a typed stop');
 assert.deepEqual(inner.calls.map(c=>c.url),['https://letterboxd.com/search/tmdb%3A'+TMDB_ID+'/'],'the candidate landing is never requested after the skip');
}
{
 // an intermediate 403 is returned at once, recorded exactly once across transport + adapter, and never followed
 const coordinator=fakeCoordinator();
 const inner=router([
  ['boxd.it/1Vuo',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com'+LANDING}})],
  ['letterboxd.com'+LANDING,()=>fakeResponse(403,'<html><body>forbidden</body></html>')],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl:inner.fetchImpl,coordinator,knownLanding:async()=>({lid:'1Vuo'})});
 const out=await acquireFor(transport,coordinator)({requestId:'r',attempt:1});
 assert.deepEqual([out.ok,out.reason,out.stop],[false,'forbidden',true]);
 assert.deepEqual(coordinator.records.map(r=>[r.scope,r.status]),[['letterboxd',403]],'exactly one signal record across the transport and adapter layers');
 assert.equal(inner.calls.length,2,'nothing is sent after the intermediate 403');
}
{
 // the physical request budget caps a redirect loop inside one operation
 const {calls,fetchImpl}=router([
  ['boxd.it/1Vuo',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com/film/a/'}})],
  ['/film/a/',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com/film/b/'}})],
  ['/film/b/',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com/film/c/'}})],
  ['/film/c/',()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl,knownLanding:async()=>({lid:'1Vuo'}),maxRequests:2});
 const budgeted=await transport.readState({tmdb:TMDB_ID});
 assert.deepEqual([budgeted.kind,budgeted.stop,budgeted.reason],['failure',true,'operation_budget_exhausted']);
 assert.equal(calls.length,2,'the operation budget stops the chain at two physical requests');
}
{
 // the operation deadline is checked at the gate before the first send
 const {calls,fetchImpl}=router([]);
 const transport=createReverseTransport({authorized:true,fetchImpl,operationMs:1,yieldToWatchlist:async()=>{await new Promise(r=>setTimeout(r,10));return false;}});
 const expired=await transport.readState({tmdb:TMDB_ID});
 assert.deepEqual([expired.kind,expired.cause,expired.stop,expired.reason],['failure','timeout',true,'operation_deadline_exceeded']);
 assert.equal(calls.length,0,'an expired operation sends nothing');
}

// ===== 9. zero-result recognition: no recognizer, no permission; truncation blocks; recognizer sees only the exact page (review P1.3) =====
for(const [name,html] of [
 ['empty body page','<html><body></body></html>'],
 ['login-shaped page','<html><body><form>sign in</form></body></html>'],
 ['unrelated text page','<html><body>no results for anything</body></html>'],
]){
 const {calls,fetchImpl}=router([['/search/',()=>fakeResponse(200,html)]]);
 const transport=createReverseTransport({authorized:true,allowImport:true,fetchImpl});
 const answer=await transport.readState({tmdb:TMDB_ID});
 assert.equal(answer.kind,'response',name+': without a validated recognizer a zero-candidate page never authorises an import');
 assert.equal(importCalls(calls).length,0,name);
}
{
 // a truncated zero-candidate page never reaches the recognizer, even a permissive one
 const {fetchImpl}=router([['/search/',()=>fakeResponse(200,searchHtml([])+'<!--'+'x'.repeat(500)+'-->')]]);
 let recognized=0;
 const transport=createReverseTransport({authorized:true,fetchImpl,maxBytes:64,recognizeZeroResult:async()=>{recognized++;return true;}});
 const truncatedAnswer=await transport.readState({tmdb:TMDB_ID});
 assert.deepEqual([truncatedAnswer.kind,truncatedAnswer.reason,truncatedAnswer.stop],['failure','body_truncated',undefined],'truncation is tracked and blocks not_imported (typed nonterminal failure)');
 assert.equal(recognized,0);
}
{
 // the recognizer is consulted only for the exact requested search URL, with the exact page handed to it
 const seen=[];
 const {fetchImpl}=router([['/search/',()=>fakeResponse(200,searchHtml([]))]]);
 const transport=createReverseTransport({authorized:true,fetchImpl,recognizeZeroResult:async(input)=>{seen.push(input);return true;}});
 assert.deepEqual(await transport.readState({tmdb:TMDB_ID}),{kind:'not_imported'});
 assert.deepEqual(seen.map(s=>[s.tmdb,s.finalUrl]),[[TMDB_ID,'https://letterboxd.com/search/tmdb%3A'+TMDB_ID+'/']]);
 assert.match(seen[0].html,/^<html>/);
}

// ===== 10. the read-only canary composition is read/classify only: no acquire, no route, no import path (review P1.1/P1.3) =====
{
 const {calls,fetchImpl}=router([
  ['/search/',()=>fakeResponse(200,searchHtml([LANDING]))],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl,knownLanding:async()=>null});
 const answer=await transport.readState({tmdb:TMDB_ID});
 const verdict=await classifyReverseAnswer(answer,{tmdb:TMDB_ID,tools,now:'2026-12-08T00:00:00.000Z'});
 assert.equal(verdict.state,'verified','positive canary verifies by reading alone');
 assert.deepEqual(await transport.resolveOrImport({tmdb:TMDB_ID}),{kind:'failure',cause:'network'},'the same composition cannot import');
 assert.equal(importCalls(calls).length,0,'zero import-surface requests in the read-only composition');
}
{
 const {calls,fetchImpl}=router([['/search/',()=>fakeResponse(200,searchHtml([]))]]);
 const transport=createReverseTransport({authorized:true,fetchImpl});
 const verdict=await classifyReverseAnswer(await transport.readState({tmdb:TMDB_ID}),{tmdb:TMDB_ID,tools,now:'2026-12-08T00:00:00.000Z'});
 assert.deepEqual([verdict.state,verdict.reason],['unresolved','not_a_landing'],'a zero page without a validated recognizer is unresolved in the canary composition, never an import permission');
 assert.equal(importCalls(calls).length,0);
}
// ===== 11. the REAL coordinator: strict mode/read before every send, guard/after recording, typed stops (review round 2 P1.2) =====
function fakeEnv({mode='enforce',cooldownUntil=null,failReads=false,failWrites=false}={}){
 const state={mode,cooldownUntil,failReads,failWrites},writes=[];
 const DB={prepare(sql){
  const first=async()=>{
   if(state.failReads)throw new Error('d1 read down');
   if(sql.includes('FROM upstream_coordination'))return state.mode?{mode:state.mode}:null;
   if(sql.includes('FROM upstream_cooldown'))return state.cooldownUntil?{until_at:state.cooldownUntil,reason:'rate_limited',retry_after_s:300}:null;
   return null;
  };
  const run=async()=>{if(state.failWrites)throw new Error('d1 write down');writes.push(sql);return {};};
  return {bind:()=>({first,run}),first,run};
 }};
 return {env:{DB},state,writes};
}
for(const mode of ['off','observe']){
 const {env}=fakeEnv({mode});
 const coordinator=createCoordinator(env,{caller:'reverse-test'});
 const {calls,fetchImpl}=router([['/search/',()=>fakeResponse(200,searchHtml([LANDING]))]]);
 const transport=createReverseTransport({authorized:true,fetchImpl,coordinator,env});
 const answer=await transport.readState({tmdb:TMDB_ID});
 assert.deepEqual([answer.kind,answer.stop,answer.reason],['failure',true,'cooldown_not_enforced'],mode+': a non-enforcing mode sends nothing, even in the read-only composition');
 assert.equal(calls.length,0,mode);
 const verdict=await classifyReverseAnswer(answer,{tmdb:TMDB_ID,tools,now:'2026-12-08T00:00:00.000Z'});
 assert.deepEqual([verdict.state,verdict.reason,verdict.stop],['unresolved','cooldown_not_enforced',true],mode+': the typed stop survives classification');
}
{
 const {env}=fakeEnv({failReads:true});
 const coordinator=createCoordinator(env,{caller:'reverse-test'});
 const {calls,fetchImpl}=router([['/search/',()=>fakeResponse(200,searchHtml([LANDING]))]]);
 const transport=createReverseTransport({authorized:true,fetchImpl,coordinator,env});
 const answer=await transport.readState({tmdb:TMDB_ID});
 assert.deepEqual([answer.kind,answer.stop,answer.reason],['failure',true,'cooldown_unreadable'],'a D1 read failure refuses the send (the coordinator peek alone would hide it)');
 assert.equal(calls.length,0);
}
{
 const until=Date.now()+60000;
 const {env}=fakeEnv({cooldownUntil:until});
 const coordinator=createCoordinator(env,{caller:'reverse-test'});
 const {calls,fetchImpl}=router([['/search/',()=>fakeResponse(200,searchHtml([LANDING]))]]);
 const transport=createReverseTransport({authorized:true,fetchImpl,coordinator,env});
 const answer=await transport.readState({tmdb:TMDB_ID});
 assert.deepEqual([answer.stop,answer.reason,answer.until],[true,'upstream_cooldown',until],'an active cooldown row stops with its until before any send');
 assert.equal(calls.length,0);
}
{
 // mode flips enforce -> off after the first response: the hop is never sent
 const world=fakeEnv({});
 const coordinator=createCoordinator(world.env,{caller:'reverse-test'});
 const {calls,fetchImpl}=router([
  ['boxd.it/1Vuo',()=>{world.state.mode='off';return fakeResponse(302,'',{headers:{location:'https://letterboxd.com'+LANDING}});}],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl,coordinator,env:world.env,knownLanding:async()=>({lid:'1Vuo'})});
 const answer=await transport.readState({tmdb:TMDB_ID});
 assert.deepEqual([answer.stop,answer.reason],[true,'cooldown_not_enforced']);
 assert.deepEqual(calls.map(c=>c.url),['https://boxd.it/1Vuo'],'the strict read re-runs before the hop send');
}
{
 // a body-only challenge on a 200 hop is returned (and stops classification) even when the cooldown WRITE fails
 const world=fakeEnv({failWrites:true});
 const coordinator=createCoordinator(world.env,{caller:'reverse-test'});
 const challengeHtml='<html><head><title>Just a moment...</title></head><body>cf-chl</body></html>';
 const {calls,fetchImpl}=router([
  ['boxd.it/1Vuo',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com'+LANDING}})],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,challengeHtml)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl,coordinator,env:world.env,knownLanding:async()=>({lid:'1Vuo'})});
 const answer=await transport.readState({tmdb:TMDB_ID});
 assert.equal(answer.kind,'response','the detected challenge is not lost when recording fails');
 const verdict=await classifyReverseAnswer(answer,{tmdb:TMDB_ID,tools,now:'2026-12-08T00:00:00.000Z'});
 assert.deepEqual([verdict.state,verdict.reason,verdict.stop],['unresolved','challenge',true]);
 assert.deepEqual(calls.map(c=>c.url),['https://boxd.it/1Vuo','https://letterboxd.com'+LANDING],'nothing is sent after the challenge hop');
 assert.ok(coordinator.snapshot().writeFailed>=1,'the failed write is the coordinator stat, not a lost stop');
}
{
 // composed with the adapter on the REAL coordinator: an intermediate 403 is written exactly once in total
 const world=fakeEnv({});
 const coordinator=createCoordinator(world.env,{caller:'reverse-test'});
 const inner=router([
  ['boxd.it/1Vuo',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com'+LANDING}})],
  ['letterboxd.com'+LANDING,()=>fakeResponse(403,'<html><body>forbidden</body></html>')],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl:inner.fetchImpl,coordinator,env:world.env,knownLanding:async()=>({lid:'1Vuo'})});
 const out=await acquireFor(transport,coordinator)({requestId:'r',attempt:1});
 assert.deepEqual([out.ok,out.reason,out.stop],[false,'forbidden',true]);
 assert.equal(world.writes.length,1,'one cooldown INSERT across transport guard/after and the adapter after');
}
{
 // a gate stop at the import send: typed stop out of acquire, NO reconciliation send follows
 let probes=0;
 const {calls,fetchImpl}=router([
  ['/search/',()=>fakeResponse(200,searchHtml([]))],
  ['/tmdb/'+TMDB_ID,()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com'+LANDING}})],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,allowImport:true,fetchImpl,recognizeZeroResult:async()=>true,yieldToWatchlist:async()=>++probes>1});
 const out=await acquireFor(transport,cooldownStub())({requestId:'r',attempt:1});
 assert.deepEqual([out.ok,out.reason,out.stop,out.retry],[false,'yield_to_watchlist',true,'not_now']);
 assert.deepEqual(calls.map(c=>c.url),['https://letterboxd.com/search/tmdb%3A'+TMDB_ID+'/'],'the import gate stop sends no /tmdb/ request and initiates no reconciliation');
}
{
 // budget exhaustion inside the import chain is a typed stop after exactly the sends made
 const {calls,fetchImpl}=router([
  ['/tmdb/'+TMDB_ID,()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com/film/a/'}})],
  ['/film/a/',()=>fakeResponse(302,'',{headers:{location:'https://letterboxd.com/film/b/'}})],
 ]);
 const transport=createReverseTransport({authorized:true,allowImport:true,fetchImpl,maxRequests:1});
 const answer=await transport.resolveOrImport({tmdb:TMDB_ID});
 assert.deepEqual([answer.stop,answer.reason],[true,'operation_budget_exhausted']);
 assert.equal(calls.length,1);
}

// ===== 12. ONE operation deadline over every await; truncation and unreadable bodies are typed, never verified (review round 3, residual P1.2) =====
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const never=()=>new Promise(()=>{});
const NOW='2026-12-08T00:00:00.000Z';
const stalledBody=status=>({status,headers:headersOf({}),body:{getReader:()=>({read:never,cancel:async()=>{}})}});
const stopOf=answer=>[answer.kind,answer.stop,answer.reason];
{
 // a stalled priority probe or known-landing lookup cannot hang the operation; nothing is sent
 for(const [name,over] of [['priority',{yieldToWatchlist:never}],['known landing',{knownLanding:never}]]){
  const {calls,fetchImpl}=router([['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)]]);
  const transport=createReverseTransport({authorized:true,fetchImpl,operationMs:60,knownLanding:async()=>({path:LANDING}),...over});
  assert.deepEqual(stopOf(await transport.readState({tmdb:TMDB_ID})),['failure',true,'operation_deadline_exceeded'],name);
  assert.equal(calls.length,0,name);
 }
}
{
 // a gate that completes AFTER the deadline can never send (priority and the coordinator guard)
 const late=router([['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)]]);
 const lateProbe=createReverseTransport({authorized:true,fetchImpl:late.fetchImpl,operationMs:50,knownLanding:async()=>({path:LANDING}),yieldToWatchlist:async()=>{await sleep(150);return false;}});
 assert.equal((await lateProbe.readState({tmdb:TMDB_ID})).reason,'operation_deadline_exceeded');
 await sleep(250);
 assert.equal(late.calls.length,0,'a late priority answer sends nothing');
 const guarded=router([['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)]]);
 const coordinator={peek:async()=>({mode:'enforce',skip:false}),after:async()=>null,fetch:async()=>{throw new Error('unused');},guard:send=>async(url,init)=>{await sleep(150);return send(url,init);}};
 const lateGuard=createReverseTransport({authorized:true,fetchImpl:guarded.fetchImpl,coordinator,operationMs:50,knownLanding:async()=>({path:LANDING})});
 assert.equal((await lateGuard.readState({tmdb:TMDB_ID})).reason,'operation_deadline_exceeded');
 await sleep(250);
 assert.equal(guarded.calls.length,0,'a stalled guard that resumes after the deadline never reaches the network');
}
{
 // a stalled body read: a typed stop, or the header/status signal when there is one (a 429 stays a 429 even though its body never arrived)
 const stall=router([['letterboxd.com'+LANDING,()=>stalledBody(200)]]);
 const stalled=createReverseTransport({authorized:true,fetchImpl:stall.fetchImpl,operationMs:60,knownLanding:async()=>({path:LANDING})});
 assert.deepEqual(stopOf(await stalled.readState({tmdb:TMDB_ID})),['failure',true,'operation_deadline_exceeded']);
 const limited=router([['letterboxd.com'+LANDING,()=>stalledBody(429)]]);
 const signal=createReverseTransport({authorized:true,fetchImpl:limited.fetchImpl,operationMs:60,knownLanding:async()=>({path:LANDING})});
 const answer=await signal.readState({tmdb:TMDB_ID});
 assert.equal(answer.kind,'response','the status signal survives an unreadable body');
 const verdict=await classifyReverseAnswer(answer,{tmdb:TMDB_ID,tools,now:NOW});
 assert.deepEqual([verdict.state,verdict.reason,verdict.stop],['unresolved','rate_limited',true]);
}
{
 // a stalled `after` (recording) and a response that completes past the deadline: typed stop for a plain page, the signal for a signal, never a verified landing
 const coordinator=answerAfter=>({peek:async()=>({mode:'enforce',skip:false}),after:never,fetch:async()=>{throw new Error('unused');},guard:send=>send,_status:answerAfter});
 const page=router([['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)]]);
 const plainPage=createReverseTransport({authorized:true,fetchImpl:page.fetchImpl,coordinator:coordinator(200),operationMs:60,knownLanding:async()=>({path:LANDING})});
 assert.deepEqual(stopOf(await plainPage.readState({tmdb:TMDB_ID})),['failure',true,'operation_deadline_exceeded'],'after stalled past the deadline: no late verified answer');
 {
  // the deadline TIMER decides, not the wall clock alone: with a wall clock that lags the timer (a timer may fire marginally early) a stalled record that lost the race is still a typed stop, never a late plain answer
  const realNow=Date.now,start=realNow();
  Date.now=()=>Math.floor(start+(realNow()-start)/8);
  try{
   const lagging=router([['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)]]);
   const lagged=createReverseTransport({authorized:true,fetchImpl:lagging.fetchImpl,coordinator:coordinator(200),operationMs:60,knownLanding:async()=>({path:LANDING})});
   assert.deepEqual(stopOf(await lagged.readState({tmdb:TMDB_ID})),['failure',true,'operation_deadline_exceeded'],'a stalled record that lost the race to the timer is a typed stop even when the wall clock has not caught up');
  }finally{Date.now=realNow;}
 }
 const blocked=router([['letterboxd.com'+LANDING,()=>fakeResponse(429,'')]]);
 const signal=createReverseTransport({authorized:true,fetchImpl:blocked.fetchImpl,coordinator:coordinator(429),operationMs:60,knownLanding:async()=>({path:LANDING})});
 assert.equal((await signal.readState({tmdb:TMDB_ID})).status,429,'a 429 is returned even when recording stalls');
 const slow=router([['letterboxd.com'+LANDING,async()=>{await sleep(80);return fakeResponse(200,REAL);}]]);
 const lateBody=createReverseTransport({authorized:true,fetchImpl:slow.fetchImpl,operationMs:40,knownLanding:async()=>({path:LANDING})});
 assert.equal((await lateBody.readState({tmdb:TMDB_ID})).reason,'operation_deadline_exceeded','a response arriving after the deadline is a typed stop');
}
{
 // the import chain through the REAL adapter: a stalled import is a typed deadline stop, NO reconciliation read follows, the one /tmdb/ request is the only import
 const {calls,fetchImpl}=router([
  ['/search/',()=>fakeResponse(200,searchHtml([]))],
  ['/tmdb/'+TMDB_ID,never],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,allowImport:true,fetchImpl,recognizeZeroResult:async()=>true,operationMs:80});
 const out=await acquireFor(transport,cooldownStub())({requestId:'r',attempt:1});
 assert.deepEqual([out.ok,out.reason,out.stop],[false,'operation_deadline_exceeded',true]);
 assert.equal(importCalls(calls).length,1,'the import was sent exactly once');
 assert.equal(calls.filter(c=>c.url.includes('/search/')).length,1,'no reconciliation read after the deadline stop');
 assert.equal(calls.some(c=>c.url.includes('letterboxd.com'+LANDING)),false);
 assert.equal(out.importSent,true,'the sent-import handoff is preserved for the caller');
 assert.deepEqual([out.priorImport.sent,out.priorImport.streak],[true,1]);
}
{
 // a capped prefix that looks complete (`</html>` at the cap) is a typed failure for a landing read, the import answer and a stream body; it never verifies
 const complete='<html></html>';
 const prefix=complete+'z'.repeat(400);
 const streamOf=(text,chunk=7)=>{
  const bytes=new TextEncoder().encode(text);
  let at=0;
  return {status:200,headers:headersOf({}),body:{getReader:()=>({read:async()=>{if(at>=bytes.length)return {done:true};const value=bytes.subarray(at,at+chunk);at+=chunk;return {done:false,value};},cancel:async()=>{}})}};
 };
 for(const [name,make] of [['text body',()=>fakeResponse(200,prefix)],['stream body',()=>streamOf(prefix)]]){
  const landing=createReverseTransport({authorized:true,fetchImpl:router([['letterboxd.com'+LANDING,make]]).fetchImpl,maxBytes:complete.length,knownLanding:async()=>({path:LANDING})});
  const read=await landing.readState({tmdb:TMDB_ID});
  assert.deepEqual([read.kind,read.reason,read.stop],['failure','body_truncated',undefined],name+': landing read');
  const imported=createReverseTransport({authorized:true,allowImport:true,fetchImpl:router([['/tmdb/'+TMDB_ID,make]]).fetchImpl,maxBytes:complete.length});
  const answer=await imported.resolveOrImport({tmdb:TMDB_ID});
  assert.deepEqual([answer.kind,answer.reason],['failure','body_truncated'],name+': import answer');
  const verdict=await classifyReverseAnswer(answer,{tmdb:TMDB_ID,tools,now:NOW});
  assert.notEqual(verdict.state,'verified',name);
 }
}
{
 // a redirect whose body could not be read is not followed as if it were a complete unchallenged response; a signal status keeps classifying
 const unreadable={status:302,headers:headersOf({location:'https://letterboxd.com'+LANDING}),text:async()=>{throw new Error('body failed');}};
 const {calls,fetchImpl}=router([
  ['boxd.it/1Vuo',()=>unreadable],
  ['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)],
 ]);
 const transport=createReverseTransport({authorized:true,fetchImpl,knownLanding:async()=>({lid:'1Vuo'})});
 const answer=await transport.readState({tmdb:TMDB_ID});
 assert.deepEqual([answer.kind,answer.reason,answer.stop],['failure','body_unreadable',undefined]);
 assert.deepEqual(calls.map(c=>c.url),['https://boxd.it/1Vuo'],'the landing behind an unreadable redirect is never requested');
 const streamFailing={status:302,headers:headersOf({location:'https://letterboxd.com'+LANDING}),body:{getReader:()=>({read:async()=>{throw new Error('stream failed');},cancel:async()=>{}})}};
 const second=createReverseTransport({authorized:true,fetchImpl:router([['boxd.it/1Vuo',()=>streamFailing]]).fetchImpl,knownLanding:async()=>({lid:'1Vuo'})});
 assert.equal((await second.readState({tmdb:TMDB_ID})).reason,'body_unreadable');
 const forbidden={status:403,headers:headersOf({}),text:async()=>{throw new Error('body failed');}};
 const third=createReverseTransport({authorized:true,fetchImpl:router([['letterboxd.com'+LANDING,()=>forbidden]]).fetchImpl,knownLanding:async()=>({path:LANDING})});
 const signal=await third.readState({tmdb:TMDB_ID});
 assert.equal(signal.status,403,'the 403 survives an unreadable body');
 assert.equal((await classifyReverseAnswer(signal,{tmdb:TMDB_ID,tools,now:NOW})).reason,'forbidden');
}

// ===== 13. review round 4: a known signal is recorded before any body wait; the deadline is the actual time left, not a timer flag =====
{
 // a known status/header signal with a stalled body: the shared coordinator `after` IS invoked (once, with the signal) and the signal is returned; a failing or stalled write never changes it
 for(const [name,after] of [['recorded',async()=>null],['write fails',async()=>{throw new Error('write failed');}],['write stalls',never]]){
  const recorded=[];
  const coordinator={peek:async()=>({mode:'enforce',skip:false}),fetch:async()=>{throw new Error('unused');},guard:send=>send,after:async(scope,answer)=>{recorded.push([scope,answer.status]);return after();}};
  const {calls,fetchImpl}=router([['letterboxd.com'+LANDING,()=>stalledBody(429)]]);
  const transport=createReverseTransport({authorized:true,fetchImpl,coordinator,operationMs:60,knownLanding:async()=>({path:LANDING})});
  const answer=await transport.readState({tmdb:TMDB_ID});
  assert.deepEqual([answer.kind,answer.status],['response',429],name);
  assert.deepEqual(recorded,[['letterboxd',429]],name+': the coordinator was actually invoked exactly once');
  assert.equal(calls.length,1,name+': the signal is never followed');
  assert.deepEqual(await classifyReverseAnswer(answer,{tmdb:TMDB_ID,tools,now:NOW}).then(v=>[v.reason,v.stop]),['rate_limited',true],name);
 }
 // a body-only challenge on a 200 is still recorded (the adapter-level and transport-level recordings together stay single per response)
 const recorded=[];
 const coordinator={peek:async()=>({mode:'enforce',skip:false}),fetch:async()=>{throw new Error('unused');},guard:send=>send,after:async(scope,answer)=>{recorded.push(answer.status);return null;}};
 const challenge=router([['letterboxd.com'+LANDING,()=>fakeResponse(200,'<html><head><title>Just a moment...</title></head><body>cf-chl</body></html>')]]);
 const transport=createReverseTransport({authorized:true,fetchImpl:challenge.fetchImpl,coordinator,knownLanding:async()=>({path:LANDING})});
 assert.equal((await transport.readState({tmdb:TMDB_ID})).kind,'response');
 assert.deepEqual(recorded,[200],'the body-only challenge is recorded once');
}
{
 // the deadline does not depend on timer scheduling: a result that wins the race while the event loop was blocked past the deadline (the timer callback has not run) is still refused
 const block=ms=>{const end=Date.now()+ms;while(Date.now()<end){/* a synchronous stall: no timer callback can run */}};
 const landing=router([['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)]]);
 const lateProbe=createReverseTransport({authorized:true,fetchImpl:landing.fetchImpl,operationMs:25,knownLanding:async()=>({path:LANDING}),yieldToWatchlist:async()=>{block(60);return false;}});
 assert.deepEqual(stopOf(await lateProbe.readState({tmdb:TMDB_ID})),['failure',true,'operation_deadline_exceeded']);
 assert.equal(landing.calls.length,0,'a priority answer that wins the race late sends nothing');
 const guarded=router([['letterboxd.com'+LANDING,()=>fakeResponse(200,REAL)]]);
 const coordinator={peek:async()=>({mode:'enforce',skip:false}),after:async()=>null,fetch:async()=>{throw new Error('unused');},guard:send=>async(url,init)=>{block(60);return send(url,init);}};
 const lateGuard=createReverseTransport({authorized:true,fetchImpl:guarded.fetchImpl,coordinator,operationMs:25,knownLanding:async()=>({path:LANDING})});
 assert.equal((await lateGuard.readState({tmdb:TMDB_ID})).reason,'operation_deadline_exceeded');
 assert.equal(guarded.calls.length,0,'the send boundary re-reads the actual time and refuses');
 const search=router([['/search/',()=>fakeResponse(200,searchHtml([]))]]);
 let recognized=0;
 const lateRecognizer=createReverseTransport({authorized:true,fetchImpl:search.fetchImpl,operationMs:60,recognizeZeroResult:async()=>{block(90);recognized++;return true;}});
 const answer=await lateRecognizer.readState({tmdb:TMDB_ID});
 assert.equal(recognized,1);
 assert.deepEqual(stopOf(answer),['failure',true,'operation_deadline_exceeded'],'a recognizer result past the deadline is never not_imported');
}

console.log('letterboxd-reverse-transport: ok');
