// AIR-825 / ADR 0241 slice S4b, INACTIVE Admin composition: the REAL composition through the ACTUAL route, on the REAL migration chain (a sqlite D1 stand-in), with only the NETWORK faked. Nothing here sends a request:
// the fake network records every URL and answers from fixtures. Proved: the real preflight (the real identity bridge read and the real TMDB movie-detail port, under the real shared-cooldown coordinator) runs for the
// two positive ids with split accounting on success and on a stop; a dependency that resumes AFTER the latched composition deadline cannot send (preflight gate and transport gate) and the run stops with a typed
// stop; the initial pin read and the intent claim are bounded by the same deadline. The recognizer stays disabled and no write other than the shared cooldown row is possible.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {scoped,scopedReplacing} from '../scripts/bundle-scope.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as REVERSE from '../src/letterboxd-reverse-verification.js';
import * as COOLDOWN from '../src/upstream-cooldown.js';
import * as CanonicalCatalogReader from '../src/canonical-catalog-reader.js';

const TEAM='https://probe-team.cloudflareaccess.com',AUD='b2'.repeat(32),MCP_AUD='a1'.repeat(32),SITE='https://iptv.example';
const RSA={name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'};
const signing=await webcrypto.subtle.generateKey(RSA,true,['sign','verify']);
const publicJwk={...await webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const REAL=fs.readFileSync('tests/fixtures/air-678-letterboxd-real-markup/movie-with-tmdb-id.html','utf8');
const headersOf=map=>({get:key=>map[String(key).toLowerCase()]??null});
const http=(status,body='',headers={})=>({status,ok:status<300,headers:headersOf(headers),body:null,async text(){return body;}});
const searchHtml=paths=>`<html><body>${paths.map(p=>`<div data-component-class="LazyPoster" data-item-name="x" data-item-link="${p}"></div>`).join('')}</body></html>`;

// ---- the real schema: every migration, the Film/Person and Watchlist authorities open, the coordinator enforcing, the Letterboxd Sync on cloudflare ----
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-reverse-real-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const migrations=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,migrations.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;"
 +"INSERT OR REPLACE INTO upstream_coordination (id,mode,revision,updated_at) VALUES (1,'enforce',1,0);"
 +"INSERT OR REPLACE INTO letterboxd_sync_mode (id,mode,target,from_mode,epoch,drain,quarantine_reason,quarantined_at,changed_at,revision,write_id) VALUES (1,'cloudflare',NULL,NULL,1,NULL,NULL,NULL,'2026-12-01T00:00:00.000Z',1,'w1');";
sqlite(template,OPEN);
let copies=0;
const fresh=()=>{const file=path.join(root,'u-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);return {file,db:d1Standin(file)};};

// ---- the fake network: every URL is recorded; TMDB movie documents and Letterboxd pages answer from fixtures ----
const world={calls:[],tmdb:{},delay:{}};
const network=async url=>{
 url=String(url);
 if(url===TEAM+'/cdn-cgi/access/certs')return Response.json({keys:[publicJwk]});
 world.calls.push(url);
 const detail=/api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url);
 if(detail){const answer=world.tmdb[detail[1]];if(!answer)throw new Error('no TMDB fixture '+url);return typeof answer==='function'?answer():answer;}
 const search=/\/search\/tmdb%3A(\d+)\//.exec(url);
 if(search){world.current=search[1];return http(200,search[1]==='128876'?searchHtml([]):searchHtml(['/film/toy-soldiers/']));}
 if(/letterboxd\.com\/film\/toy-soldiers\//.test(url))return http(200,REAL.replaceAll('10750',world.current));
 throw new Error('unexpected network '+url);
};
const tmdbDoc=id=>http(200,JSON.stringify({id:Number(id),adult:false,video:false,title:'x'}));
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
const adminError=(code,status)=>json({error:code},status);
const context=vm.createContext({Response,Request,Headers,URL,Date,Map,Set,JSON,Object,Number,Promise,TextEncoder,TextDecoder,Uint8Array,AbortSignal,atob,crypto:webcrypto,structuredClone,setTimeout,clearTimeout,fetch:network,console:{...console,log:()=>{}},json,adminError,ISSUE_CODES:[],LetterboxdReverseVerification:REVERSE,UpstreamCooldown:COOLDOWN,CanonicalCatalogReader});
vm.runInContext(fs.readFileSync('src/mcp.js','utf8'),context);
for(const file of ['src/domain/tmdb-tv-identity.js','src/sources.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace(/^export default/m,'globalThis.x='),context);
vm.runInContext(scoped('src/letterboxd-match.js','LetterboxdMatch')+'\n'+scopedReplacing('src/letterboxd-identity.js','LetterboxdIdentity','const normTitle=LetterboxdMatch.normTitle;\n')+'\n'+scoped('src/domain/letterboxd-rated-admission.js','LetterboxdRatedAdmission')+'\n'+scoped('src/domain/letterboxd-import-registry.js','LetterboxdImportRegistry'),context);
for(const file of ['src/letterboxd-rated-candidates.js','src/admin/identity-owner-action.js','src/admin/letterboxd-reverse-verification.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);
const route=vm.runInContext('adminReverseVerificationRoute',context);
const encode=value=>Buffer.from(typeof value==='string'?value:JSON.stringify(value)).toString('base64url');
async function jwt(){
 const now=Math.floor(Date.now()/1000);
 const input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[AUD],email:'Owner@Example.test',exp:now+300,iat:now,iss:TEAM,sub:'owner-identity'});
 return input+'.'+Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input))).toString('base64url');
}
const token=await jwt();
const IDS=[...REVERSE.REVERSE_PHASE1_IDS];
const ADMISSION=async()=>({state:'d1',generation:2});
const RATINGS=async()=>({pipeline:REVERSE.strictRatingsPipeline({storage:{supported:true,authority:'open'},run:null})});
const GRANT_EXPIRY='2099-01-01T00:00:00.000Z';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function post(f,body,seamOver={}){
 const env={MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:MCP_AUD,ADMIN_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test',DB:f.db,TMDB_API_READ_ACCESS_TOKEN:'t'};
 const request=new Request(SITE+'/api/admin/letterboxd/reverse-verification',{method:'POST',headers:{Origin:SITE,'Content-Type':'application/json','X-IPTV-Admin-Action':'letterboxd_reverse_verification','Cf-Access-Jwt-Assertion':token},body:JSON.stringify(body)});
 const seam={readAdmission:ADMISSION,readRatings:RATINGS,fetchImpl:network,sleep:async()=>{},...seamOver};
 const response=await route(request,env,new URL(request.url),seam);
 return {status:response.status,body:await response.json()};
}
const run=digest=>({action:'run',phase:'phase1',ids:IDS,pinDigest:digest});
const intentFor=()=>{const claims=new Set();return {claims,claim:async key=>{if(claims.has(key))return {claimed:false};claims.add(key);return {claimed:true};}};};
// the digest of the live pins of this fixture, read with the REAL SELECTs through the stand-in
async function grantFor(f){
 const read=await REVERSE.readPhase0Pins({DB:f.db},{readAdmission:ADMISSION,readRatings:RATINGS});
 assert.equal(read.ok,true,JSON.stringify(read));
 return {read,grant:{phase:'phase1',ids:[...IDS],pinDigest:read.digest,expiresAt:GRANT_EXPIRY}};
}
const cooldownRows=f=>sqliteSync(['-json','-bail',f.file],{input:'SELECT scope FROM upstream_cooldown;',encoding:'utf8'}).stdout.trim();

// ===== 1. success: the real preflight reads the identity bridge and the TMDB detail for the two positive ids, accounting is split =====
{
 const f=fresh();const {read,grant}=await grantFor(f);
 assert.deepEqual([read.pins.syncMode,read.pins.watchlistAuthority.mode,read.pins.watchlistAuthority.writes,read.pins.ratingsPipeline],['cloudflare','d1','open','idle'],'the real schema yields a healthy, owned, idle world');
 world.calls.length=0;world.tmdb={27205:tmdbDoc(27205),603:tmdbDoc(603)};
 const answer=await post(f,run(grant.pinDigest),{grant,intent:intentFor()});
 assert.equal(answer.status,200,JSON.stringify(answer.body));
 assert.deepEqual(answer.body.outcomes.map(o=>[o.tmdb,o.outcome,o.state]),[['27205','classified','verified'],['603','classified','verified'],['128876','classified','unresolved']]);
 assert.deepEqual(answer.body.requests.preflight,{total:2},'the two positive TMDB detail reads, split from the transport');
 assert.equal(answer.body.requests.transport.total,5);
 assert.equal(answer.body.outcomes[0].requests.preflight.total,1);
 assert.equal(answer.body.outcomes[2].requests.preflight.total,0,'the control has no preflight');
 const tmdbCalls=world.calls.filter(url=>/themoviedb/.test(url));
 assert.equal(tmdbCalls.length,2);
 assert.ok(world.calls.indexOf(tmdbCalls[0])<world.calls.findIndex(url=>/search\/tmdb%3A27205/.test(url)),'the preflight precedes the transport read of the same id');
 assert.equal(world.calls.filter(url=>url.includes('/tmdb/')).length,0,'no /tmdb/ request: Phase 1 cannot import');
 assert.equal(cooldownRows(f),'','no shared-cooldown row without a signal');
}

// ===== 2. a TMDB stop halts the run at the preflight, accounted, with no Letterboxd request =====
{
 const f=fresh();const {grant}=await grantFor(f);
 world.calls.length=0;world.tmdb={27205:()=>http(429,'')};
 const answer=await post(f,run(grant.pinDigest),{grant,intent:intentFor()});
 assert.equal(answer.status,200,JSON.stringify(answer.body));
 assert.match(answer.body.stopped.reason,/^preflight_/);
 assert.equal(answer.body.requests.preflight.total,1,'the stopping TMDB read is counted');
 assert.equal(answer.body.requests.transport.total,0);
 assert.equal(world.calls.filter(url=>/letterboxd/.test(url)).length,0,'nothing is sent to Letterboxd after a preflight stop');
 assert.deepEqual(answer.body.outcomes.map(o=>o.outcome),['not_attempted','not_attempted','not_attempted']);
}

// ===== 3. a dependency that resumes AFTER the latched deadline cannot send: the preflight gate and the transport gate =====
{
 const lateCoordinator=(only)=>{
  const real=COOLDOWN.createCoordinator;
  return env=>{
   const inner=real(env,{caller:'reverse-verification'});
   return {...inner,guard:send=>{const guarded=inner.guard(send);return async(url,init)=>{if(only.test(String(url)))await wait(400);return guarded(url,init);};}};
  };
 };
 for(const [name,only] of [['preflight gate',/themoviedb/],['transport gate',/letterboxd\.com/]]){
  const f=fresh();const {grant}=await grantFor(f);
  world.calls.length=0;world.tmdb={27205:tmdbDoc(27205),603:tmdbDoc(603)};
  const env={DB:f.db};
  const answer=await post(f,run(grant.pinDigest),{grant,intent:intentFor(),totalMs:150,coordinator:lateCoordinator(only)(env)});
  await wait(700); // the late dependencies have resumed by now
  assert.equal(answer.status,200,name+' '+JSON.stringify(answer.body));
  assert.equal(answer.body.stopped.reason,'composition_deadline_exceeded',name);
  assert.equal(world.calls.filter(url=>only.test(url)).length,0,name+': the resumed dependency sent nothing after the deadline');
 }
}

// ===== 4. the initial pin read and the intent claim are bounded by the same deadline =====
{
 const f=fresh();const {grant}=await grantFor(f);
 world.calls.length=0;
 const slowClaim=await post(f,run(grant.pinDigest),{grant,totalMs:60,intent:{claim:async()=>{await wait(300);return {claimed:true};}}});
 assert.deepEqual([slowClaim.status,slowClaim.body.reason,slowClaim.body.committed],[503,'composition_deadline_exceeded',false]);
 const slowPins=await post(f,run(grant.pinDigest),{grant,totalMs:60,intent:intentFor(),readAdmission:async()=>{await wait(300);return {state:'d1',generation:2};}});
 assert.deepEqual([slowPins.status,slowPins.body.reason,slowPins.body.committed],[503,'composition_deadline_exceeded',false]);
 await wait(500);
 assert.equal(world.calls.length,0,'no request after an expired initial read or claim');
}

// ===== 5. the real schema refuses unowned or busy worlds before any request =====
{
 const refuse=async(sql,reason)=>{
  const f=fresh();const {grant}=await grantFor(f);
  sqlite(f.file,sql);
  world.calls.length=0;
  const answer=await post(f,run(grant.pinDigest),{grant,intent:intentFor()});
  assert.deepEqual([answer.body.error,answer.body.reason,answer.body.committed],['execution_not_authorized',reason,false],reason+' '+JSON.stringify(answer.body));
  assert.equal(world.calls.length,0,reason+': no request');
 };
 await refuse("UPDATE letterboxd_sync_mode SET mode='external' WHERE id=1;",'sync_not_cloudflare');
 await refuse("DELETE FROM letterboxd_sync_mode WHERE id=1;",'sync_not_cloudflare');
}

console.log('admin-reverse-verification-real-composition: ok');
