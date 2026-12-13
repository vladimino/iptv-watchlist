// AIR-825 / ADR 0241 slice S4b, INACTIVE Admin composition, owner decision A (2026-12-09: Phase 1 is a bounded read/classify verification with NO persistent intent store): the route runs through its REAL production
// ports in the BUILT Worker bundle, over the REAL migration chain (a sqlite D1 stand-in), a fake R2 bucket and a fake network. Nothing is injected but the grant, the network and the sleeper: the admission marker is read by
// `LetterboxdAdmissionAuthority.readAdmissionAuthority` and the Ratings pipeline by `LetterboxdRatings.storageState` + `readRun`. Proved: a null grant refuses before any effect; the strict real readers refuse a moved, unknown,
// live, absent-versus-unavailable or malformed state before any request; a repeated or lost-response submission is read-only (never imports) and not blocked by a stored claim; accounting and the single cooldown recording.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {webcrypto} from 'node:crypto';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';

const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8'});
assert.equal(built.status,0,built.stderr);
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-reverse-ports-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
// the built Worker is one module without imports; expose the route and the composition namespace from a private copy
const bundlePath=path.join(root,'worker.mjs');
fs.writeFileSync(bundlePath,fs.readFileSync('dist/server/index.js','utf8')+'\nexport {adminReverseVerificationRoute,LetterboxdReverseVerification};\n');

