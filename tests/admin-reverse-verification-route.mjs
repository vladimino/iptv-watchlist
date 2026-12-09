// AIR-825 / ADR 0241 slice S4b, INACTIVE owner Admin composition: the ACTUAL route `POST /api/admin/letterboxd/reverse-verification` (src/admin/letterboxd-reverse-verification.js) behind the REAL Access JWT verifier and owner
// subject of the other admin writes, over the REAL composition module, the REAL transport and the REAL classifier, fed OFFLINE (a fake fetch that records every request, a fake D1, a fake coordinator). No network, no
// production. Proved: every gate before anything is read; the delivered route REFUSES every run before its first effect (no database read, no fetch, no coordinator); `preview` only SELECTs and fetches nothing; a grant
// never widens (phase, id set, pins); with a test-seam grant the run composes read/classify only and records a shared-cooldown signal once; the Worker calls the route with three arguments and the delivered grant is null.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as REVERSE from '../src/letterboxd-reverse-verification.js';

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
const context=vm.createContext({Response,Request,Headers,URL,Date,Map,Set,JSON,Object,Number,Promise,TextEncoder,TextDecoder,Uint8Array,AbortSignal,atob,crypto:webcrypto,structuredClone,setTimeout,clearTimeout,fetch:fetchImpl,console:{...console,log:()=>{}},json,adminError,ISSUE_CODES:[],LetterboxdReverseVerification:REVERSE});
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
const state={mode:{mode:'enforce'},cooldown:null,due:null,schema:{version:67},fail:null};
const statements=[];
const db={prepare:sql=>{
 const first=async()=>{
  statements.push(sql);
  if(state.fail&&state.fail.test(sql))throw new Error('d1 failed');
  if(/schema_contract/.test(sql))return state.schema;
  if(/upstream_coordination/.test(sql))return state.mode;
  if(/upstream_cooldown/.test(sql))return state.cooldown;
  if(/watchlist_admission_pending/.test(sql))return state.due;
  return null;
 };
 return {first,bind:()=>({first})};
}};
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
 // the Worker calls the route with exactly three arguments: the fourth is a test seam no deployed caller supplies
 const worker=fs.readFileSync('src/worker.js','utf8');
 assert.ok(worker.includes("if(url.pathname==='/api/admin/letterboxd/reverse-verification')return await adminReverseVerificationRoute(request,env,url);"));
 assert.equal(worker.split('adminReverseVerificationRoute(').length-1,1,'one call site');
 const built=fs.existsSync('dist/server/index.js')?fs.readFileSync('dist/server/index.js','utf8'):'';
 if(built)assert.match(built,/const REVERSE_VERIFICATION_GRANT=null;/,'the built Worker carries the null grant');
}

// ===== 3. preview is read-only: SELECTs, no source request, and says why execution is refused =====
{
 const before=effects();
 const answer=await post(preview);
 assert.equal(answer.status,200,JSON.stringify(answer));
 assert.deepEqual([answer.body.executable,answer.body.refusal,answer.body.committed,answer.body.by],[false,'no_grant',false,'owner@example.test']);
 assert.deepEqual(answer.body.pins,{schemaVersion:67,upstreamMode:'enforce',cooldownUntil:null,watchlistDue:false,admission:null});
 assert.match(answer.body.pinDigest,/^P0\.[0-9a-f]{32}$/);
 assert.equal(statements.length-before.statements,4);
 assert.ok(statements.every(sql=>/^SELECT /.test(sql)),'SELECT only');
 assert.equal(world.calls.length,before.calls,'no source request');
 state.fail=/upstream_cooldown/;
 const broken=await post(preview);
 assert.deepEqual([broken.status,broken.body.unreadable,broken.body.pins],[200,['cooldown'],null]);
 state.fail=null;
}

// ===== 4. a grant never widens: scope and pins are re-checked before any request =====
const live=await REVERSE.readPhase0Pins(env);
const grant={phase:'phase1',ids:[...IDS],pinDigest:live.digest,expiresAt:new Date(Date.now()+3600000).toISOString()};
const coordinatorFor=()=>{
 const recorded=[];
 return {recorded,peek:async()=>({mode:'enforce',skip:false}),after:async(scope,answer)=>{recorded.push([scope,answer.status]);return null;},fetch:async()=>{throw new Error('unused');},guard:send=>send};
};
const seamFor=over=>({grant,fetchImpl,coordinator:coordinatorFor(),preflight:async()=>({ok:true}),yieldToWatchlist:async()=>false,sleep:async()=>{},...over});
{
 const refused=async(body,why,{set,seam}={})=>{
  if(set)Object.assign(state,set);
  const before=effects();
  const answer=await post(body,{seam:seamFor(seam)});
  Object.assign(state,{mode:{mode:'enforce'},cooldown:null,due:null,fail:null,schema:{version:67}});
  assert.deepEqual([answer.body.error,answer.body.reason,answer.body.committed],['execution_not_authorized',why,false],why+' '+JSON.stringify(answer.body));
  assert.equal(world.calls.length,before.calls,why+': no source request');
 };
 await refused({...run,ids:['27205','603']},'ids_not_authorized');
 await refused({...run,pinDigest:'P0.'+'b'.repeat(32)},'pin_mismatch');
 await refused({...run,pinDigest:live.digest},'pin_mismatch',{set:{schema:{version:68}}});
 await refused({...run,pinDigest:live.digest},'cooldown_not_enforced',{set:{mode:{mode:'observe'}}});
 await refused({...run,pinDigest:live.digest},'upstream_cooldown',{set:{cooldown:{until_at:Date.now()+600000}}});
 await refused({...run,pinDigest:live.digest},'yield_to_watchlist',{set:{due:{due:1}}});
 await refused({...run,pinDigest:live.digest},'pins_unreadable',{set:{fail:/watchlist_admission_pending/}});
 await refused({...run,pinDigest:live.digest},'grant_expired',{seam:{grant:{...grant,expiresAt:new Date(Date.now()-1000).toISOString()}}});
 await refused({...run,pinDigest:live.digest},'grant_invalid',{seam:{grant:{...grant,phase:'phase2'}}});
 await refused({...run,pinDigest:live.digest},'composition_incomplete',{seam:{coordinator:{}}});
}

// ===== 5. with a seam grant: read/classify only, spaced, one recording per signal =====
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
 assert.ok(statements.slice(before.statements).every(sql=>/^SELECT /.test(sql)),'no database write from the route or the composition');
 // a 429 on the first id: one cooldown recording, the rest halted, nothing sent afterwards
 world.statuses['27205']=429;
 const signalSeam=seamFor({});
 const sent=world.calls.length;
 const stopped=await post({...run,pinDigest:live.digest},{seam:signalSeam});
 delete world.statuses['27205'];
 assert.equal(stopped.status,200);
 assert.deepEqual(stopped.body.outcomes.map(o=>[o.tmdb,o.outcome,o.reason]),[['27205','classified','rate_limited'],['603','not_attempted','after_stop'],['128876','not_attempted','after_stop']]);
 assert.deepEqual(signalSeam.coordinator.recorded,[['letterboxd',429]],'the shared cooldown is recorded exactly once for one signal');
 assert.equal(world.calls.length-sent,1);
}

console.log('admin-reverse-verification-route: ok');
