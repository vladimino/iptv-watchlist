// AIR-412: the offline harness behind tests/get-write-audit.mjs. It runs the production bundle (the file `build.mjs` writes), not a vm re-assembly of sources,
// against an instrumented R2 bucket and an instrumented D1 (the sqlite stand-in with every migration applied), and reports every effect one request has:
//   r2        `put:key` / `delete:key` (a conditional put is a put), in order
//   d1        the write statements as `VERB table` (SELECT is a read and is not listed); a statement that is neither a read nor a recognised write is `UNCLASSIFIED ...`
//   d1Changed the database file changed although no write statement was seen (a writer the classifier missed)
//   fetches   outbound requests as `METHOD url`; a body or a method other than GET is reported as it is
//   background `waitUntil` calls; dispatches `DiscoveryContinuation` fetches; workflows `create()` calls on the three Workflow bindings
// Nothing here calls Cloudflare, TMDB or production. A scenario is a pair (database file, R2 snapshot) built once and copied for every request, so one probe
// never sees what the previous one wrote and a repeat of the same GET is a separate, equal probe.
import {holdNames,holdRead} from './on-hold-chain.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import {standins} from './local-standins.mjs';

export const TEAM='https://audit-team.cloudflareaccess.com',AUD='c3'.repeat(32),SITE='https://iptv.vladimino.workers.dev';
// AIR-648: the Access application and owner the Worker-side check of the internal Film aggregate route is configured with in the audit (the same `ADMIN_ACCESS_AUD` / `ADMIN_OWNER_EMAIL` the other owner routes read).
export const ADMIN_AUD='d4'.repeat(32),OWNER='owner@example.test';
const RSA={name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'};
const encode=value=>Buffer.from(typeof value==='string'?value:JSON.stringify(value)).toString('base64url');

export const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-get-audit-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{}});

// ---- the production bundle, built into a directory of this test's own ----
// `seeded` is the same bundle with a non-empty personal-ratings seed: the repository ships an empty seed ("replace it only in a private build"). A scenario with
// `seeded: true` runs against it so a GET that used to persist that seed still has a seed to overlay.
export async function loadBundle(){
 // `build.mjs` writes `dist` relative to its working directory: run it in a directory whose entries are links to the repository's, so the bundle is built from
 // the real sources into a `dist` of this test's own and no other test sees it change.
 const work=path.join(root,'build');fs.mkdirSync(work);
 for(const entry of fs.readdirSync('.'))if(!['dist','.git','node_modules','docs','tests','.claude'].includes(entry))fs.symlinkSync(path.resolve(entry),path.join(work,entry));
 const built=spawnSync(process.execPath,['build.mjs'],{cwd:work,encoding:'utf8'});
 if(built.status!==0)throw new Error('build failed: '+built.stderr);
 const out=path.join(work,'dist');
 const file=path.join(out,'server/index.js'),source=fs.readFileSync(file,'utf8');
 const marker='const INITIAL_PERSONAL_RATINGS={};';
 if(!source.includes(marker))throw new Error('the ratings seed is not an empty literal in the bundle any more; update the harness');
 const seededFile=path.join(out,'server/index.seeded.js');
 fs.writeFileSync(seededFile,source.replace(marker,'const INITIAL_PERSONAL_RATINGS={"w1":4};'));
 return {worker:(await import(pathToFileURL(file).href)).default,seeded:{worker:(await import(pathToFileURL(seededFile).href)).default},source};
}

