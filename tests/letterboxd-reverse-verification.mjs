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
assert.deepEqual(V.REVERSE_VERIFICATION_GRANT,{phase:'phase1',ids:['27205','603','128876'],pinDigest:'P0.515d4c82e7d6d35e9f95961b56b5647b',expiresAt:'2026-12-12T21:00:00.000Z'},'the temporary owner-approved envelope, exactly (owner GO 2026-12-12); a cleanup delivery returns it to null');
assert.equal(Object.isFrozen(V.REVERSE_VERIFICATION_GRANT)&&Object.isFrozen(V.REVERSE_VERIFICATION_GRANT.ids),true);
assert.deepEqual(V.REVERSE_PHASE1_IDS,['27205','603','128876']);
assert.equal(V.REVERSE_SPACING_MS,60000);
assert.equal(V.REVERSE_TOTAL_MS,360000,'the default budget is two spacings, three 60 s operations and a 60 s margin: the documented 360 s');
for(const file of ['docs/reference/api/admin.md','docs/runbooks/letterboxd-reverse-resolve.md'])assert.ok(fs.readFileSync(file,'utf8').includes('360 s'),file+' documents the implemented budget');
assert.deepEqual(Object.keys(V).sort(),['REVERSE_PHASE1_CONTROL','REVERSE_PHASE1_IDS','REVERSE_SPACING_MS','REVERSE_TOTAL_MS','REVERSE_VERIFICATION_ACTION','REVERSE_VERIFICATION_GRANT','RATINGS_RUN_SCHEMA_VERSION','evaluateAuthorization','readPhase0Pins','runPhase1','strictRatingsPipeline','withinDeadline'].sort());
const source=fs.readFileSync('src/letterboxd-reverse-verification.js','utf8').replace(/\/\/.*$/gm,'');
assert.equal(/\bfetch\s*\(|setInterval|INSERT|UPDATE|DELETE|REPLACE/.test(source),false,'the composition makes no request of its own, starts no repeating timer and writes nothing itself (the only timer is the one deadline race)');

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
  if(/letterboxd_slot/.test(sql))return over.live??null;
  if(/letterboxd_sync_mode/.test(sql))return over.syncMode===undefined?null:over.syncMode;
  if(/watchlist_authority/.test(sql))return over.watchlist===undefined?{mode:'d1',generation:2,writes:'open'}:over.watchlist;
  return null;
 }})})};
};
const ADMISSION=async()=>({state:'d1',generation:2});
const RATINGS=async()=>({pipeline:'idle'});
{
 const db=fakeDb();
 const read=await V.readPhase0Pins({DB:db},{now:()=>NOW,readAdmission:async()=>({state:'d1',generation:2}),readRatings:RATINGS});
 assert.equal(read.ok,true);
 assert.deepEqual(read.pins,{schemaVersion:67,upstreamMode:'enforce',cooldownUntil:null,watchlistDue:false,syncSlotLive:false,syncMode:'external',syncEpoch:0,syncQuarantine:null,watchlistAuthority:{mode:'d1',generation:2,writes:'open'},ratingsPipeline:'idle',admission:{state:'d1',generation:2}});
 assert.match(read.digest,/^P0\.[0-9a-f]{32}$/);
 assert.ok(db.statements.length===7&&db.statements.every(sql=>/^SELECT /.test(sql)),'indexed SELECTs only');
 const again=await V.readPhase0Pins({DB:fakeDb()},{now:()=>NOW,readAdmission:async()=>({state:'d1',generation:2}),readRatings:RATINGS});
 assert.equal(again.digest,read.digest,'the digest is a pure function of the pins');
 const moved=await V.readPhase0Pins({DB:fakeDb({mode:{mode:'observe'}})},{now:()=>NOW,readAdmission:async()=>({state:'d1',generation:2}),readRatings:RATINGS});
 assert.notEqual(moved.digest,read.digest,'a moved pin changes the digest');
 for(const fail of [/schema_contract/,/upstream_coordination/,/upstream_cooldown/,/watchlist_admission_pending/,/letterboxd_slot/,/letterboxd_sync_mode/,/watchlist_authority/]){
  const broken=await V.readPhase0Pins({DB:fakeDb({fail})},{now:()=>NOW,readAdmission:ADMISSION,readRatings:RATINGS});
  assert.deepEqual([broken.ok,broken.pins,broken.digest],[false,null,null],String(fail)+': an unreadable pin refuses');
 }
 assert.equal((await V.readPhase0Pins({},{now:()=>NOW})).ok,false,'no database');
 // mandatory pins: a missing or malformed value is unknown state, never an ordinary null
 const missing=async(over,admission=ADMISSION)=>V.readPhase0Pins({DB:fakeDb(over)},{now:()=>NOW,readAdmission:admission,readRatings:RATINGS});
 assert.deepEqual((await missing({})).ok,true);
 assert.deepEqual((await V.readPhase0Pins({DB:fakeDb()},{now:()=>NOW,readRatings:RATINGS})).unreadable,['admission_marker'],'an absent admission reader refuses');
 for(const [name,read,why] of [
  ['no schema row',await missing({schema:null}),'schema_version'],['malformed schema',await missing({schema:{version:'x'}}),'schema_version'],
  ['no mode row',await missing({mode:null}),'upstream_mode'],['malformed mode',await missing({mode:{mode:5}}),'upstream_mode'],
  ['malformed cooldown',await missing({cooldown:{until_at:'soon'}}),'cooldown'],['malformed sync mode',await missing({syncMode:{mode:'cloudflare',epoch:'x'}}),'sync_mode'],
  ['null admission',await missing({},async()=>null),'admission_marker'],['stateless admission',await missing({},async()=>({generation:1})),'admission_marker'],
 ])assert.deepEqual([read.ok,read.pins,read.unreadable.includes(why)],[false,null,true],name);
 assert.deepEqual((await V.readPhase0Pins({DB:fakeDb()},{now:()=>NOW,readAdmission:ADMISSION})).unreadable,['ratings_pipeline'],'an absent Ratings reader refuses');
 for(const [name,over,ratings,why] of [['no watchlist row',{watchlist:null},RATINGS,'watchlist_authority'],['bad watchlist mode',{watchlist:{mode:'x',generation:1,writes:'open'}},RATINGS,'watchlist_authority'],
  ['bad writes',{watchlist:{mode:'d1',generation:1,writes:'maybe'}},RATINGS,'watchlist_authority'],['no ratings answer',{},async()=>null,'ratings_pipeline'],['unknown pipeline',{},async()=>({pipeline:'weird'}),'ratings_pipeline'],
  ['ratings throws',{},async()=>{throw new Error('x');},'ratings_pipeline']]){
  const read=await V.readPhase0Pins({DB:fakeDb(over)},{now:()=>NOW,readAdmission:ADMISSION,readRatings:ratings});
  assert.deepEqual([read.ok,read.pins,read.unreadable.includes(why)],[false,null,true],name);
 }
 for(const pipeline of ['blocked','running','isolated']){
  const read=await V.readPhase0Pins({DB:fakeDb()},{now:()=>NOW,readAdmission:ADMISSION,readRatings:async()=>({pipeline})});
  assert.equal(read.pins.ratingsPipeline,pipeline);
 }
 const live=await missing({live:{live:1}});
 assert.deepEqual([live.pins.syncSlotLive,live.pins.watchlistDue],[true,false],'a claimed or running Letterboxd Sync slot is a live run pin');
 const cloud=await missing({syncMode:{mode:'cloudflare',epoch:3,quarantine_reason:'blocked'}});
 assert.deepEqual([cloud.pins.syncMode,cloud.pins.syncEpoch,cloud.pins.syncQuarantine],['cloudflare',3,'blocked']);
 assert.equal((await V.readPhase0Pins({DB:fakeDb()},{now:()=>NOW,readAdmission:async()=>{throw new Error('x');}})).ok,false,'an unreadable admission marker refuses');
}

