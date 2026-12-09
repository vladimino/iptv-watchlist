// AIR-825 / ADR 0241 slice S4b, INACTIVE Phase 1 composition (src/letterboxd-reverse-verification.js), offline: fake fetch, a fake coordinator with the real contract, the REAL transport, the REAL adapter classifier and the REAL
// page parser on the stored real markup. No request leaves this process. Covered: delivery authorizes nothing (the grant is null), the pure authorization decision (scope, expiry, live pins, digest binding), the Phase 0 pin
// reads (SELECT only, unreadable refuses), the read/classify-only composition (no /tmdb/ request, no import, no recognizer), spacing, stop conditions that halt the rest, an incomplete composition refusing before any request,
// and that a shared-cooldown signal is recorded exactly once (transport only; nothing here records again).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {loadPageTools} from '../scripts/letterboxd-identity-resolve.mjs';
import * as V from '../src/letterboxd-reverse-verification.js';

const tools=loadPageTools();
const REAL=fs.readFileSync('tests/fixtures/air-678-letterboxd-real-markup/movie-with-tmdb-id.html','utf8'); // toy-soldiers, TMDB 10750
const pageFor=tmdb=>REAL.replaceAll('10750',tmdb);
const headersOf=map=>({get:key=>map[String(key).toLowerCase()]??null});
const response=(status,html='',headers={})=>({status,headers:headersOf(headers),body:null,text:async()=>html});
const searchHtml=paths=>`<html><body>${paths.map(p=>`<div data-component-class="LazyPoster" data-item-name="x" data-item-link="${p}"></div>`).join('')}</body></html>`;
const NOW=Date.parse('2026-12-09T10:00:00.000Z');