// ---- classification of one D1 statement ----
export function d1Shape(sql){
 const text=String(sql).replace(/--[^\n]*\n/g,' ').replace(/\/\*[\s\S]*?\*\//g,' ').trim();
 const word=/^[A-Za-z]+/.exec(text)?.[0]?.toUpperCase();
 const name='([`"\\[]?[A-Za-z_][A-Za-z0-9_.]*[`"\\]]?)';
 const table=match=>String(match?.[1]??'?').replace(/[`"\[\]]/g,'');
 if(word==='SELECT'||word==='EXPLAIN')return null;
 if(word==='WITH'){
  const verb=/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.exec(text);
  if(!verb)return null;
  return d1Shape(text.slice(verb.index));
 }
 let match;
 if(word==='INSERT'||word==='REPLACE'){match=new RegExp('^(?:INSERT(?:\\s+OR\\s+\\w+)?|REPLACE)\\s+INTO\\s+'+name,'i').exec(text);return (word==='REPLACE'?'REPLACE':'INSERT')+' INTO '+table(match);}
 if(word==='UPDATE'){match=new RegExp('^UPDATE(?:\\s+OR\\s+\\w+)?\\s+'+name,'i').exec(text);return 'UPDATE '+table(match);}
 if(word==='DELETE'){match=new RegExp('^DELETE\\s+FROM\\s+'+name,'i').exec(text);return 'DELETE FROM '+table(match);}
 if(word==='CREATE'||word==='DROP'||word==='ALTER'){match=new RegExp('^(?:CREATE|DROP|ALTER)\\s+(?:TEMP\\s+|TEMPORARY\\s+|UNIQUE\\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?'+name,'i').exec(text);return word+' '+table(match);}
 return 'UNCLASSIFIED '+text.slice(0,60);
}

// The statement as the Worker wrote it: whitespace collapsed, every bound literal replaced by `?`, so the text is the same whatever ids a fixture holds.
export const normalizeSql=sql=>String(sql).replace(/'(?:[^']|'')*'/g,'?').replace(/\b\d+(?:\.\d+)?\b/g,'?').replace(/\s+/g,' ').trim().slice(0,260);

// ---- instrumented bindings ----
// AIR-648: `reads` records every ATTEMPT to read (get, head, list), recorded before the read runs, so a read the route catches and swallows is still seen; the route audit of the internal Film aggregate requires none.
class AuditBucket extends MemoryBucket{
 constructor(snapshot){super();this.writes=[];this.reads=[];for(const [key,item] of snapshot)this.objects.set(key,{text:item.text,customMetadata:{...item.customMetadata}});}
 async get(key){this.reads.push('get:'+key);return super.get(key);}
 async head(key){this.reads.push('head:'+key);return super.head(key);}
 async list(options){this.reads.push('list:'+(options?.prefix??''));return super.list(options);}
 async put(key,body,options){const result=await super.put(key,body,options);this.writes.push('put:'+key);return result;}
 async delete(key){this.writes.push('delete:'+key);return super.delete(key);}
}
const hashOf=file=>fs.existsSync(file)?crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex'):'none';

// ---- scenarios ----
const migrations=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const G='22222222-2222-4222-8222-222222222222',PAST=new Date(Date.now()-3600000).toISOString();
const film={id:'w1',tmdbId:'42',title:'Hot Film',original:'Hot Film',year:2020,runtime:100,genres:[],directors:[{id:'director/one',name:'One',original:'One'}],actors:[],shows:[]};
const programme=runId=>({runId,updatedAt:PAST,watchlistCount:1,films:[film],stats:{}});
const profile={version:1,profileHash:'p',updatedAt:PAST,profile:{}};
const r2Common=map=>{
 map.set('enrichment/profile/current.json',profile);
 map.set('enrichment/view-index.json',{w1:{actualRating:4}});
 map.set('metadata.json',{});map.set('titles.json',{});map.set('people.json',{});
};
// pending work a GET could be tempted to settle: an undelivered stop event, a run whose lease expired, a runner lease that expired
const expiredRun={runId:'run-expired',status:'running',createdAt:PAST,diagnosticStartedAt:PAST,leaseAcquiredAt:PAST,lastHeartbeatAt:PAST,batchSize:1,selectedIds:[],results:{},failures:{}};
const r2Pending=map=>{
 map.set('enrichment/stop-events/run-stopped.json',{event:{id:'stop-run-stopped',type:'enrichment',runId:'run-stopped',reason:'quota',at:PAST},delivered:false});
 map.set('enrichment/run-diagnostics/run-expired.json',{runId:'run-expired',state:'running',startedAt:PAST,leaseAcquiredAt:PAST,leaseExpiredAt:PAST});
 map.set('enrichment/runs/run-expired.json',expiredRun);
 map.set('enrichment/latest-run.json',expiredRun);
 map.set('enrichment/runner-lease.json',{runId:'run-expired',owner:'t',acquiredAt:PAST,heartbeatAt:PAST,expiresAt:Date.now()-3600000});
 map.set('epg/resolver-lease.json',{runId:'resolver',owner:'t',acquiredAt:PAST,expiresAt:PAST});
};
// Publishing records the generation in D1 and leaves the R2 compatibility mirrors to the repair: `current` runs it, `missing` and `stale` do not.
async function publishInto(db,bucket,{mirrors}){
 const result=await PublishedEpg.publishGeneration({DB:db,BUCKET:bucket},{programmeRunId:G,phase:'published',expectedProgrammeRunId:null,programme:programme(G),watchlist:{updatedAt:PAST,films:[film]}},{now:Date.now()});
 if(!result.pointed)throw new Error('the D1 generation was not published');
 if(mirrors==='current')await PublishedEpg.repairMirrors({DB:db,BUCKET:bucket});
}

// A scenario: `r2` seeds the R2 snapshot, `d1` says what D1 holds. `label` is what the baseline and the evidence call it.
export const SCENARIOS={
 'r2':{label:'R2 authority, healthy',d1:null,seed:map=>{r2Common(map);r2Published(map);}},
 'r2-pending':{label:'R2 authority, undelivered stop event, expired run lease and expired leases, personal-ratings seed not yet merged',d1:null,seeded:true,seed:map=>{r2Common(map);r2Published(map);r2Pending(map);map.set('enrichment/view-index.json',{});}},
 'empty':{label:'R2 authority, nothing seeded (missing seed)',d1:null,seed:()=>{}},
 'd1':{label:'D1 published EPG/discovery/owner-review authority, mirrors current',d1:{mirrors:'current'},seed:map=>{r2Common(map);}},
 'd1-mirror-missing':{label:'D1 authority, R2 compatibility mirrors missing (pending repair)',d1:{mirrors:'missing'},seed:map=>{r2Common(map);}},
 'd1-mirror-stale':{label:'D1 authority, R2 compatibility mirrors from an older generation',d1:{mirrors:'stale'},seed:map=>{r2Common(map);map.set('epg/published-generation.json',{phase:'published',programmeRunId:'11111111-1111-4111-8111-aaaaaaaaaaaa'});map.set('programme.json',programme('old'));}},
 'd1-held':{label:'D1 published EPG cutover held (fence)',d1:{mirrors:'current',held:true},seed:map=>{r2Common(map);}},
 'd1-pending':{label:'D1 authority with pending work: undelivered event, expired leases, interrupted run, personal-ratings seed not yet merged',d1:{mirrors:'current'},seeded:true,seed:map=>{r2Common(map);r2Pending(map);map.set('enrichment/view-index.json',{});}},
};
function r2Published(map){
 map.set('programme.json',programme('run-1'));map.set('epg/published-generation.json',{phase:'published',programmeRunId:'run-1'});
 map.set('epg/generations/run-1/programme.json',programme('run-1'));map.set('watchlist.json',{updatedAt:PAST,films:[film]});
 map.set('sync.json',{runId:'run-1',stage:'complete',updatedAt:PAST});
}

let scenarioCount=0;
// AIR-770: `{hold:true}` builds the historical chain with the on-hold Watchlist handoff/ack and repair files (tests of those dormant features only).
export async function buildScenario(name,{hold=false}={}){
 const spec=SCENARIOS[name];if(!spec)throw new Error('unknown scenario '+name);
 const dir=path.join(root,'s'+(scenarioCount++));fs.mkdirSync(dir);
 const dbFile=path.join(dir,'template.sqlite'),snapshot=new Map();
 const seeded=new Map();spec.seed(seeded);
 const db=d1Standin(dbFile);
 for(const migration of hold?holdNames():migrations)db.sql(hold?holdRead(migration):fs.readFileSync('migrations/'+migration,'utf8'));
 // ADR 0162: a ratings marker that is not d1/open is refused. These scenarios audit the published EPG, Discovery and owner-review reads,
 // so the ratings domain is not installed (its local stand-in: no tables, RATINGS_DB_REQUIRED unset) and keeps the R2 view index.
 db.sql('DROP TABLE ratings_view;DROP TABLE ratings_document;DROP TABLE ratings_domain_cas;DROP TABLE ratings_domain_authority;');
 // The prediction domain is served from D1, as in production (a marker in mode r2 is refused).
 db.sql("UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 if(spec.d1){
  db.sql("UPDATE published_epg_authority SET mode='d1' WHERE id=1");
  db.sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
  db.sql("UPDATE owner_review_authority SET mode='d1' WHERE id=1");
  const scratch=new MemoryBucket();
  await publishInto(db,scratch,{mirrors:spec.d1.mirrors==='current'?'current':'none'});
  // What publishing wrote to the scratch bucket is the R2 side of a healthy D1 authority; the other scenarios start without it.
  if(spec.d1.mirrors==='current')for(const [key,item] of scratch.objects)snapshot.set(key,item);
  if(spec.d1.held)db.sql("UPDATE published_epg_authority SET cutover='held' WHERE id=1");
 }
 for(const [key,value] of seeded)snapshot.set(key,{text:JSON.stringify(value),customMetadata:{}});
 // The sqlite session keeps the template open; copy the file only after a checkpoint-free read made sure nothing is pending.
 db.sql('SELECT 1');
 return {name,spec,dbFile,snapshot};
}

// ---- AIR-648: the seeded canonical Film world ----
// The generic scenarios above leave the Film/Person authority on R2 and hold no canonical Film, so a request for the Film aggregate can only answer its `503 unavailable`. This world is D1 with the Film/Person
// marker open on a verified baseline (the marker sequence the real authority accepts), every other domain the aggregate reads at its served state, and a handful of canonical Films that make every route-level
// verdict reachable: found (`tmdb_5`, `l5`), redirected (`film:old:5`), absent (`tmdb_404`), conflict (`tmdb_7`, a trusted owner and a conflicting claim), unverified (`tmdb_9`, an untrusted claim only), retired (`tmdb_8`).
// `open:false` is the same chain with nothing installed (the production state before the authority opens): every identity is `503 unavailable`. R2 is empty in both: the route must not read it.
const FILM_AT='2026-11-25T10:00:00.000Z',FILM_RUN='run-1';
const FILM_WORLD_OPEN=[
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1","UPDATE film_person_baseline SET state='verified' WHERE id=1",
 "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1","UPDATE prediction_domain_authority SET mode='d1' WHERE id=1",
 "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${FILM_RUN}','published','${FILM_AT}','${'a'.repeat(64)}','${FILM_AT}')`,
 `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${FILM_RUN}',generation=1 WHERE id=1`,
 "UPDATE watchlist_authority SET mode='d1' WHERE id=1",
];
const filmRow=(id,claims=[],{revised=true}={})=>[`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${FILM_AT}')`,...(revised?[`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${id}',1,'${FILM_AT}')`]:[]),
 ...claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','${scheme}','${value}',${trusted},${conflicting})`)];
export async function buildFilmWorld({open=true}={}){
 const dir=path.join(root,'s'+(scenarioCount++));fs.mkdirSync(dir);
 const dbFile=path.join(dir,'template.sqlite'),db=d1Standin(dbFile);
 for(const migration of migrations)db.sql(fs.readFileSync('migrations/'+migration,'utf8'));
 if(open){
  const statements=[...FILM_WORLD_OPEN,
   ...filmRow('film:tmdb:5',[['tmdb','5'],['letterboxd','l5']]),
   ...filmRow('film:old:5'),`INSERT INTO film_redirect VALUES ('film:old:5','film:tmdb:5','${FILM_AT}')`,
   ...filmRow('film:tmdb:7a',[['tmdb','7']]),...filmRow('film:tmdb:7b',[['tmdb','7',1,1]]),
   ...filmRow('film:tmdb:9',[['tmdb','9',0]]),...filmRow('film:tmdb:8'),
   // Historical shape: Films with no canonical_revision row (implicit revision 0).
   ...filmRow('film:tmdb:50',[['tmdb','50'],['letterboxd','l50']],{revised:false}),
   ...filmRow('film:old:51',[],{revised:false}),...filmRow('film:tmdb:51',[['tmdb','51']],{revised:false}),`INSERT INTO film_redirect VALUES ('film:old:51','film:tmdb:51','${FILM_AT}')`,
   ...filmRow('film:tmdb:70a',[['tmdb','70']],{revised:false}),...filmRow('film:tmdb:70b',[['tmdb','70',1,1]],{revised:false}),
   ...filmRow('film:tmdb:90',[['tmdb','90',0]],{revised:false}),
   `INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r0','film:tmdb:8','retire','l8','8','80','{}','${JSON.stringify({by:'owner',at:FILM_AT,source:'synthetic'})}','owner_request','{}','${FILM_AT}')`,
  ];
  for(const statement of statements)db.sql(statement);
 }
 db.sql('SELECT 1');
 return {name:open?'film-world':'film-world-closed',spec:{label:open?'seeded canonical Film world, Film/Person d1/open on a verified baseline':'migrations only, Film/Person authority not open',d1:{mirrors:'none'},seeded:false},dbFile,snapshot:new Map()};
}

// ---- one request ----
let probeCount=0;
export function Probe(bundle){
 const certs={keys:[]};let jwtPromise=null;
 const ready=(async()=>{
  const signing=await webcrypto.subtle.generateKey(RSA,true,['sign','verify']);
  certs.keys.push({...await webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'});
  const sign=async(claims,kid='kid-1')=>{
   const input=encode({alg:'RS256',kid,typ:'JWT'})+'.'+encode(claims);
   const signature=await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input));
   return input+'.'+Buffer.from(signature).toString('base64url');
  };
  const now=Math.floor(Date.now()/1000);
  return {sign,mcp:await sign({aud:[AUD],email:OWNER,exp:now+36000,iat:now,nbf:now,iss:TEAM,sub:'owner-identity',type:'app'})};
 })();
 const jwt=async()=>(await (jwtPromise??=ready)).mcp;
 // A signed Access assertion of the audit's own key; `claims` override the owner defaults (an expired `exp`, another `aud`, another `email`, a missing field with `undefined`).
 const token=async(claims={})=>{const {sign}=await (jwtPromise??=ready);const now=Math.floor(Date.now()/1000);return sign(Object.fromEntries(Object.entries({aud:[ADMIN_AUD],email:OWNER,exp:now+36000,iat:now,nbf:now,iss:TEAM,sub:'owner-identity',type:'app',...claims}).filter(([,value])=>value!==undefined)));};
 const realFetch=globalThis.fetch;
 // One recorder for the whole run: every outbound request of every probe goes through it. Access signing keys are the MCP's own read and are not an effect.
 let current=null;
 globalThis.fetch=async(input,init)=>{
  const url=String(input instanceof Request?input.url:input),method=(input instanceof Request?input.method:init?.method)||'GET';
  // The Access signing keys are the one outbound read of the Worker-side JWT check (auth only, no domain data): counted apart (`authFetches`), never a domain effect.
  // Only a plain GET without a body to exactly this URL is the verifier's read; any other method or a body to the same URL is a domain-visible request and falls through to the recorder (AIR-648 review).
  if(url===TEAM+'/cdn-cgi/access/certs'&&method==='GET'&&!(init?.body||input?.body)){if(current)current.authFetches++;return Response.json(certs);}
  if(current)current.fetches.push((init?.body||input?.body?method+'+body':method)+' '+url.replace(/\?.*$/,''));
  if(url.startsWith('https://api.themoviedb.org/3/movie/11'))return new Response('{"id":11}');
  return new Response('unexpected',{status:599});
 };
 const restore=()=>{globalThis.fetch=realFetch;};
 return {
  restore,jwt,token,
  // `request` is a Request or [path, init]. Returns {status, ...effects}.
  // `handler` (AIR-648) replaces the Worker's dispatch with one handler of the bundle (a route that is not registered yet): same instrumented env, same effects, same classification.
  async run(scenario,request,{mcp=null,handler=null,env:extraEnv=null,headers=null}={}){
   // AIR-418: a probe that wrote nothing to D1 left its copy exactly as the template (no write statement seen and the file hash unchanged), so the next probe of
   // the same scenario uses that copy, and its sqlite process, again. Any D1 write, classified or not, retires the copy: the next probe starts from a new one.
   let live=scenario.live;
   if(!live){const fresh=path.join(root,'p'+(probeCount++)+'.sqlite');fs.copyFileSync(scenario.dbFile,fresh);live=scenario.live={file:fresh,hash:hashOf(fresh)};}
   const file=live.file,before=live.hash;
   const effects={r2:[],r2Reads:[],d1:[],statements:[],texts:[],queries:0,dimensionReads:[],fetches:[],authFetches:0,background:0,dispatches:0,workflows:0,status:0};
   const bucket=new AuditBucket(scenario.snapshot);
   const db=d1Standin(file,{onQuery:async text=>{effects.queries++;effects.texts.push(String(text));if(/film_dimension/i.test(text))effects.dimensionReads.push(String(text));const shape=d1Shape(text);if(shape){effects.d1.push(shape);effects.statements.push(normalizeSql(text));}},onBatch:async statements=>{for(const item of statements){effects.queries++;effects.texts.push(String(item.text));if(/film_dimension/i.test(item.text))effects.dimensionReads.push(String(item.text));const shape=d1Shape(item.text);if(shape){effects.d1.push(shape);effects.statements.push(normalizeSql(item.text));}}}});
   const stub={create:async()=>{effects.workflows++;return {id:'x'};},get:async()=>{effects.workflows++;return {status:async()=>({status:'running'})};}};
   const env={BUCKET:bucket,TMDB_API_READ_ACCESS_TOKEN:'test',EPG_XML_URL:'https://epg.test/guide.xml',LETTERBOXD_USERNAME:'tester',MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,DISCOVERY_WORKFLOW:stub,EPG_WORKFLOW:stub,PRODUCER_WORKFLOW:stub};
   if(scenario.spec.d1){env.DB=db;env.EPG_CHECKPOINT_DB_OPTIONAL='standin';}
   else Object.assign(env,standins());
   if(extraEnv)Object.assign(env,extraEnv);
   const execution={waitUntil:()=>{effects.background++;},exports:{DiscoveryContinuation:{fetch:async()=>{effects.dispatches++;return new Response('{}');}}}};
   current=effects;
   // The Worker logs a route error with console.error; the audit reads it as `routeErrors` and keeps the test output clean.
   const logged=console.error;effects.routeErrors=0;console.error=(...args)=>{if(String(args[0]).includes('route_error'))effects.routeErrors++;};
   let response;
   try{
    if(mcp){
     response=await (scenario.spec.seeded?(this.target||bundle).seeded.worker:(this.target||bundle).worker).fetch(new Request(SITE+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':await jwt()},body:JSON.stringify({jsonrpc:'2.0',id:1,method:mcp.method||'tools/call',...(mcp.method?{}:{params:{name:mcp.name,arguments:mcp.arguments||{}}})})}),env,execution);
    }else{
     const [pathname,init]=Array.isArray(request)?request:[request,{}];
     const target=new Request(SITE+pathname,{method:'GET',...init,...(headers?{headers:{...(init?.headers||{}),...headers}}:{})});
     response=handler?await handler(target,env,execution):await (scenario.spec.seeded?(this.target||bundle).seeded.worker:(this.target||bundle).worker).fetch(target,env,execution);
    }
    effects.status=response.status;effects.headers=Object.fromEntries(response.headers);
    try{effects.body=await response.clone().text();}catch{}
   }catch(error){effects.status=599;effects.error=String(error?.message||error).slice(0,120);}
   finally{current=null;console.error=logged;}
   effects.r2=bucket.writes;effects.r2Reads=bucket.reads;
   const after=hashOf(file);
   effects.d1Changed=effects.d1.length===0&&after!==before;
   if(effects.d1.length||after!==before){scenario.live=null;for(const suffix of ['','-journal','-wal','-shm'])try{fs.rmSync(file+suffix,{force:true});}catch{}}
   return effects;
  },
 };
}
// Reverse-timestamp prefixes of journal keys come from the clock of the run, so a key is compared without it.
const stable=key=>key.replace(/\/\d{10,16}-/g,'/<ts>-');
export const effectsOf=result=>[...result.r2.map(stable),...result.d1.map(shape=>'d1:'+shape),...result.fetches.map(item=>'fetch:'+item),...(result.background?['background:'+result.background]:[]),...(result.dispatches?['dispatch:'+result.dispatches]:[]),...(result.workflows?['workflow:'+result.workflows]:[]),...(result.d1Changed?['d1:UNREPORTED_FILE_CHANGE']:[])];