const TEAM='https://probe-team.cloudflareaccess.com',AUD='b2'.repeat(32),MCP_AUD='a1'.repeat(32),SITE='https://iptv.example';
const RSA={name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'};
const signing=await webcrypto.subtle.generateKey(RSA,true,['sign','verify']);
const publicJwk={...await webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const REAL=fs.readFileSync('tests/fixtures/air-678-letterboxd-real-markup/movie-with-tmdb-id.html','utf8');
const headersOf=map=>({get:key=>map[String(key).toLowerCase()]??null});
const http=(status,body='',headers={})=>({status,ok:status<300,headers:headersOf(headers),body:null,async text(){return body;}});
const searchHtml=paths=>`<html><body>${paths.map(p=>`<div data-component-class="LazyPoster" data-item-name="x" data-item-link="${p}"></div>`).join('')}</body></html>`;

const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const migrations=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,migrations.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
sqlite(template,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;"
 +"INSERT OR REPLACE INTO upstream_coordination (id,mode,revision,updated_at) VALUES (1,'enforce',1,0);"
 +"INSERT OR REPLACE INTO letterboxd_sync_mode (id,mode,target,from_mode,epoch,drain,quarantine_reason,quarantined_at,changed_at,revision,write_id) VALUES (1,'cloudflare',NULL,NULL,1,NULL,NULL,NULL,'2026-12-01T00:00:00.000Z',1,'w1');");
let copies=0;
const fresh=()=>{const file=path.join(root,'u-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);return {file,db:d1Standin(file)};};

// ---- the fake network and the fake R2 bucket ----
const world={calls:[],statuses:{}};
const tmdbDoc=id=>http(200,JSON.stringify({id:Number(id),adult:false,video:false,title:'x'}));
const network=async url=>{
 url=String(url);
 if(url===TEAM+'/cdn-cgi/access/certs')return Response.json({keys:[publicJwk]});
 world.calls.push(url);
 const detail=/api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url);
 if(detail)return tmdbDoc(detail[1]);
 const search=/\/search\/tmdb%3A(\d+)\//.exec(url);
 if(search){world.current=search[1];if(world.statuses[search[1]])return http(world.statuses[search[1]],'');return http(200,search[1]==='128876'?searchHtml([]):searchHtml(['/film/toy-soldiers/']));}
 if(/letterboxd\.com\/film\/toy-soldiers\//.test(url))return http(200,REAL.replaceAll('10750',world.current));
 throw new Error('unexpected network '+url);
};
globalThis.fetch=network; // the Access certificate fetch of the Worker's own identity check
const RUN_KEY='letterboxd/ratings/run.json';
// the Ratings domain is the REAL D1-owned domain (marker d1/open): the documents are rows of `ratings_document` with the digest etag the real reader verifies; an Error entry is a corrupt (unreadable) document
const seedRatings=async(f,objects)=>{
 const rows=['UPDATE ratings_domain_authority SET mode=\'d1\',cutover=\'open\',generation=1 WHERE id=1;'];
 for(const [key,value] of Object.entries(objects)){
  const text=JSON.stringify(value instanceof Error?{}:value);
  const etag=value instanceof Error?'bad':Buffer.from(await webcrypto.subtle.digest('SHA-256',new TextEncoder().encode(text))).toString('hex');
  rows.push("INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('"+key+"',0,'"+text.replaceAll("'","''")+"','"+etag+"','2026-12-09T09:00:00.000Z');");
 }
 sqlite(f.file,rows.join('\n'));
};
const bucketFor=objects=>({reads:[],puts:0,async get(key){this.reads.push(key);const entry=objects[key];if(entry instanceof Error)throw entry;return entry===undefined?null:{etag:'e',async json(){return entry;}};},async put(){this.puts++;throw new Error('the composition never writes R2');}});
const SUPPORTED=()=>({'enrichment/removal-rating-lookups.json':{schemaVersion:2,films:{}},'letterboxd/diary/state.json':{schemaVersion:2,writer:{}}});
const T0='2026-12-09T09:00:00.000Z';
const terminal=(over={})=>({schemaVersion:1,runId:'r1',state:'finished',phase:'done',startedAt:T0,updatedAt:T0,lease:{step:null,expiresAt:null},...over});

const {adminReverseVerificationRoute:route,LetterboxdReverseVerification:V}=await import(pathToFileURL(bundlePath).href);
const encode=value=>Buffer.from(typeof value==='string'?value:JSON.stringify(value)).toString('base64url');
const now=Math.floor(Date.now()/1000);
const unsigned=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[AUD],email:'Owner@Example.test',exp:now+3000,iat:now,iss:TEAM,sub:'owner-identity'});
const token=unsigned+'.'+Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(unsigned))).toString('base64url');
const IDS=[...V.REVERSE_PHASE1_IDS];
async function post(f,body,{seam={},objects=SUPPORTED(),bucket}={}){
 if(!f.seeded){f.seeded=true;await seedRatings(f,objects);}
 const env={MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:MCP_AUD,ADMIN_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test',DB:f.db,BUCKET:bucket||bucketFor({}),TMDB_API_READ_ACCESS_TOKEN:'t'};
 const request=new Request(SITE+'/api/admin/letterboxd/reverse-verification',{method:'POST',headers:{Origin:SITE,'Content-Type':'application/json','X-IPTV-Admin-Action':'letterboxd_reverse_verification','Cf-Access-Jwt-Assertion':token},body:JSON.stringify(body)});
 const response=await route(request,env,new URL(request.url),{fetchImpl:network,sleep:async()=>{},...seam});
 return {status:response.status,body:await response.json(),env};
}
const preview={action:'preview',phase:'phase1',ids:IDS};
const run=digest=>({action:'run',phase:'phase1',ids:IDS,pinDigest:digest});
const grantOf=digest=>({phase:'phase1',ids:[...IDS],pinDigest:digest,expiresAt:'2099-01-01T00:00:00.000Z'});
const cooldownRows=f=>sqliteSync(['-json','-bail',f.file],{input:'SELECT scope FROM upstream_cooldown;',encoding:'utf8'}).stdout.trim();
const tmdbImports=()=>world.calls.filter(url=>/letterboxd\.com\/tmdb\//.test(url)).length;

// ===== 1. the delivered (null) grant refuses before any effect, through the real route =====
{
 assert.equal(V.REVERSE_VERIFICATION_GRANT,null);
 const f=fresh();const bucket=bucketFor({});world.calls.length=0;
 const answer=await post(f,run('P0.'+'a'.repeat(32)),{bucket});
 assert.deepEqual([answer.status,answer.body.error,answer.body.reason,answer.body.committed],[409,'execution_not_authorized','no_grant',false]);
 assert.deepEqual([world.calls.length,bucket.reads.length,bucket.puts],[0,0,0],'no request, no R2 read, no write');
}

// ===== 2. preview over the real ports: the real admission marker and the strict Ratings read =====
let digest;
{
 const f=fresh();const bucket=bucketFor({});world.calls.length=0;
 const answer=await post(f,preview,{bucket});
 assert.equal(answer.status,200,JSON.stringify(answer.body));
 assert.deepEqual(answer.body.unreadable,[]);
 assert.deepEqual([answer.body.pins.ratingsPipeline,answer.body.pins.admission.state,Number.isInteger(answer.body.pins.admission.generation)],['idle','r2',true],'the real ports on the real schema');
 assert.deepEqual([answer.body.executable,answer.body.refusal,world.calls.length,bucket.puts],[false,'no_grant',0,0]);
 digest=answer.body.pinDigest;
 assert.match(digest,/^P0\.[0-9a-f]{32}$/);
}

// ===== 3. refusals of a moved, unknown, live, unavailable or malformed state, before any request =====
{
 const refuse=async(name,reason,{sql,objects,bucket,status,noSeed}={})=>{
  const f=fresh();
  if(noSeed)f.seeded=true;
  if(sql)sqlite(f.file,sql);
  world.calls.length=0;
  const answer=await post(f,run(digest),{seam:{grant:grantOf(digest)},objects:objects||SUPPORTED(),bucket});
  assert.deepEqual([answer.body.error,answer.body.reason,answer.body.committed],['execution_not_authorized',reason,false],name+' '+JSON.stringify(answer.body));
  if(status)assert.equal(answer.status,status,name);
  assert.equal(world.calls.length,0,name+': no request');
 };
 await refuse('admission marker moved','pin_mismatch',{sql:"UPDATE letterboxd_admission_authority SET mode='closed',generation=generation+1 WHERE id=1;"});
 await refuse('admission marker table gone (partial schema)','pins_unreadable',{sql:'DROP TABLE letterboxd_admission_authority;',status:503});
 await refuse('running Ratings run','ratings_not_idle',{objects:{...SUPPORTED(),[RUN_KEY]:terminal({state:'running',phase:'diary',lease:{step:'s1',expiresAt:'2099-01-01T00:00:00.000Z'}})}});
 await refuse('running Ratings run without a lease','ratings_not_idle',{objects:{...SUPPORTED(),[RUN_KEY]:terminal({state:'running',phase:'diary'})}});
 await refuse('isolated Ratings run','ratings_not_idle',{objects:{...SUPPORTED(),[RUN_KEY]:terminal({state:'unknown',isolation:{since:T0,phase:'diary'}})}});
 await refuse('unsupported Ratings storage','ratings_not_idle',{objects:{'letterboxd/diary/state.json':{schemaVersion:1}}});
 await refuse('Ratings run read unavailable','pins_unreadable',{objects:{...SUPPORTED(),[RUN_KEY]:new Error('r2 down')},status:503});
 await refuse('present JSON null run document is not absent','pins_unreadable',{objects:{...SUPPORTED(),[RUN_KEY]:null},status:503});
 await refuse('unsupported run schema version','pins_unreadable',{objects:{...SUPPORTED(),[RUN_KEY]:terminal({schemaVersion:2})}});
 await refuse('Ratings authority held (readable)','ratings_not_idle',{sql:"UPDATE ratings_domain_authority SET mode='d1',cutover='held' WHERE id=1;",noSeed:true});
 await refuse('Ratings authority unavailable (partial domain tables) is unreadable, not blocked','pins_unreadable',{sql:'DROP TABLE ratings_view;',noSeed:true,status:503});
 await refuse('invalid run timestamp','pins_unreadable',{objects:{...SUPPORTED(),[RUN_KEY]:terminal({startedAt:'not a time'})}});
 await refuse('invalid lease step','pins_unreadable',{objects:{...SUPPORTED(),[RUN_KEY]:terminal({state:'running',lease:{step:7,expiresAt:'2099-01-01T00:00:00.000Z'}})}});
 await refuse('terminal run still holding a lease','pins_unreadable',{objects:{...SUPPORTED(),[RUN_KEY]:terminal({lease:{step:'s1',expiresAt:'2099-01-01T00:00:00.000Z'}})}});
 await refuse('unknown run state','pins_unreadable',{objects:{...SUPPORTED(),[RUN_KEY]:terminal({state:'weird'})}});
 await refuse('live sync slot','sync_busy',{sql:"INSERT INTO letterboxd_slot (slot_key,due_at,series,epoch,status,phase,budget_consecutive,budget_total,updated_at,revision,write_id,started_at) VALUES ('2026-12-09T0900','2026-12-09T09:00:00.000Z',0,1,'running','ratings',0,0,'2026-12-09T09:00:00.000Z',1,'w2','2026-12-09T09:00:00.000Z');"});
}

// ===== 4. a valid terminal run and an absent run both read idle; the run is read-only and bounded =====
for(const [name,runObject] of [['absent run record',undefined],['finished run',terminal()],['error run',terminal({state:'error',outcome:'failed',cause:'failed'})],['unknown (closed) run',terminal({state:'unknown',cause:'interrupted'})]]){
 const f=fresh();const bucket=bucketFor({});world.calls.length=0;
 const first=await post(f,run(digest),{seam:{grant:grantOf(digest)},bucket,objects:{...SUPPORTED(),...(runObject?{[RUN_KEY]:runObject}:{})}});
 assert.equal(first.status,200,name+' '+JSON.stringify(first.body));
 assert.deepEqual(first.body.outcomes.map(o=>[o.tmdb,o.outcome]),[['27205','classified'],['603','classified'],['128876','classified']],name);
 assert.equal(first.body.stopped,null,name);
 assert.equal(bucket.puts,0,name+': no R2 write');
 assert.equal(tmdbImports(),0,name+': Phase 1 cannot import');
 assert.deepEqual(first.body.requests.transport,{total:5,search:3,shortlink:0,film:2,tmdb_import:0,other:0},name+': honest per-invocation accounting');
 assert.equal(first.body.requests.preflight.total,2,name+': two TMDB movie-detail checks');
}

// ===== 5. no durable claim: a repeated or lost-response submission reads again, never imports, and records a signal once =====
{
 const f=fresh();const objects=SUPPORTED();
 // every write of the shared cooldown table is counted by a trigger: the single-recording claim is on writes, not on rows
 sqlite(f.file,"CREATE TABLE cooldown_writes (n INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL);CREATE TRIGGER cooldown_ins AFTER INSERT ON upstream_cooldown BEGIN INSERT INTO cooldown_writes (scope) VALUES (NEW.scope); END;CREATE TRIGGER cooldown_upd AFTER UPDATE ON upstream_cooldown BEGIN INSERT INTO cooldown_writes (scope) VALUES (NEW.scope); END;");
 const cooldownWrites=()=>JSON.parse(sqliteSync(['-json','-bail',f.file],{input:'SELECT scope, COUNT(*) AS n FROM cooldown_writes GROUP BY scope;',encoding:'utf8'}).stdout.trim()||'[]');
 const sentBefore=()=>world.calls.length;
 world.calls.length=0;
 const first=await post(f,run(digest),{seam:{grant:grantOf(digest)},objects});
 assert.equal(first.status,200);
 const afterFirst=sentBefore();
 // a lost response: the same submission again; nothing stored blocks it, it is the same bounded read
 const again=await post(f,run(digest),{seam:{grant:grantOf(digest)},objects});
 assert.equal(again.status,200,JSON.stringify(again.body));
 assert.equal(sentBefore()-afterFirst,afterFirst,'the repeat is the same bounded number of requests');
 assert.equal(tmdbImports(),0,'a repeat never imports');
 // a 429 is recorded ONCE in the shared cooldown and halts the rest; the next submission then yields to the cooldown
 world.statuses['27205']=429;world.calls.length=0;
 const limited=await post(f,run(digest),{seam:{grant:grantOf(digest)},objects});
 assert.equal(limited.status,200,JSON.stringify(limited.body));
 assert.equal(limited.body.stopped.tmdb,'27205');
 assert.equal((cooldownRows(f).match(/letterboxd/g)||[]).length,1,'one shared cooldown row for one signal');
 assert.deepEqual(cooldownWrites(),[{scope:'letterboxd',n:1}],'exactly one write of the shared cooldown for one signal (no update of the same row, no other scope)');
 assert.equal(world.calls.filter(url=>/search\/tmdb%3A/.test(url)).length,1,'the halt sends nothing after the signal');
 world.statuses={};
 const afterSignal=await post(f,run(digest),{seam:{grant:grantOf(digest)},objects});
 assert.notEqual(afterSignal.body.reason,undefined);
 assert.ok(['pin_mismatch','upstream_cooldown'].includes(afterSignal.body.reason),'a cooling source refuses before any request: '+afterSignal.body.reason);
}


// ===== 5. the AIR-825 search diagnostic over the REAL ports: its own grant, ONE physical GET of the exact search URL, no TMDB request =====
{
 assert.equal(V.REVERSE_SEARCH_DIAGNOSTIC_GRANT.expiresAt,'2026-12-13T10:45:00.000Z','the temporary envelope; the bare route here is called with seam grants')
 const diag=pin=>({action:'run',phase:'search_diagnostic',ids:['27205'],...(pin?{pinDigest:pin}:{})});
 const diagGrant={phase:'search_diagnostic',ids:['27205'],pinDigest:digest,expiresAt:'2099-01-01T00:00:00.000Z'};
 // delivered: refused before any effect, and a Phase 1 grant never authorizes it
 let f=fresh();const bucket=bucketFor({});world.calls.length=0;
 const none=await post(f,diag(digest),{bucket,seam:{grant:grantOf(digest),diagnosticGrant:null}});
 assert.deepEqual([none.status,none.body.reason,none.body.committed,world.calls.length,bucket.puts],[409,'no_grant',false,0,0]);
 const pv=await post(f,{...diag(digest),action:'preview'},{bucket,seam:{diagnosticGrant:null}});
 assert.deepEqual([pv.status,pv.body.executable,pv.body.refusal,pv.body.pinDigest===digest],[200,false,'no_grant',true],'the same live pins as Phase 1');
 // authorized by a (test) diagnostic grant bound to the live digest: exactly one request, the exact search URL, no TMDB host, no import, no film landing
 f=fresh();world.calls.length=0;
 const ran=await post(f,diag(digest),{seam:{diagnosticGrant:diagGrant}});
 assert.equal(ran.status,200,JSON.stringify(ran.body));
 assert.equal(ran.body.outcome,'captured');
 assert.deepEqual(world.calls,['https://letterboxd.com/search/tmdb%3A27205/'],'one physical request: no TMDB preflight, no known-landing read, no candidate follow');
 assert.deepEqual(ran.body.requests,{preflight:{total:0},transport:{total:1,search:1,shortlink:0,film:0,tmdb_import:0,other:0}});
 assert.equal(tmdbImports(),0);
 // a changed pin refuses (the same digest check as Phase 1)
 f=fresh();world.calls.length=0;
 const moved=await post(f,diag('P0.'+'e'.repeat(32)),{seam:{diagnosticGrant:diagGrant}});
 assert.deepEqual([moved.status,moved.body.reason,world.calls.length],[409,'pin_mismatch',0]);
}

console.log('admin-reverse-verification-real-ports: ok');