// ===== 3. the authorization decision, pure, ordered =====
const CLOUD={mode:'cloudflare',epoch:1,quarantine_reason:null};
const pinsRead=await V.readPhase0Pins({DB:fakeDb({syncMode:CLOUD})},{now:()=>NOW,readAdmission:ADMISSION,readRatings:RATINGS});
const grant={phase:'phase1',ids:[...V.REVERSE_PHASE1_IDS],pinDigest:pinsRead.digest,expiresAt:'2026-12-09T12:00:00.000Z'};
const request={phase:'phase1',ids:[...V.REVERSE_PHASE1_IDS],pinDigest:pinsRead.digest};
const decide=(over={})=>V.evaluateAuthorization({grant,request,pinsRead,now:NOW,...over});
assert.deepEqual(decide(),{ok:true});
assert.equal(V.evaluateAuthorization({grant:null,request,pinsRead,now:NOW}).reason,'no_grant','a null grant is a refusal, with nothing else read');
assert.equal(V.evaluateAuthorization({request:{phase:'phase1',ids:[...V.REVERSE_PHASE1_IDS],pinDigest:V.REVERSE_VERIFICATION_GRANT.pinDigest},pinsRead,now:Date.parse('2026-12-12T21:00:00.001Z')}).reason,'grant_expired','the delivered default grant is expired after its expiry');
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
const withPins=async over=>V.readPhase0Pins({DB:fakeDb({syncMode:CLOUD,...over})},{now:()=>NOW,readAdmission:ADMISSION,readRatings:RATINGS});
assert.equal(decide({pinsRead:await withPins({mode:{mode:'observe'}})}).reason,'cooldown_not_enforced');
assert.equal(decide({pinsRead:await withPins({mode:null})}).reason,'pins_unreadable','a missing mode row is unknown state, not an ordinary null');
assert.deepEqual([decide({pinsRead:await withPins({cooldown:{until_at:NOW+5000}})}).reason,decide({pinsRead:await withPins({cooldown:{until_at:NOW+5000}})}).until],['upstream_cooldown',NOW+5000]);
assert.equal(decide({pinsRead:await withPins({due:{due:1}})}).reason,'yield_to_watchlist');
assert.equal(decide({pinsRead:await withPins({live:{live:1}})}).reason,'sync_busy','a live Ratings/Watchlist run refuses');
assert.equal(decide({pinsRead:await withPins({syncMode:{mode:'cloudflare',epoch:1,quarantine_reason:'blocked'}})}).reason,'sync_quarantined');
assert.equal(decide({pinsRead:await withPins({syncMode:null})}).reason,'sync_not_cloudflare','no executor row is external: not provable idle');
assert.equal(decide({pinsRead:await withPins({syncMode:{mode:'switching',epoch:1,quarantine_reason:null}})}).reason,'sync_not_cloudflare');
assert.equal(decide({pinsRead:await withPins({watchlist:{mode:'d1',generation:2,writes:'held'}})}).reason,'watchlist_writes_held');
for(const pipeline of ['blocked','running','isolated']){
 const read=await V.readPhase0Pins({DB:fakeDb({syncMode:CLOUD})},{now:()=>NOW,readAdmission:ADMISSION,readRatings:async()=>({pipeline})});
 assert.equal(decide({pinsRead:read}).reason,'ratings_not_idle',pipeline);
}
assert.equal(decide({pinsRead:await withPins({watchlist:{mode:'epg',generation:2,writes:'open'}})}).reason,'watchlist_owner_mismatch','with the Sync on cloudflare the D1 owner must hold the Watchlist marker');
// the strict Ratings predicate over the RAW storage-port reads (storageState + a presence-preserving run observation): positively absent is idle, unavailable throws, unknown or malformed is never idle
{
 const ok={supported:true,authority:'open'};
 const T0='2026-12-09T09:00:00.000Z';
 const absent={present:false,value:null};
 const term=over=>({storage:ok,document:{present:true,value:{schemaVersion:1,state:'finished',startedAt:T0,updatedAt:T0,lease:{step:null,expiresAt:null},...over}}});
 assert.equal(V.RATINGS_RUN_SCHEMA_VERSION,1);
 assert.equal(V.strictRatingsPipeline({storage:ok,document:absent}),'idle','a positively absent run');
 assert.equal(V.strictRatingsPipeline(term({})),'idle');
 for(const state of ['error','unknown'])assert.equal(V.strictRatingsPipeline(term({state})),'idle',state);
 assert.equal(V.strictRatingsPipeline({storage:{supported:false,authority:'open'},document:absent}),'blocked');
 assert.equal(V.strictRatingsPipeline({storage:{supported:true,authority:'held'},document:absent}),'blocked','a readable held authority is blocked');
 assert.equal(V.strictRatingsPipeline(term({state:'running'})),'running');
 assert.equal(V.strictRatingsPipeline(term({state:'running',lease:{step:'diary-1',expiresAt:'2026-12-09T10:00:00.000Z'}})),'running','a live lease');
 assert.equal(V.strictRatingsPipeline(term({isolation:{reason:'x'}})),'isolated');
 for(const [name,input] of [['no input',undefined],['no storage',{document:absent}],['malformed storage',{storage:{supported:'yes',authority:'open'},document:absent}],['unavailable authority is not blocked',{storage:{supported:false,authority:'unavailable'},document:absent}],
  ['no observation',{storage:ok}],['observation without presence',{storage:ok,document:{value:null}}],['absent but carrying a value',{storage:ok,document:{present:false,value:{}}}],
  ['present JSON null is not absent',{storage:ok,document:{present:true,value:null}}],['present non-record',{storage:ok,document:{present:true,value:'finished'}}],
  ['no lease',term({lease:undefined})],['lease step not a string',term({lease:{step:5,expiresAt:null}})],['empty step',term({lease:{step:'',expiresAt:null}})],['step without expiry',term({lease:{step:'a',expiresAt:null}})],['expiry without step',term({lease:{step:null,expiresAt:T0}})],
  ['invalid lease timestamp',term({state:'running',lease:{step:'a',expiresAt:'not a time'}})],['invalid startedAt',term({startedAt:'nope'})],['missing startedAt',term({startedAt:undefined})],['invalid updatedAt',term({updatedAt:'nope'})],
  ['unknown state',term({state:'weird'})],['no schema version',term({schemaVersion:undefined})],['schema version zero',term({schemaVersion:0})],['unsupported schema version 2',term({schemaVersion:2})],['isolation not an object',term({isolation:'yes'})],
  ['terminal record still holding an expired lease',term({lease:{step:'a',expiresAt:'2020-01-01T00:00:00.000Z'}})]])assert.throws(()=>V.strictRatingsPipeline(input),name);
}
// strict marker shapes in the pin read: out-of-range or non-canonical values are unreadable, never coerced
{
 const base={syncMode:CLOUD};
 for(const [name,over,pin] of [
  ['negative cooldown',{cooldown:{until_at:-1}},'cooldown'],['fractional cooldown',{cooldown:{until_at:1.5}},'cooldown'],['empty quarantine',{syncMode:{mode:'cloudflare',epoch:1,quarantine_reason:''}},'sync_mode'],
  ['over-long quarantine',{syncMode:{mode:'cloudflare',epoch:1,quarantine_reason:'x'.repeat(61)}},'sync_mode'],['non-string quarantine',{syncMode:{mode:'cloudflare',epoch:1,quarantine_reason:5}},'sync_mode'],
  ['negative watchlist generation',{watchlist:{mode:'d1',generation:-1,writes:'open'}},'watchlist_authority']]){
  const read=await V.readPhase0Pins({DB:fakeDb({...base,...over})},{now:()=>NOW,readAdmission:ADMISSION,readRatings:async()=>({pipeline:'idle'})});
  assert.deepEqual([read.ok,read.unreadable],[false,[pin]],name);
 }
 for(const [name,admission] of [['unknown mode',{state:'weird',generation:1}],['negative generation',{state:'d1',generation:-1}],['fractional generation',{state:'d1',generation:1.5}]]){
  const read=await V.readPhase0Pins({DB:fakeDb(base)},{now:()=>NOW,readAdmission:async()=>admission,readRatings:async()=>({pipeline:'idle'})});
  assert.deepEqual([read.ok,read.unreadable],[false,['admission_marker']],name);
 }
}
// withinDeadline: a late-resolving dependency is expired, an expired deadline never starts the work
{
 let started=false;
 const realNow=Date.now;Date.now=()=>1000;
 try{
  assert.deepEqual(await V.withinDeadline(1000,()=>{started=true;return 1;}),{expired:true});
  assert.equal(started,false,'an expired deadline never starts the work');
  assert.deepEqual(await V.withinDeadline(1020,()=>new Promise(()=>{})),{expired:true},'a dependency that never resolves is expired by the deadline');
  assert.deepEqual(await V.withinDeadline(1000000,async()=>'ok'),{value:'ok'});
 }finally{Date.now=realNow;}
}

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
const compose=(w,over={})=>({env:{DB:rawDb},ids:[...V.REVERSE_PHASE1_IDS],fetchImpl:w.fetchImpl,coordinator:coordinatorStub(),tools,preflight:async()=>({ok:true}),yieldToWatchlist:async()=>false,recheckPins:async()=>({ok:true}),sleep:async()=>{},now:()=>NOW,...over});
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
 const out=await V.runPhase1(compose(w,{preflight:async id=>id==='27205'?{ok:false,kind:'ineligible',reason:'already_settled'}:{ok:true}}));
 assert.deepEqual(out.outcomes.map(o=>[o.tmdb,o.outcome,o.reason??o.state]),[['27205','left_set','already_settled'],['603','classified','verified'],['128876','classified','not_a_landing']]);
 const noLanding=world([[searchOf('27205'),()=>response(200,searchHtml(['/film/inception/']))],['/film/inception/',()=>response(404,'')]]);
 const stopped=await V.runPhase1(compose(noLanding));
 assert.equal(stopped.outcomes[0].state,'unresolved');
 assert.deepEqual(stopped.outcomes.slice(1).map(o=>o.outcome),['not_attempted','not_attempted'],'an unverified positive halts the rest');
 const failing=await V.runPhase1(compose(world([]),{preflight:async()=>{throw new Error('boom');}}));
 assert.equal(failing.outcomes[0].reason,'preflight_uncertain:preflight_unavailable','a thrown preflight is uncertain and halts, it is not an affirmative ineligibility');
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
 for(const name of ['env','fetchImpl','coordinator','tools','preflight','yieldToWatchlist','recheckPins','sleep']){
  const deps=compose(w);delete deps[name];
  const out=await V.runPhase1(deps);
  assert.deepEqual([out.ok,out.reason],[false,'composition_incomplete'],name);
 }
 assert.equal((await V.runPhase1(compose(w,{coordinator:{peek:async()=>({})}}))).reason,'composition_incomplete','a partial coordinator');
 assert.equal((await V.runPhase1(compose(w,{ids:['27205']}))).reason,'ids_not_authorized');
 assert.equal(w.calls.length,0);
}
{
 // P1.2: an uncertain or stopped preflight halts (never `left_set`); an affirmative ineligibility leaves the set and the run continues (proved above)
 for(const [pre,reason] of [[{ok:false,kind:'uncertain',reason:'identity_unavailable'},'preflight_uncertain:identity_unavailable'],[{ok:false,kind:'stop',reason:'rate_limited'},'preflight_stop:rate_limited'],[{ok:false,reason:'legacy_shape'},'preflight_uncertain:legacy_shape'],[null,'preflight_uncertain']]){
  const w=world([]);
  const out=await V.runPhase1(compose(w,{preflight:async()=>pre}));
  assert.deepEqual([out.outcomes[0].outcome,out.outcomes[0].reason,out.stopped.reason,w.calls.length],['not_attempted',reason,reason,0],reason);
  assert.deepEqual(out.outcomes.slice(1).map(o=>o.outcome),['not_attempted','not_attempted']);
 }
}
{
 // P1.2: the pins and the priority are verified again at every effect boundary; a changed pin stops the rest with nothing sent
 const w=world([[searchOf('27205'),()=>response(200,searchHtml(['/film/toy-soldiers/']))],['/film/toy-soldiers/',()=>response(200,pageFor('27205'))]]);
 let checks=0;
 const out=await V.runPhase1(compose(w,{recheckPins:async()=>(++checks>=2?{ok:false,reason:'pin_mismatch'}:{ok:true})}));
 assert.deepEqual([out.outcomes[0].tmdb,out.outcomes[0].outcome],['27205','classified']);
 assert.deepEqual(out.outcomes.slice(1).map(o=>[o.tmdb,o.outcome,o.reason]),[['603','not_attempted','pins_changed:pin_mismatch'],['128876','not_attempted','after_stop']]);
 assert.equal(checks,2);
 const unreadable=world([]);
 const refused=await V.runPhase1(compose(unreadable,{recheckPins:async()=>{throw new Error('d1');}}));
 assert.deepEqual([refused.outcomes[0].reason,unreadable.calls.length],['pins_changed:pins_unreadable',0],'an unreadable pin re-read sends nothing');
}
{
 // P1.2: ONE deadline bounds every await of the composition (pins, preflight, spacing, transport): exhaustion is a typed stop and nothing is sent after it
 const never=()=>new Promise(()=>{});
 for(const [name,over] of [['preflight',{preflight:never}],['spacing',{sleep:never}],['pin re-read',{recheckPins:never}]]){
  const w=world([[searchOf('27205'),()=>response(200,searchHtml(['/film/toy-soldiers/']))],['/film/toy-soldiers/',()=>response(200,pageFor('27205'))],[searchOf('603'),()=>response(200,searchHtml([]))],[searchOf('128876'),()=>response(200,searchHtml([]))]]);
  const out=await V.runPhase1(compose(w,{...over,totalMs:40}));
  assert.equal(out.stopped.reason,'composition_deadline_exceeded',name);
  const sentAfter=w.calls.length;
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.equal(w.calls.length,sentAfter,name+': nothing is sent after the deadline');
 }
 const stalledFetch=world([[searchOf('27205'),()=>new Promise(()=>{})]]);
 const transportStall=await V.runPhase1(compose(stalledFetch,{totalMs:40}));
 assert.equal(transportStall.stopped.reason,'composition_deadline_exceeded','a stalled transport read is bounded by the composition deadline too');
}
{
 // P1.3: typed evidence — verified relation facts and proof digest, request accounting per operation, the sanitized observation, no raw response text anywhere
 let current=null;
 const w=world([
  [searchOf('27205'),()=>{current='27205';return response(200,searchHtml(['/film/toy-soldiers/']));}],
  [searchOf('603'),()=>{current='603';return response(200,searchHtml(['/film/toy-soldiers/']));}],
  [searchOf('128876'),()=>response(200,searchHtml([]))],
  ['/film/toy-soldiers/',()=>response(200,pageFor(current))],
 ]);
 const out=await V.runPhase1(compose(w));
 const [first,second,controlOutcome]=out.outcomes;
 assert.deepEqual(Object.keys(first.evidence).sort(),['lid','observedAt','path','proofDigest','slug','title','year']);
 assert.match(first.evidence.proofDigest,/^[0-9a-f]{64}$/);
 assert.equal(first.evidence.path,'/film/toy-soldiers/');
 assert.notEqual(first.evidence.proofDigest,second.evidence.proofDigest,'each id has its own proof');
 assert.deepEqual(first.requests,{preflight:{total:0},transport:{total:2,search:1,shortlink:0,film:1,tmdb_import:0,other:0}});
 assert.deepEqual(controlOutcome.requests,{preflight:{total:0},transport:{total:1,search:1,shortlink:0,film:0,tmdb_import:0,other:0}},'request accounting is per operation');
 assert.deepEqual(out.requests,{preflight:{total:0},transport:{total:5,search:3,shortlink:0,film:2,tmdb_import:0,other:0}});
 assert.equal(out.control.zeroResult,'complete_zero_result','a complete 200 search page with no candidate and no next page is an observed zero result');
 assert.deepEqual(Object.keys(controlOutcome.observation).sort(),['answerKind','bodyBytes','candidateCount','capture','completeMarkup','nextPage','status','urlClass','why']);
 const text=JSON.stringify(out);
 assert.equal(text.includes('<div')||text.includes('<html')||text.includes('data-item-link'),false,'no raw response HTML in the evidence');
}
{
 // P1.3: an ambiguous, other-page, empty or failed control is never reported as a successful control
 const control=async answer=>{
  let current=null;
  const routed=world([[searchOf('27205'),()=>{current='27205';return response(200,searchHtml(['/film/toy-soldiers/']));}],[searchOf('603'),()=>{current='603';return response(200,searchHtml(['/film/toy-soldiers/']));}],[searchOf('128876'),answer],['/film/toy-soldiers/',()=>response(200,pageFor(current))]]);
  return (await V.runPhase1(compose(routed))).control;
 };
 assert.equal((await control(()=>response(200,searchHtml(['/film/a/','/film/b/'])))).zeroResult,'not_observed','candidates present: ambiguous, not a zero result');
 assert.equal((await control(()=>response(200,searchHtml([])+'<a class="next" href="?page=2">'))).zeroResult,'not_observed','a next page is not a complete zero result');
 assert.equal((await control(()=>response(200,''))).zeroResult,'not_observed','an empty body is not a complete zero result');
 assert.equal((await control(()=>response(500,'x'))).zeroResult,'not_observed','a 5xx page is not a zero result');
 assert.equal((await control(()=>response(429,''))).zeroResult,'unavailable','a signal answer is a typed stop with no page observation');
 const skipped=await V.runPhase1(compose(world([[searchOf('27205'),()=>response(429,'')]])));
 assert.deepEqual([skipped.control.zeroResult,skipped.control.reason],['unavailable','control_not_attempted'],'a control that never ran says so');
}

