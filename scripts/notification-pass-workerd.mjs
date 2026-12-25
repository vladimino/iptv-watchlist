// AIR-1071: one Notification Center reconcile pass (ADR 0291) in local workerd over synthetic, production-sized data built on the real migration chain.
// Local only (wrangler dev --local, a fresh local D1): no production binding, credential or route. Sizes are the aggregate production counts of the dated evidence.
//   npm run build && node scripts/notification-pass-workerd.mjs [--scenario baseline|repeat|publication|person] [--port 8797] [--inspector 9237]
// `person` (AIR-1136): the step a subscribe runs in `ctx.waitUntil` for one Person with 30 credited window Films, after a completed baseline.
// `--fixture-out FILE` only writes the fixture (and FILE.publication.sql, the next publication, for heap-capped Node runs) and exits.
// Prints one JSON line: the pass outcome, wall time, sampled heap, CPU time of the profile, D1 statements / rows read / rows written.
// It runs the built Worker bundle's own reconciling step, so the heap includes the module baseline the hourly tick shares. Local workerd enforces no memory limit; sampled heap is a floor.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {migratedCopy} from '../tests/schema-template.mjs';

const arg=(name,fallback)=>{const i=process.argv.indexOf('--'+name);return i>0?process.argv[i+1]:fallback;};
const repo=path.resolve(path.dirname(new URL(import.meta.url).pathname),'..');
const scenario=arg('scenario','baseline'),port=Number(arg('port',8797)),inspector=Number(arg('inspector',9237));
const state=fs.mkdtempSync(path.join(os.tmpdir(),'air1071-')),persist=path.join(state,'persist'),config=path.join(state,'wrangler.json');
process.on('exit',()=>{try{fs.rmSync(state,{recursive:true,force:true});}catch{/* best effort */}});
const wrangler=path.join(repo,'node_modules/.bin/wrangler');
const env={...process.env,WRANGLER_SEND_METRICS:'false',CLOUDFLARE_API_TOKEN:'',CLOUDFLARE_ACCOUNT_ID:''};
const H=3600000,D=24*H,now=Date.now(),iso=ms=>new Date(ms).toISOString(),T='2026-12-01T00:00:00.000Z';

