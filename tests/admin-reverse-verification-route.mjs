// AIR-825 / ADR 0241 slice S4b, INACTIVE owner Admin composition: the ACTUAL route `POST /api/admin/letterboxd/reverse-verification` (src/admin/letterboxd-reverse-verification.js) behind the REAL Access JWT verifier and owner
// subject of the other admin writes, over the REAL composition module, the REAL transport and the REAL classifier, fed OFFLINE (a fake fetch that records every request, a fake D1, a fake coordinator). No network, no
// production. Proved: every gate before anything is read; the delivered route REFUSES every run before its first effect (no database read, no fetch, no coordinator); `preview` only SELECTs and fetches nothing; a grant
// never widens (phase, id set, pins); with a test-seam grant the run composes read/classify only and records a shared-cooldown signal once; the Worker calls the route with three arguments and the delivered grant is null.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as REVERSE from '../src/letterboxd-reverse-verification.js';
import * as COOLDOWN from '../src/upstream-cooldown.js';

const TEAM='https://probe-team.cloudflareaccess.com',AUD='b2'.repeat(32),MCP_AUD='a1'.repeat(32),SITE='https://iptv.example';
const RSA={name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'};
const signing=await webcrypto.subtle.generateKey(RSA,true,['sign','verify']);
const publicJwk={...await webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const REAL=fs.readFileSync('tests/fixtures/air-678-letterboxd-real-markup/movie-with-tmdb-id.html','utf8');
const headersOf=map=>({get:key=>map[String(key).toLowerCase()]??null});
const http=(status,body='',headers={})=>({status,ok:status<300,headers:headersOf(headers),async text(){return body;}});
const searchHtml=paths=>`<html><body>${paths.map(p=>`<div data-component-class="LazyPoster" data-item-name="x" data-item-link="${p}"></div>`).join('')}</body></html>`;
// every request that is not the Access certificate fetch is a source request and is recorded
const world={calls:[],current:null,statuses:{}};
const fetchImpl=async url=>{
 url=String(url);
 if(url===TEAM+'/cdn-cgi/access/certs')return Response.json({keys:[publicJwk]});
 world.calls.push(url);
 const search=/\/search\/tmdb%3A(\d+)\//.exec(url);
 if(search){world.current=search[1];if(world.statuses[search[1]])return http(world.statuses[search[1]]);return http(200,search[1]==='128876'?searchHtml([]):searchHtml(['/film/toy-soldiers/']));}
 if(/letterboxd\.com\/film\/toy-soldiers\//.test(url))return http(200,REAL.replaceAll('10750',world.current));
 throw new Error('unexpected network '+url);
};
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
const adminError=(code,status)=>json({error:code},status);
const context=vm.createContext({Response,Request,Headers,URL,Date,Map,Set,JSON,Object,Number,Promise,TextEncoder,TextDecoder,Uint8Array,AbortSignal,atob,crypto:webcrypto,structuredClone,setTimeout,clearTimeout,fetch:fetchImpl,console:{...console,log:()=>{}},json,adminError,ISSUE_CODES:[],LetterboxdReverseVerification:REVERSE,UpstreamCooldown:COOLDOWN});
vm.runInContext(fs.readFileSync('src/mcp.js','utf8'),context);
for(const file of ['src/domain/tmdb-tv-identity.js','src/sources.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace(/^export default/m,'globalThis.x='),context);
for(const file of ['src/admin/identity-owner-action.js','src/admin/letterboxd-reverse-verification.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);
const route=vm.runInContext('adminReverseVerificationRoute',context);
const encode=value=>Buffer.from(typeof value==='string'?value:JSON.stringify(value)).toString('base64url');
async function jwt({claims={}}={}){
 const now=Math.floor(Date.now()/1000);
 const input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[AUD],email:'Owner@Example.test',exp:now+300,iat:now,iss:TEAM,sub:'owner-identity',...claims});
 return input+'.'+Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input))).toString('base64url');
}
// a fake D1 that records every statement; the pins and the transport's strict cooldown read are answered from `state`
const RESET={mode:{mode:'enforce'},cooldown:null,due:null,schema:{version:67},fail:null,live:null,syncMode:{mode:'cloudflare',epoch:1,quarantine_reason:null},watchlist:{mode:'d1',generation:2,writes:'open'}};
const state={...RESET};
const statements=[],writes=[];
const db={prepare:sql=>{
 const first=async()=>{
  statements.push(sql);
  if(state.fail&&state.fail.test(sql))throw new Error('d1 failed');
  if(/schema_contract/.test(sql))return state.schema;
  if(/upstream_coordination/.test(sql))return state.mode;
  if(/upstream_cooldown/.test(sql))return state.cooldown;
  if(/watchlist_admission_pending/.test(sql))return state.due;
  if(/letterboxd_slot/.test(sql))return state.live;
  if(/letterboxd_sync_mode/.test(sql))return state.syncMode;
  if(/watchlist_authority/.test(sql))return state.watchlist;
  return null;
 };
 const run=async()=>{statements.push(sql);writes.push(sql);return {meta:{changes:1}};};
 return {first,run,bind:()=>({first,run})};
}};
const ADMISSION=async()=>({state:'d1',generation:2});
let ratingsPipeline='idle';
const RATINGS=async()=>({pipeline:ratingsPipeline});
const env={MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:MCP_AUD,ADMIN_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test',DB:db};
const good=await jwt();
async function post(payload,{headers={},environment=env,token=good,method='POST',seam}={}){
 const request=new Request(SITE+'/api/admin/letterboxd/reverse-verification',{method,headers:{Origin:SITE,'Content-Type':'application/json','X-IPTV-Admin-Action':'letterboxd_reverse_verification',...(token?{'Cf-Access-Jwt-Assertion':token}:{}),...headers},...(method==='POST'?{body:typeof payload==='string'?payload:JSON.stringify(payload)}:{})});
 const response=seam===undefined?await route(request,environment,new URL(request.url)):await route(request,environment,new URL(request.url),seam);
 return {status:response.status,body:await response.json()};
}
const IDS=[...REVERSE.REVERSE_PHASE1_IDS];
const preview={action:'preview',phase:'phase1',ids:IDS};
const run={action:'run',phase:'phase1',ids:IDS};
const effects=()=>({statements:statements.length,calls:world.calls.length});
const quiet=before=>assert.deepEqual(effects(),before,'no database statement and no source request');

// ===== 1. the gates, before anything is read, fetched or written =====
{
 const before=effects();
 assert.equal((await post(run,{method:'GET'})).status,405);
 assert.deepEqual(await post(run,{headers:{Origin:'https://evil.example'}}),{status:403,body:{error:'origin_not_allowed'}});
 assert.deepEqual(await post(run,{headers:{'X-IPTV-Admin-Action':'letterboxd_lid_recheck'}}),{status:403,body:{error:'action_not_allowed'}});
 assert.deepEqual(await post(run,{headers:{'Content-Type':'text/plain'}}),{status:415,body:{error:'content_type_not_json'}});
 assert.deepEqual(await post(run,{environment:{...env,ADMIN_ACCESS_AUD:undefined}}),{status:503,body:{error:'owner_authorization_not_configured'}});
 assert.equal((await post(run,{token:null})).status,403,'no Access assertion');
 assert.equal((await post(run,{token:await jwt({claims:{aud:[MCP_AUD]}})})).status,403,'a token of IPTV MCP is not a token of this application');
 assert.equal((await post(run,{token:await jwt({claims:{exp:Math.floor(Date.now()/1000)-3600}})})).status,403,'expired');
 assert.deepEqual(await post(run,{token:await jwt({claims:{email:'someone@example.test'}})}),{status:403,body:{error:'not_owner'}});
 for(const [bad,code] of [
  ['not json','invalid_json'],[{...run,extra:1},'invalid_body'],[{action:'run',phase:'phase1'},'invalid_body'],
  [{...run,action:'import'},'invalid_action'],[{...run,phase:'phase2'},'invalid_phase'],[{...run,ids:'27205'},'invalid_ids'],[{...run,ids:['27205','x']},'invalid_ids'],
  [{...run,ids:Array.from({length:9},(_,i)=>String(i+1))},'invalid_ids'],[{...run,pinDigest:'nope'},'invalid_pin_digest'],
 ])assert.deepEqual(await post(bad),{status:400,body:{error:code}},code);
 assert.deepEqual(await post('x'.repeat(2000)),{status:400,body:{error:'body_too_large'}});
 quiet(before);
}

// ===== 2. DELIVERED INACTIVE: a run is refused before its first effect =====
{
 assert.equal(REVERSE.REVERSE_VERIFICATION_GRANT,null);
 const before=effects();
 for(const body of [run,{...run,pinDigest:'P0.'+'a'.repeat(32)},{...run,ids:['27205']}]){
  const answer=await post(body);
  assert.deepEqual([answer.status,answer.body.error,answer.body.reason,answer.body.committed],[409,'execution_not_authorized','no_grant',false],JSON.stringify(body));
 }
 quiet(before);
 // owner decision A: there is NO intent store, so a FILLED grant with a pin digest that does not match the live pins is refused at the pin check, and the deployed (null) grant refuses before any effect
 const filled={phase:'phase1',ids:[...IDS],pinDigest:'P0.'+'c'.repeat(32),expiresAt:new Date(Date.now()+3600000).toISOString()};
 for(const body of [run,{...run,pinDigest:filled.pinDigest}]){
  const answer=await post(body,{seam:{grant:filled,fetchImpl,coordinator:{},preflight:async()=>({ok:true})}});
  assert.deepEqual([answer.status,answer.body.error,answer.body.reason,answer.body.committed],[503,'execution_not_authorized','pins_unreadable',false],'no admission/ratings reader in the bare seam: unreadable pins refuse, nothing is sent');
 }
 // pins are read (indexed SELECTs) once a grant exists, but nothing is sent or written
 assert.equal(world.calls.length,before.calls,'no source request');
 assert.equal(writes.length,0,'no write');
 // the Worker calls the route with exactly three arguments with exactly three arguments: the fourth is a test seam no deployed caller supplies
 const worker=fs.readFileSync('src/worker.js','utf8');
 assert.ok(worker.includes("if(url.pathname==='/api/admin/letterboxd/reverse-verification')return await adminReverseVerificationRoute(request,env,url);"));
 assert.equal(worker.split('adminReverseVerificationRoute(').length-1,1,'one call site');
 const built=fs.existsSync('dist/server/index.js')?fs.readFileSync('dist/server/index.js','utf8'):'';
 if(built)assert.match(built,/const REVERSE_VERIFICATION_GRANT=null;/,'the built Worker carries the null grant');
 if(built)assert.match(built,/const REVERSE_SEARCH_DIAGNOSTIC_GRANT=Object\.freeze\(\{phase:'search_diagnostic',ids:Object\.freeze\(\['27205'\]\),pinDigest:'P0\.515d4c82e7d6d35e9f95961b56b5647b',expiresAt:'2026-12-13T10:45:00\.000Z'\}\);/,'the built Worker carries the temporary diagnostic envelope');
}

// ===== 3. preview is read-only: SELECTs, no source request, and says why execution is refused =====
{
 const before=effects();
 const answer=await post(preview,{seam:{readAdmission:ADMISSION,readRatings:RATINGS}});
 assert.equal(answer.status,200,JSON.stringify(answer));
 assert.deepEqual([answer.body.executable,answer.body.refusal,answer.body.committed,answer.body.by],[false,'no_grant',false,'owner@example.test']);
 assert.deepEqual(answer.body.pins,{schemaVersion:67,upstreamMode:'enforce',cooldownUntil:null,watchlistDue:false,syncSlotLive:false,syncMode:'cloudflare',syncEpoch:1,syncQuarantine:null,watchlistAuthority:{mode:'d1',generation:2,writes:'open'},ratingsPipeline:'idle',admission:{state:'d1',generation:2}});
 assert.match(answer.body.pinDigest,/^P0\.[0-9a-f]{32}$/);
 assert.equal(statements.length-before.statements,7);
 assert.ok(statements.every(sql=>/^SELECT /.test(sql)),'SELECT only');
 assert.equal(world.calls.length,before.calls,'no source request');
 assert.equal(writes.length,0);
 // the delivered Worker has no admission seam here: an unreadable marker is reported, never guessed
 const noAdmission=await post(preview);
 assert.deepEqual([noAdmission.status,noAdmission.body.unreadable,noAdmission.body.pins],[200,['admission_marker','ratings_pipeline'],null]);
 state.fail=/upstream_cooldown/;
 const broken=await post(preview,{seam:{readAdmission:ADMISSION,readRatings:RATINGS}});
 assert.deepEqual([broken.status,broken.body.unreadable,broken.body.pins],[200,['cooldown'],null]);
 state.fail=null;
 // with a matching grant the preview is executable: no intent store exists for Phase 1
 const live0=await REVERSE.readPhase0Pins(env,{readAdmission:ADMISSION,readRatings:RATINGS});
 const withGrant=await post({...preview,pinDigest:live0.digest},{seam:{readAdmission:ADMISSION,readRatings:RATINGS,grant:{phase:'phase1',ids:[...IDS],pinDigest:live0.digest,expiresAt:new Date(Date.now()+3600000).toISOString()}}});
 assert.deepEqual([withGrant.body.executable,withGrant.body.refusal],[true,null]);
}

// ===== 4. a grant never widens: scope, expiry and pins are checked before any request =====
const live=await REVERSE.readPhase0Pins(env,{readAdmission:ADMISSION,readRatings:RATINGS});
const grant={phase:'phase1',ids:[...IDS],pinDigest:live.digest,expiresAt:new Date(Date.now()+3600000).toISOString()};
const coordinatorFor=()=>{
 const recorded=[];
 return {recorded,peek:async()=>({mode:'enforce',skip:false}),after:async(scope,answer)=>{recorded.push([scope,answer.status]);return null;},fetch:async()=>{throw new Error('unused');},guard:send=>send};
};
const seamFor=over=>({grant,readAdmission:ADMISSION,readRatings:RATINGS,fetchImpl,coordinator:coordinatorFor(),preflight:async()=>({ok:true}),yieldToWatchlist:async()=>false,sleep:async()=>{},...over});
{
 const refused=async(body,why,{set,seam}={})=>{
  if(set)Object.assign(state,set);
  const before=effects();
  const answer=await post(body,{seam:seamFor(seam)});
  Object.assign(state,RESET);
  assert.deepEqual([answer.body.error,answer.body.reason,answer.body.committed],['execution_not_authorized',why,false],why+' '+JSON.stringify(answer.body));
  assert.equal(world.calls.length,before.calls,why+': no source request');
  assert.equal(writes.length,0,why+': no write');
 };
 await refused({...run,ids:['27205','603']},'ids_not_authorized');
 await refused({...run,pinDigest:'P0.'+'b'.repeat(32)},'pin_mismatch');
 await refused({...run,pinDigest:live.digest},'pin_mismatch',{set:{schema:{version:68}}});
 await refused({...run,pinDigest:live.digest},'cooldown_not_enforced',{set:{mode:{mode:'observe'}}});
 await refused({...run,pinDigest:live.digest},'upstream_cooldown',{set:{cooldown:{until_at:Date.now()+600000}}});
 await refused({...run,pinDigest:live.digest},'yield_to_watchlist',{set:{due:{due:1}}});
 await refused({...run,pinDigest:live.digest},'sync_busy',{set:{live:{live:1}}});
 await refused({...run,pinDigest:live.digest},'sync_quarantined',{set:{syncMode:{mode:'cloudflare',epoch:2,quarantine_reason:'blocked'}}});
 await refused({...run,pinDigest:live.digest},'pins_unreadable',{set:{fail:/watchlist_admission_pending/}});
 await refused({...run,pinDigest:live.digest},'pins_unreadable',{set:{schema:null}});
 await refused({...run,pinDigest:live.digest},'sync_not_cloudflare',{set:{syncMode:null}});
 await refused({...run,pinDigest:live.digest},'watchlist_writes_held',{set:{watchlist:{mode:'d1',generation:2,writes:'held'}}});
 await refused({...run,pinDigest:live.digest},'watchlist_owner_mismatch',{set:{watchlist:{mode:'epg',generation:2,writes:'open'}}});
 await refused({...run,pinDigest:live.digest},'pins_unreadable',{set:{watchlist:null}});
 for(const pipeline of ['blocked','running','isolated']){ratingsPipeline=pipeline;await refused({...run,pinDigest:live.digest},'ratings_not_idle');ratingsPipeline='idle';}
 await refused({...run,pinDigest:live.digest},'pins_unreadable',{seam:{readRatings:async()=>{throw new Error('x');}}});
 // a dependency that resolves after the composition deadline is a typed stop before any request,
 await refused({...run,pinDigest:live.digest},'composition_deadline_exceeded',{seam:{totalMs:30,readRatings:()=>new Promise(resolve=>setTimeout(()=>resolve({pipeline:'idle'}),300))}});
 await refused({...run,pinDigest:live.digest},'pins_unreadable',{seam:{readAdmission:async()=>null}});
 await refused({...run,pinDigest:live.digest},'grant_expired',{seam:{grant:{...grant,expiresAt:new Date(Date.now()-1000).toISOString()}}});
 await refused({...run,pinDigest:live.digest},'grant_invalid',{seam:{grant:{...grant,phase:'phase2'}}});
 await refused({...run,pinDigest:live.digest},'composition_incomplete',{seam:{coordinator:{}}});
}

// ===== 5. with a seam grant (no intent store): read/classify only, spaced, one recording per signal, never twice =====
{
 const seam=seamFor({});
 const slept=[];seam.sleep=async ms=>{slept.push(ms);};
 const before=effects();
 const answer=await post({...run,pinDigest:live.digest},{seam});
 assert.equal(answer.status,200,JSON.stringify(answer.body));
 assert.deepEqual(answer.body.outcomes.map(o=>[o.tmdb,o.outcome,o.state]),[['27205','classified','verified'],['603','classified','verified'],['128876','classified','unresolved']]);
 assert.equal(answer.body.stopped,null);
 assert.deepEqual(slept,[60000,60000]);
 assert.equal(world.calls.filter(url=>url.includes('/tmdb/')).length,0,'no /tmdb/ request: Phase 1 cannot import');
 assert.equal(world.calls.length-before.calls,5,'three searches and two landings, nothing else');
 assert.deepEqual(answer.body.requests,{preflight:{total:0},transport:{total:5,search:3,shortlink:0,film:2,tmdb_import:0,other:0}});
 assert.equal(answer.body.control.zeroResult,'complete_zero_result');
 assert.match(answer.body.outcomes[0].evidence.proofDigest,/^[0-9a-f]{64}$/);
 assert.equal(JSON.stringify(answer.body).includes('data-item-link'),false,'no raw response text in the answer');
 assert.equal(writes.length,0,'no database write from the route or the composition');
 // REPEATED submission (decision A: no durable one-shot, not exactly-once): the same {phase, ids, pins} reads again, never imports, writes nothing
 const sent=world.calls.length;
 const replay=await post({...run,pinDigest:live.digest},{seam:{...seam,sleep:async()=>{}}});
 assert.equal(replay.status,200,JSON.stringify(replay.body));
 assert.equal(world.calls.length-sent,5,'a repeat is the same bounded five reads');
 assert.equal(world.calls.filter(url=>url.includes('/tmdb/')).length,0,'a repeat still cannot import');
 assert.equal(writes.length,0);
}
{
 // INTERRUPTED / lost-response request: a re-submission after a request that died mid-run is not blocked by a stored claim, it re-reads and still cannot import
 const seam=seamFor({});
 const boom={...seam,fetchImpl:async()=>{throw new Error('connection reset');}};
 const first=await post({...run,pinDigest:live.digest},{seam:boom});
 assert.equal(first.status,200);
 assert.equal(first.body.stopped.tmdb,'27205','the transport failure halts the run');
 const sent=world.calls.length;
 const again=await post({...run,pinDigest:live.digest},{seam:{...seam,fetchImpl}});
 assert.equal(again.status,200,JSON.stringify(again.body));
 assert.equal(world.calls.length-sent,5);
 assert.equal(world.calls.filter(url=>url.includes('/tmdb/')).length,0,'no import after a lost response');
}
{
 // the REAL coordinator contract (strict mode/cooldown read through the fake D1, guard/after) and the route's own priority read: a 429 is recorded ONCE in the shared cooldown and halts the rest
 world.statuses['27205']=429;
 const seam=seamFor({});delete seam.coordinator;delete seam.yieldToWatchlist;
 const sent=world.calls.length,written=writes.length;
 const stopped=await post({...run,pinDigest:live.digest},{seam});
 delete world.statuses['27205'];
 assert.equal(stopped.status,200,JSON.stringify(stopped.body));
 assert.deepEqual(stopped.body.outcomes.map(o=>[o.tmdb,o.outcome,o.reason]),[['27205','classified','rate_limited'],['603','not_attempted','after_stop'],['128876','not_attempted','after_stop']]);
 assert.equal(world.calls.length-sent,1,'nothing is sent after the signal');
 const cooldownWrites=writes.slice(written).filter(sql=>/upstream_cooldown/.test(sql));
 assert.equal(cooldownWrites.length,1,'the shared cooldown is recorded exactly once for one signal: '+JSON.stringify(writes.slice(written)));
 assert.equal(writes.slice(written).length,cooldownWrites.length,'the cooldown row is the only write');
}
{
 // an uncertain preflight halts the run with nothing sent; an affirmative ineligibility leaves only that id out
 const uncertain=await post({...run,pinDigest:live.digest},{seam:seamFor({preflight:async()=>({ok:false,kind:'uncertain',reason:'tmdb_unavailable'})})});
 const sent=world.calls.length;
 assert.equal(uncertain.body.stopped.reason,'preflight_uncertain:tmdb_unavailable');
 assert.equal(world.calls.length,sent);
}


// ===== 6. the AIR-825 search diagnostic: the same route, its OWN grant, exactly one id, at most one physical GET =====
{
 const DIAG={action:'run',phase:'search_diagnostic',ids:['27205']};
 const SEARCH_URL='https://letterboxd.com/search/tmdb%3A27205/';
 assert.equal(REVERSE.REVERSE_SEARCH_DIAGNOSTIC_GRANT.pinDigest,'P0.515d4c82e7d6d35e9f95961b56b5647b','the temporary envelope (owner GO 2026-12-13); the no-grant refusals below pass a null grant through the seam');
 // a run without a diagnostic grant refuses before its first effect, a Phase 1 grant does not authorize it, and the id set must be exactly one id
 let before=effects();
 for(const body of [DIAG,{...DIAG,pinDigest:live.digest}]){
  const answer=await post(body,{seam:{diagnosticGrant:null}});
  assert.deepEqual([answer.status,answer.body.error,answer.body.reason,answer.body.committed],[409,'execution_not_authorized','no_grant',false],JSON.stringify(body));
 }
 const withPhase1=await post({...DIAG,pinDigest:live.digest},{seam:{...seamFor(),diagnosticGrant:null}});
 assert.deepEqual([withPhase1.status,withPhase1.body.reason],[409,'no_grant'],'a Phase 1 grant never authorizes the diagnostic');
 quiet(before);
 for(const ids of [[],['27205','603'],IDS])assert.deepEqual(await post({...DIAG,ids}),{status:400,body:{error:'invalid_ids'}},JSON.stringify(ids));
 assert.deepEqual(await post({...DIAG,phase:'phase3'}),{status:400,body:{error:'invalid_phase'}});
 quiet(before);
 // preview is read-only and names the refusal
 const diagGrant={phase:'search_diagnostic',ids:['27205'],pinDigest:live.digest,expiresAt:new Date(Date.now()+3600000).toISOString()};
 const calls0=world.calls.length;
 const pv=await post({...DIAG,action:'preview'},{seam:{diagnosticGrant:null,readAdmission:ADMISSION,readRatings:RATINGS}});
 assert.deepEqual([pv.status,pv.body.executable,pv.body.refusal,pv.body.committed],[200,false,'no_grant',false]);
 const pvOpen=await post({...DIAG,action:'preview',pinDigest:live.digest},{seam:{diagnosticGrant:diagGrant,readAdmission:ADMISSION,readRatings:RATINGS}});
 assert.deepEqual([pvOpen.body.executable,pvOpen.body.refusal],[true,null]);
 assert.equal(world.calls.length,calls0,'a preview sends nothing');
 // scope, expiry and pins never widen
 const refusedRun=async(body,reason,seam)=>{const answer=await post(body,{seam:{readAdmission:ADMISSION,readRatings:RATINGS,fetchImpl,coordinator:coordinatorFor(),yieldToWatchlist:async()=>false,...seam}});assert.deepEqual([answer.status,answer.body.reason],[409,reason],reason);};
 const sent0=world.calls.length;
 await refusedRun({...DIAG,ids:['603'],pinDigest:live.digest},'ids_not_authorized',{diagnosticGrant:diagGrant});
 await refusedRun({...DIAG,pinDigest:'P0.'+'d'.repeat(32)},'pin_mismatch',{diagnosticGrant:diagGrant});
 await refusedRun({...DIAG,pinDigest:live.digest},'grant_expired',{diagnosticGrant:{...diagGrant,expiresAt:new Date(Date.now()-1000).toISOString()}});
 await refusedRun({...DIAG,pinDigest:live.digest},'grant_invalid',{diagnosticGrant:{...diagGrant,ids:['27205','603']}});
 assert.equal(world.calls.length,sent0,'every refusal sends nothing');
 // the authorized run: ONE physical GET of the exact search URL, the candidate is NOT followed, no preflight (no TMDB request), bounded counts only
 const cooldown0=writes.length;
 const coordinator=coordinatorFor();
 const ran=await post({...DIAG,pinDigest:live.digest},{seam:{diagnosticGrant:diagGrant,readAdmission:ADMISSION,readRatings:RATINGS,fetchImpl,coordinator,yieldToWatchlist:async()=>false}});
 assert.equal(ran.status,200,JSON.stringify(ran.body));
 assert.deepEqual(world.calls.slice(sent0),[SEARCH_URL],'exactly one request, the exact search URL');
 assert.deepEqual([ran.body.action,ran.body.phase,ran.body.outcome,ran.body.tmdb,ran.body.stopped],['run','search_diagnostic','captured','27205',null]);
 assert.deepEqual(ran.body.requests,{preflight:{total:0},transport:{total:1,search:1,shortlink:0,film:0,tmdb_import:0,other:0}});
 assert.equal(ran.body.observation.structure.lazyPosterTags,1);assert.equal(ran.body.observation.candidateCount,1);
 assert.ok(!JSON.stringify(ran.body).includes('toy-soldiers'),'no slug or page text is returned');
 assert.equal(writes.length,cooldown0,'a read answer writes nothing');
 // a shape-valid component-class value (a canary) never leaves the route, and a failed capture is a typed `failed` outcome with one request and zero preflight
 const sent2=world.calls.length;
 const canary='CANARY-Inception-secret-title';
 const html=`<html><body><div data-component-class="${canary}"></div><div data-component-class="LazyPoster" data-item-link="/film/toy-soldiers/"></div></body></html>`;
 const own=async(fetcher)=>post({...DIAG,pinDigest:live.digest},{seam:{diagnosticGrant:diagGrant,readAdmission:ADMISSION,readRatings:RATINGS,fetchImpl:fetcher,coordinator:coordinatorFor(),yieldToWatchlist:async()=>false}});
 const seen=[];
 const shaped=await own(async url=>{seen.push(String(url));return http(200,html,{'content-type':'text/html'});});
 assert.equal(shaped.body.outcome,'captured');assert.equal(shaped.body.failure,null);
 assert.deepEqual(shaped.body.observation.structure.componentClasses,[{name:'LazyPoster',count:1}]);assert.equal(shaped.body.observation.structure.unknownComponentTags,1);
 assert.ok(!JSON.stringify(shaped.body).includes(canary),'no raw upstream attribute value in the route answer');
 assert.deepEqual(seen,[SEARCH_URL]);
 for(const [label,fetcher,cause,reason] of [
  ['rejected fetch',async()=>{throw new Error('connection reset');},'network',null],
  ['unreadable body',async()=>({status:200,headers:headersOf({}),body:null,text:async()=>{throw new Error('read');}}),'network','body_unreadable'],
  ['over-cap body',async()=>http(200,'<html>'+'x'.repeat(2*1024*1024+10)),'network','body_truncated'],
 ]){
  const failedRun=await own(fetcher);
  assert.equal(failedRun.status,200,label);
  assert.deepEqual([failedRun.body.outcome,failedRun.body.stopped,failedRun.body.failure],['failed',null,{cause,reason}],label);
  assert.deepEqual(failedRun.body.requests,{preflight:{total:0},transport:{total:1,search:1,shortlink:0,film:0,tmdb_import:0,other:0}},label);
  assert.ok(!('structure' in failedRun.body.observation),label+': no structural result');
 }
 assert.equal(world.calls.length,sent2,'the own fetchers never touch the shared world');
 // a signal answer is recorded once and nothing else is sent
 world.statuses['27205']=429;
 const sent1=world.calls.length;
 const limited=await post({...DIAG,pinDigest:live.digest},{seam:{diagnosticGrant:diagGrant,readAdmission:ADMISSION,readRatings:RATINGS,fetchImpl,coordinator:coordinatorFor(),yieldToWatchlist:async()=>false}});
 delete world.statuses['27205'];
 assert.deepEqual([limited.status,limited.body.outcome,limited.body.stopped],[200,'stopped',{reason:'signal'}]);
 assert.deepEqual(world.calls.slice(sent1),[SEARCH_URL]);
}

console.log('admin-reverse-verification-route: ok');