{
 // a failed classification is never a successful control capture, even for an exact, complete, zero-candidate page; nonempty incomplete markup is never a zero result either
 const exactZero=()=>response(200,searchHtml([]));
 let current=null;
 const routes=answer=>world([[searchOf('27205'),()=>{current='27205';return response(200,searchHtml(['/film/toy-soldiers/']));}],[searchOf('603'),()=>{current='603';return response(200,searchHtml(['/film/toy-soldiers/']));}],[searchOf('128876'),answer],['/film/toy-soldiers/',()=>response(200,pageFor(current))]]);
 const base=await V.runPhase1(compose(routes(exactZero)));
 assert.equal(base.control.zeroResult,'complete_zero_result','the control case is a real complete zero page');
 // the classification fails only for the control: its clock read (an argument of the classification call) is invalid once the control search was served
 let controlServed=false;
 const failingControl=routes(()=>{controlServed=true;return exactZero();});
 const control=(await V.runPhase1({...compose(failingControl),now:()=>controlServed?Number.NaN:NOW})).control;
 assert.deepEqual([control.zeroResult,control.reason,control.why],['not_observed','classification_failed','classification_failed'],'a classifier that fails is never a successful capture');
 const incomplete=(await V.runPhase1(compose(routes(()=>response(200,'<html><body><p>no results')))));
 assert.equal(incomplete.control.zeroResult,'not_observed','a nonempty page without its closing markup is incomplete, not a zero result');
}

console.log('letterboxd-reverse-verification: ok');