// ---- fixture ----
const FILMS=16047,PIN_FILMS=7431,WINDOW_FILMS=6564,WINDOW_ROWS=15157,PIN_ROWS=19288,OLD_RUNS=49,OLD_RUN_ROWS=12400,NEW_FILMS=400;
const file=path.join(state,'fixture.sqlite');
migratedCopy(file);
const sqlite=text=>{const r=spawnSync('sqlite3',['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr.slice(0,800));return r.stdout.trim();};
const seq=(from,to)=>'WITH RECURSIVE s(n) AS (SELECT '+from+' UNION ALL SELECT n+1 FROM s WHERE n<'+to+') ';
const fid=n=>"printf('film:00000000-0000-4000-8000-%012d',"+n+')';
const pad="'"+'x'.repeat(760)+"'";
const run=(name,publishedMs,replayed=true)=>"INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('"+name+"','published','"+iso(publishedMs)+"','"+'a'.repeat(64)+"','"+iso(publishedMs)+"',"+(replayed?"'"+iso(publishedMs)+"'":'NULL')+');';
const SHOW='INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,channel,epg_title,start_ms,end_ms,basis,match_reason,source_tmdb,canonical_film_id) ';
// Rows i of a run: film (i % films)+1, one channel id per repetition; start spread over [from, from+span).
const shows=(name,rows,films,offset,from,span)=>SHOW+seq(0,rows-1)+"SELECT '"+name+"','tmdb_'||f,'ch'||(n/"+films+"),'Channel name '||(n/"+films+"),'Some programme title here',"+from+'+((n*7919)%'+rows+')*'+Math.floor(span/rows)+','+from+'+((n*7919)%'+rows+')*'+Math.floor(span/rows)+"+7200000,'discovery','title_unique',CAST(f AS TEXT),"+fid('f')+' FROM (SELECT n,'+offset+'+(n%'+films+') AS f FROM s);';
sqlite('BEGIN;'
 +"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"UPDATE published_epg_authority SET mode='d1',cutover='open',generation=5,programme_run_id=NULL;UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;"
 +['A','B'].map(stage=>"INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('"+stage+"','open',1,1,'"+T+"');").join('')
 +seq(1,FILMS+NEW_FILMS)+'INSERT INTO film (id,contract_version,updated_at) SELECT '+fid('n')+",1,'"+T+"' FROM s;"
 +seq(1,FILMS+NEW_FILMS)+'INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) SELECT '+fid('n')+",'tmdb',CAST(n AS TEXT),1,0 FROM s;"
 +seq(1,2275)+'INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) SELECT '+fid('n')+",'letterboxd','L'||n,1,0 FROM s;"
 +seq(1,2275)+"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,observed_at,origin,request_id,recorded_at) SELECT printf('%064x',n),"+fid('n')+",'letterboxd_lid','L'||n,'same_work','tmdb_movie',CAST(n AS TEXT),'asserts','watchlist_admission','page_check','root','"+T+"','live','r'||n,'"+T+"' FROM s;"
 +seq(1,FILMS)+"INSERT INTO film_metadata (film_id,schema_version,year,runtime,genres_json,payload_json,updated_at) SELECT "+fid('n')+",1,2000,100,'[]','{}','"+T+"' FROM s;"
 // 1264 watched and 292 Watchlist Films inside the window, the rest of the 3970 facts and 395 entries outside it; 4 bells.
 +seq(1,3970)+"INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) SELECT "+fid('CASE WHEN n<=1264 THEN n*5 ELSE '+PIN_FILMS+'+n END')+",'watched',1,'"+T+"','owner','k',printf('%064x',n),1,'"+T+"' FROM s;"
 +seq(1,395)+"INSERT INTO watchlist_film (film_id,updated_at) SELECT "+fid('CASE WHEN n<=292 THEN n*5+1 ELSE 9000+n END')+",'"+T+"' FROM s;"
 +seq(1,4)+"INSERT INTO film_anticipation (film_id,subscribed_at,subscribed_on) SELECT "+fid('n*11+2')+",'"+T+"','2026-12-01' FROM s;"
 // 5970 pointers, 3605 of them on window Films.
 +seq(1,5970)+"INSERT INTO prediction_pointer (film_id,predicted_rating,r2_key,content_sha256,updated_at,display_json) SELECT 'tmdb_'||f,CASE WHEN n%400=0 THEN 4.5 WHEN n%20=0 THEN 4.0 ELSE 3.0 END,'k','s','"+T+"',json_object('predictedRating',CASE WHEN n%400=0 THEN 4.5 WHEN n%20=0 THEN 4.0 ELSE 3.0 END,'confidence',CASE WHEN n%40=0 THEN 'high' ELSE 'medium' END,'pad',"+pad+") FROM (SELECT n,CASE WHEN n<=3605 THEN n ELSE "+PIN_FILMS+'+n END AS f FROM s);'
 // Earlier generations (about 608k rows), then the pinned run: 15157 rows of 6564 Films in [now-72h, now+7d), 4131 older rows.
 +Array.from({length:OLD_RUNS},(_,k)=>{const age=OLD_RUNS-k;return run('old-'+k,now-age*D,k>=OLD_RUNS-2)+shows('old-'+k,OLD_RUN_ROWS,6000,'((n*3+'+k*200+')%'+(FILMS-6000)+')*0+'+(1+(k*211)%(FILMS-6000)),now-age*D,7*D);}).join('')
 +run('pin',now-6*H)+shows('pin',WINDOW_ROWS,WINDOW_FILMS,1,now-72*H+H,10*D-2*H)+shows('pin',PIN_ROWS-WINDOW_ROWS,PIN_FILMS-WINDOW_FILMS,WINDOW_FILMS+1,now-96*H,23*H)
 +"UPDATE published_epg_authority SET programme_run_id='pin';COMMIT;ANALYZE;");
const counts=sqlite("SELECT (SELECT COUNT(*) FROM published_epg_show),(SELECT COUNT(*) FROM published_epg_show WHERE programme_run_id='pin' AND start_ms>="+(now-72*H)+"),(SELECT COUNT(DISTINCT canonical_film_id) FROM published_epg_show WHERE programme_run_id='pin' AND start_ms>="+(now-72*H)+')');

// ---- the next publication of the `publication` scenario: the same shows again plus 400 Films never shown before, 100 of them qualifying as finds ----
const publication=(publishedMs=Date.now())=>'BEGIN;'+run('next',publishedMs)
 +SHOW+"SELECT 'next',film_id,channel_id,channel,epg_title,start_ms,end_ms,basis,match_reason,source_tmdb,canonical_film_id FROM published_epg_show WHERE programme_run_id='pin';"
 +shows('next',NEW_FILMS*2,NEW_FILMS,FILMS+1,now+D,3*D)
 +seq(1,100)+"INSERT INTO prediction_pointer (film_id,predicted_rating,r2_key,content_sha256,updated_at,display_json) SELECT 'tmdb_'||("+FILMS+"+n),4.6,'k','s','"+T+"',json_object('predictedRating',4.6,'confidence','high') FROM s;"
 +"UPDATE published_epg_authority SET programme_run_id='next';COMMIT;";

if(arg('fixture-out')){fs.copyFileSync(file,arg('fixture-out'));fs.writeFileSync(arg('fixture-out')+'.publication.sql',publication(Date.now()+H));process.exit(0);}

// ---- worker ----
const entry=path.join(state,'entry.mjs'),built=path.join(state,'built.mjs');
// The deployed bundle itself, with one added export of its reconciling step: the measured code and the module baseline of the hourly isolate are production's.
fs.writeFileSync(built,fs.readFileSync(path.join(repo,'dist/server/index.js'),'utf8')+'\nexport {NotificationReconciler as __notifications};\n');
fs.writeFileSync(entry,`import {__notifications} from './built.mjs';
const counted=(db,total)=>{const add=m=>{total.statements++;total.rowsRead+=m?.rows_read||0;total.rowsWritten+=m?.rows_written||0;};
 const wrap=s=>({raw:s,bind:(...a)=>wrap(s.bind(...a)),async all(){const r=await s.all();add(r.meta);return r;},async first(){const r=await s.all();add(r.meta);return r.results[0]??null;},async run(){const r=await s.run();add(r.meta);return r;}});
 return {prepare:sql=>wrap(db.prepare(sql)),async batch(list){const rs=await db.batch(list.map(x=>x.raw));rs.forEach(r=>add(r.meta));total.batches++;return rs;}};};
export default {async fetch(request,env){const total={statements:0,batches:0,rowsRead:0,rowsWritten:0};let line=null;
 const person=new URL(request.url).searchParams.get('person'),bound={DB:counted(env.DB,total),NOTIFICATIONS:'on'},options={log:l=>{line=JSON.parse(l);}};
 const result=await (person?__notifications.reconcilePersonNotifications(bound,person,options):__notifications.reconcileNotifications(bound,options));
 return Response.json({result,line,d1:total});}};`);
fs.writeFileSync(config,JSON.stringify({name:'air1071',main:entry,compatibility_date:'2026-10-18',compatibility_flags:['nodejs_compat'],limits:{cpu_ms:120000},d1_databases:[{binding:'DB',database_name:'iptv',database_id:'00000000-0000-4000-8000-000000001071'}]}));
const cli=(args)=>{const r=spawnSync(wrangler,args,{cwd:state,env,encoding:'utf8'});if(r.status!==0)throw new Error((r.stderr||r.stdout).slice(-800));};
cli(['d1','execute','iptv','--local','--persist-to',persist,'--config',config,'--command','SELECT 1','--yes']);
const dir=path.join(persist,'v3/d1/miniflare-D1DatabaseObject');
const target=path.join(dir,fs.readdirSync(dir).find(name=>name.endsWith('.sqlite')&&name!=='metadata.sqlite'));
for(const suffix of ['-wal','-shm'])fs.rmSync(target+suffix,{force:true});
fs.copyFileSync(file,target);

async function start(){
 const dev=spawn(wrangler,['dev','--config',config,'--local','--ip','127.0.0.1','--port',String(port),'--inspector-port',String(inspector),'--persist-to',persist,'--show-interactive-dev-session','false'],{cwd:state,env,stdio:['ignore','pipe','pipe']});
 let log='';dev.stdout.on('data',d=>{log+=d;});dev.stderr.on('data',d=>{log+=d;});
 process.on('exit',()=>{try{dev.kill('SIGINT');}catch{/* gone */}});
 for(let i=0;i<900&&!/Ready on/.test(log);i++)await new Promise(r=>setTimeout(r,200));
 if(!/Ready on/.test(log))throw new Error(log.slice(-2000));
 return dev;
}
const call=async(query='')=>{const r=await fetch('http://127.0.0.1:'+port+'/'+query);const text=await r.text();if(!r.ok)throw new Error(text.slice(0,800));return JSON.parse(text);};
const dev=await start();
// Preparation passes are not measured: `repeat` and `publication` start from a completed baseline.
if(scenario!=='baseline'){const prep=await call();if(prep.result.outcome!=='ok')throw new Error('baseline: '+JSON.stringify(prep));}
const PERSON='person:tmdb_actor/1';
if(scenario==='person'){
 const credit=seq(1,30)+"INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) SELECT "+fid('n*7+3')+",'"+PERSON+"','"+PERSON+"','actor','tmdb',0,'"+T+"' FROM s;";
 const r=spawnSync('sqlite3',['-bail',target],{input:".timeout 10000\nPRAGMA foreign_keys=ON;\nBEGIN;UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;"
  +"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('"+PERSON+"','tmdb_actor/1',1,'"+T+"');"
  +"INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('"+PERSON+"','"+PERSON+"','tmdb','"+T+"','"+T+"');"
  +credit+"INSERT INTO person_subscription (person_id,subscribed_at) VALUES ('"+PERSON+"','"+T+"');COMMIT;",encoding:'utf8'});
 if(r.status!==0)throw new Error(r.stderr);
}
if(scenario==='publication'){await new Promise(r=>setTimeout(r,50));const r=spawnSync('sqlite3',['-bail',target],{input:'.timeout 10000\nPRAGMA foreign_keys=ON;\n'+publication(),encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);}

const targets=await (await fetch('http://127.0.0.1:'+inspector+'/json')).json();
const socket=new WebSocket(targets[0].webSocketDebuggerUrl,{headers:{Origin:'https://devtools.devprod.cloudflare.dev'}});
await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=event=>reject(new Error('inspector: '+(event?.message||'failed')));});
let id=0;const waiting=new Map();
socket.onmessage=event=>{const m=JSON.parse(event.data);if(m.id&&waiting.has(m.id)){waiting.get(m.id)(m.result||m.error);waiting.delete(m.id);}};
const send=(method,params={},ms=30000)=>new Promise(resolve=>{const n=++id,timer=setTimeout(()=>{waiting.delete(n);resolve(null);},ms);waiting.set(n,v=>{clearTimeout(timer);resolve(v);});socket.send(JSON.stringify({id:n,method,params}));});
const heap=async()=>send('Runtime.getHeapUsage',{},5000);
const fresh=await heap();
await send('Profiler.enable');await send('Profiler.setSamplingInterval',{interval:1000});await send('Profiler.start');
const peak={used:0,committed:0,accounted:0,samples:0};let running=true;
const sampler=(async()=>{while(running){const h=await heap();if(h?.usedSize){peak.samples++;peak.used=Math.max(peak.used,h.usedSize);peak.committed=Math.max(peak.committed,h.totalSize);peak.accounted=Math.max(peak.accounted,h.usedSize+(h.embedderHeapUsedSize||0)+(h.backingStorageSize||0));}await new Promise(r=>setTimeout(r,10));}})();
const t0=Date.now(),answer=await call(scenario==='person'?'?person='+encodeURIComponent(PERSON):''),wallMs=Date.now()-t0;
running=false;await sampler;
const after=await heap();
const stopped=await send('Profiler.stop');
let cpuMs=null;
if(stopped?.profile){const {nodes,samples,timeDeltas}=stopped.profile,idle=new Set(nodes.filter(n=>['(idle)','(program)'].includes(n.callFrame.functionName)).map(n=>n.id));cpuMs=Math.round(samples.reduce((sum,s,i)=>sum+(idle.has(s)?0:Math.max(0,timeDeltas[i]||0)),0)/1000);}
const mib=b=>+(b/1048576).toFixed(1);
console.log(JSON.stringify({scenario,fixture:{showRows:counts},result:answer.result,passMs:answer.line?.ms,wallMs,cpuMsProfile:cpuMs,d1:answer.d1,freshUsedMiB:mib(fresh.usedSize),peakUsedMiB:mib(peak.used),peakCommittedMiB:mib(peak.committed),peakAccountedMiB:mib(peak.accounted),afterUsedMiB:mib(after.usedSize),heapSamples:peak.samples}));
socket.close();dev.kill('SIGINT');
setTimeout(()=>process.exit(0),500);