// ===== 1. delivery authorizes nothing =====
assert.equal(V.REVERSE_VERIFICATION_GRANT,null,'no grant exists at delivery');
assert.deepEqual(V.REVERSE_PHASE1_IDS,['27205','603','128876']);
assert.equal(V.REVERSE_SPACING_MS,60000);
assert.deepEqual(Object.keys(V).sort(),['REVERSE_PHASE1_CONTROL','REVERSE_PHASE1_IDS','REVERSE_SPACING_MS','REVERSE_VERIFICATION_ACTION','REVERSE_VERIFICATION_GRANT','evaluateAuthorization','readPhase0Pins','runPhase1'].sort());
const source=fs.readFileSync('src/letterboxd-reverse-verification.js','utf8').replace(/\/\/.*$/gm,'');
assert.equal(/\bfetch\s*\(|setTimeout|setInterval|INSERT|UPDATE|DELETE|REPLACE/.test(source),false,'the composition makes no request, starts no timer and writes nothing itself');

// ===== 2. the Phase 0 pin reads: SELECT only, unreadable refuses =====
const fakeDb=(over={})=>{
 const statements=[];
 return {statements,prepare:sql=>({bind:(...binds)=>({first:async()=>{
  statements.push(sql);
  if(over.fail&&over.fail.test(sql))throw new Error('read failed');
  if(/schema_contract/.test(sql))return over.schema===undefined?{version:67}:over.schema;
  if(/upstream_coordination/.test(sql))return over.mode===undefined?{mode:'enforce'}:over.mode;
  if(/upstream_cooldown/.test(sql))return over.cooldown===undefined?null:over.cooldown;
  if(/watchlist_admission_pending/.test(sql))return over.due??null;
  return null;
 }})})};
};
{
 const db=fakeDb();
 const read=await V.readPhase0Pins({DB:db},{now:()=>NOW,readAdmission:async()=>({state:'d1',generation:2})});
 assert.equal(read.ok,true);
 assert.deepEqual(read.pins,{schemaVersion:67,upstreamMode:'enforce',cooldownUntil:null,watchlistDue:false,admission:{state:'d1',generation:2}});
 assert.match(read.digest,/^P0\.[0-9a-f]{32}$/);
 assert.ok(db.statements.length===4&&db.statements.every(sql=>/^SELECT /.test(sql)),'indexed SELECTs only');
 const again=await V.readPhase0Pins({DB:fakeDb()},{now:()=>NOW,readAdmission:async()=>({state:'d1',generation:2})});
 assert.equal(again.digest,read.digest,'the digest is a pure function of the pins');
 const moved=await V.readPhase0Pins({DB:fakeDb({mode:{mode:'observe'}})},{now:()=>NOW,readAdmission:async()=>({state:'d1',generation:2})});
 assert.notEqual(moved.digest,read.digest,'a moved pin changes the digest');
 for(const fail of [/schema_contract/,/upstream_coordination/,/upstream_cooldown/,/watchlist_admission_pending/]){
  const broken=await V.readPhase0Pins({DB:fakeDb({fail})},{now:()=>NOW});
  assert.deepEqual([broken.ok,broken.pins,broken.digest],[false,null,null],String(fail)+': an unreadable pin refuses');
 }
 assert.equal((await V.readPhase0Pins({},{now:()=>NOW})).ok,false,'no database');
 assert.equal((await V.readPhase0Pins({DB:fakeDb()},{now:()=>NOW,readAdmission:async()=>{throw new Error('x');}})).ok,false,'an unreadable admission marker refuses');
}

// ===== 3. the authorization decision, pure, ordered =====
const pinsRead=await V.readPhase0Pins({DB:fakeDb()},{now:()=>NOW});
const grant={phase:'phase1',ids:[...V.REVERSE_PHASE1_IDS],pinDigest:pinsRead.digest,expiresAt:'2026-12-09T12:00:00.000Z'};
const request={phase:'phase1',ids:[...V.REVERSE_PHASE1_IDS],pinDigest:pinsRead.digest};
const decide=(over={})=>V.evaluateAuthorization({grant,request,pinsRead,now:NOW,...over});
assert.deepEqual(decide(),{ok:true});
assert.equal(V.evaluateAuthorization({request,pinsRead,now:NOW}).reason,'no_grant','the delivered default is a refusal, with nothing else read');
assert.equal(decide({grant:null}).reason,'no_grant');
for(const [name,bad,reason] of [
 ['phase 2 grant',{...grant,phase:'phase2'},'grant_invalid'],
 ['wider id set',{...grant,ids:[...grant.ids,'1']},'grant_invalid'],
 ['reordered ids',{...grant,ids:['603','27205','128876']},'grant_invalid'],
 ['no digest',{...grant,pinDigest:undefined},'grant_invalid'],
 ['bad expiry',{...grant,expiresAt:'soon'},'grant_invalid'],
 ['expired',{...grant,expiresAt:'2026-12-09T09:00:00.000Z'},'grant_expired'],
 ['grant for other pins',{...grant,pinDigest:'P0.'+'0'.repeat(32)},'pin_mismatch'],
]) assert.equal(decide({grant:bad}).reason,reason,name);
assert.equal(decide({request:{...request,phase:'phase2'}}).reason,'phase_not_authorized','phase 2 is never authorized');
assert.equal(decide({request:{...request,ids:['27205']}}).reason,'ids_not_authorized');
assert.equal(decide({request:{...request,ids:[...request.ids,'1']}}).reason,'ids_not_authorized');
assert.equal(decide({request:{...request,pinDigest:'P0.'+'1'.repeat(32)}}).reason,'pin_mismatch','a request naming other pins');
assert.equal(decide({pinsRead:null}).reason,'pins_unreadable');
assert.equal(decide({pinsRead:{ok:false,unreadable:['cooldown']}}).reason,'pins_unreadable');
const withPins=async over=>V.readPhase0Pins({DB:fakeDb(over)},{now:()=>NOW});
assert.equal(decide({pinsRead:await withPins({mode:{mode:'observe'}})}).reason,'cooldown_not_enforced');
assert.equal(decide({pinsRead:await withPins({mode:null})}).reason,'cooldown_not_enforced');
assert.deepEqual([decide({pinsRead:await withPins({cooldown:{until_at:NOW+5000}})}).reason,decide({pinsRead:await withPins({cooldown:{until_at:NOW+5000}})}).until],['upstream_cooldown',NOW+5000]);
assert.equal(decide({pinsRead:await withPins({due:{due:1}})}).reason,'yield_to_watchlist');

// ===== 4. the read/classify-only composition =====
function coordinatorStub({mode='enforce',cooling=false}={}){
 const calls={after:[],peek:0};
 return {calls,peek:async()=>{calls.peek++;return {mode,skip:cooling};},after:async(scope,answer)=>{calls.after.push([scope,answer.status]);return null;},fetch:async()=>{throw new Error('unused');},guard:send=>send};
}
function world(routes){
 const calls=[];
 const fetchImpl=async(url,init={})=>{
  const target=String(url);calls.push({url:target,init});
  for(const [needle,answer] of routes)if(target.includes(needle))return typeof answer==='function'?answer(target):answer;
  throw new Error('no fake route for '+target);
 };
 return {calls,fetchImpl};
}
// the transport's own strict cooldown read (mode row `enforce`, no cooldown row) over a stub with the two coordinator SELECTs; an unreadable one refuses (proved below)
const rawDb={prepare:sql=>{const first=async()=>/upstream_coordination/.test(sql)?{mode:'enforce'}:null;return {first,bind:()=>({first})};}};
const compose=(w,over={})=>({env:{DB:rawDb},ids:[...V.REVERSE_PHASE1_IDS],fetchImpl:w.fetchImpl,coordinator:coordinatorStub(),tools,preflight:async()=>({ok:true}),yieldToWatchlist:async()=>false,sleep:async()=>{},now:()=>NOW,...over});
const searchOf=id=>'/search/tmdb%3A'+id+'/';
{
 // happy path: two positives verify by reading, the controlled-absent TV id is unresolved (no recognizer, no import), spacing between ids, no /tmdb/ request at all
 // the stored real page is one slug (toy-soldiers) whose own data-tmdb-id is rewritten per requested id, so the proof is the real parser's: slug, lid, og:url and own TMDB id agree
 let current=null;
 const w=world([
  [searchOf('27205'),()=>{current='27205';return response(200,searchHtml(['/film/toy-soldiers/']));}],
  [searchOf('603'),()=>{current='603';return response(200,searchHtml(['/film/toy-soldiers/']));}],
  [searchOf('128876'),()=>response(200,searchHtml([])+'')],
  ['/film/toy-soldiers/',()=>response(200,pageFor(current))],
 ]);
 const slept=[];
 const deps=compose(w,{sleep:async ms=>{slept.push(ms);}});
 const out=await V.runPhase1(deps);
 assert.equal(out.ok,true);
 assert.deepEqual(out.outcomes.map(o=>[o.tmdb,o.outcome,o.state]),[['27205','classified','verified'],['603','classified','verified'],['128876','classified','unresolved']],JSON.stringify(out.outcomes));
 assert.equal(out.stopped,null);
 assert.deepEqual(slept,[60000,60000],'composition-enforced spacing between ids, none before the first');
 assert.equal(w.calls.filter(c=>c.url.includes('/tmdb/')).length,0,'no /tmdb/ request is reachable from Phase 1');
 assert.ok(w.calls.every(c=>c.init.redirect==='manual'&&c.url.startsWith('https://letterboxd.com/')));
 assert.deepEqual(deps.coordinator.calls.after.map(([,status])=>status),[200,200,200,200,200],'every response is recorded once by the transport (the shared coordinator writes only for signals)');
}
{
 // a signal halts the rest and is recorded exactly once: the classification adds no second recording
 const w=world([[searchOf('27205'),()=>response(429,'')]]);
 const deps=compose(w);
 const out=await V.runPhase1(deps);
 assert.deepEqual(out.outcomes.map(o=>[o.tmdb,o.outcome,o.reason,o.stop]),[['27205','classified','rate_limited',true],['603','not_attempted','after_stop',undefined],['128876','not_attempted','after_stop',undefined]]);
 assert.deepEqual(out.stopped,{tmdb:'27205',reason:'rate_limited'});
 assert.deepEqual(deps.coordinator.calls.after,[['letterboxd',429]],'one shared-cooldown recording for one signal response');
 assert.equal(w.calls.length,1,'nothing is sent after the signal');
}
{
 // an unverified positive stops the run; a preflight refusal leaves that id out without a request, the next id still runs
 const w=world([[searchOf('603'),()=>response(200,searchHtml(['/film/toy-soldiers/']))],['/film/toy-soldiers/',()=>response(200,pageFor('603'))],[searchOf('128876'),()=>response(200,searchHtml([]))]]);
 const out=await V.runPhase1(compose(w,{preflight:async id=>id==='27205'?{ok:false,reason:'already_settled'}:{ok:true}}));
 assert.deepEqual(out.outcomes.map(o=>[o.tmdb,o.outcome,o.reason??o.state]),[['27205','left_set','already_settled'],['603','classified','verified'],['128876','classified','not_a_landing']]);
 const noLanding=world([[searchOf('27205'),()=>response(200,searchHtml(['/film/inception/']))],['/film/inception/',()=>response(404,'')]]);
 const stopped=await V.runPhase1(compose(noLanding));
 assert.equal(stopped.outcomes[0].state,'unresolved');
 assert.deepEqual(stopped.outcomes.slice(1).map(o=>o.outcome),['not_attempted','not_attempted'],'an unverified positive halts the rest');
 const failing=await V.runPhase1(compose(world([]),{preflight:async()=>{throw new Error('boom');}}));
 assert.equal(failing.outcomes[0].reason,'preflight_unavailable');
}
{
 // priority and cooldown gates at the send: no request, typed stop, rest halted
 const yielded=world([]);
 const out=await V.runPhase1(compose(yielded,{yieldToWatchlist:async()=>true}));
 assert.equal(yielded.calls.length,0);
 assert.deepEqual([out.outcomes[0].state,out.outcomes[0].reason,out.outcomes[0].stop],['unresolved','yield_to_watchlist',true]);
 const cooling=world([]);
 const coolingDb={prepare:sql=>{const first=async()=>/upstream_coordination/.test(sql)?{mode:'enforce'}:{until_at:Date.now()+600000};return {first,bind:()=>({first})};}};
 const cooled=await V.runPhase1(compose(cooling,{env:{DB:coolingDb}}));
 assert.equal(cooling.calls.length,0);
 assert.equal(cooled.outcomes[0].reason,'upstream_cooldown');
}
{
 // the transport's strict cooldown read fails closed: an unreadable database stops the first send with a typed stop and nothing is sent
 const w=world([]);
 const out=await V.runPhase1(compose(w,{env:{DB:{prepare:()=>({first:async()=>{throw new Error('d1');},bind:()=>({first:async()=>{throw new Error('d1');}})})}}}));
 assert.deepEqual([out.outcomes[0].reason,out.outcomes[0].stop,w.calls.length],['cooldown_unreadable',true,0]);
}
{
 // an incomplete composition, a wrong id set: refused before any request
 const w=world([]);
 for(const name of ['env','fetchImpl','coordinator','tools','preflight','yieldToWatchlist','sleep']){
  const deps=compose(w);delete deps[name];
  const out=await V.runPhase1(deps);
  assert.deepEqual([out.ok,out.reason],[false,'composition_incomplete'],name);
 }
 assert.equal((await V.runPhase1(compose(w,{coordinator:{peek:async()=>({})}}))).reason,'composition_incomplete','a partial coordinator');
 assert.equal((await V.runPhase1(compose(w,{ids:['27205']}))).reason,'ids_not_authorized');
 assert.equal(w.calls.length,0);
}

console.log('letterboxd-reverse-verification: ok');
