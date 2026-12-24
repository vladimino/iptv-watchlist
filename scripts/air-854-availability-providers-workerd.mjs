// AIR-854 cost evidence (offline, no production operation): `rows_read` of the by-film availability relations and of the planner statements that use them, on a disposable local workerd D1 (Miniflare) built from the
// current migration chain, with a synthetic catalog of the production SHAPE: 15,400 current Films, 1,500 redirects, five stored generations of 19,200 rows (290 sealed tuples, the rest discovery, 7,100 Films).
//   node scripts/air-854-availability-providers-workerd.mjs
// No sqlite_stat1 exists in the database, as in production. The numbers are recorded in docs/evidence/prediction/.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import {availabilityProviders,availabilityAuditSql,readAvailabilityPriority} from '../src/film-prediction-availability-provider.js';
import {admissionProvider} from '../src/film-prediction-admission-provider.js';
import {createSelectionPlanner} from '../src/film-prediction-selection.js';
import {DISCOVERY_ORDER_EXPR} from '../src/film-discovery-order.js';

const FILMS=15400,REDIRECTS=1500,RUNS=5,ROWS=19200,WITH_SHOWS=7100,H=3600000,NOW=Date.parse('2026-12-22T19:00:00Z'),AT='2026-12-22T17:00:00.000Z';
const work=fs.mkdtempSync(path.join(os.tmpdir(),'air-854-workerd-'));
process.on('exit',()=>{try{fs.rmSync(work,{recursive:true,force:true});}catch{/* best effort */}});
const base=path.join(work,'base.sqlite');
const sqlite=text=>{const r=sqliteSync(['-bail',base],{input:text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
sqlite(fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)).sort().map(n=>fs.readFileSync('migrations/'+n,'utf8')).join('\n'));
const id=n=>'film:'+String(n).padStart(6,'0'),old=n=>'film:old'+String(n).padStart(5,'0');
const insert=(table,columns,rows)=>{for(let i=0;i<rows.length;i+=400)sqlite(`BEGIN;INSERT INTO ${table} (${columns}) VALUES ${rows.slice(i,i+400).join(',')};COMMIT;`);};
insert('film','id,contract_version,updated_at,discovered_at_ms,discovery_source,discovery_proof_digest',Array.from({length:FILMS},(_,n)=>`('${id(n)}',1,'${AT}',${NOW-((n*7919)%FILMS)*60000-H},'historical','${'a'.repeat(64)}')`));
insert('film','id,contract_version,updated_at',Array.from({length:REDIRECTS},(_,n)=>`('${old(n)}',1,'${AT}')`));
insert('film_external_id','film_id,scheme,value,trusted,conflicting',Array.from({length:FILMS},(_,n)=>`('${id(n)}','tmdb','${100000+n}',1,0),('${id(n)}','letterboxd','L${n}',1,0)`));
// one redirect in five is the second hop of a chain
insert('film_redirect','from_id,to_film_id,at',Array.from({length:REDIRECTS},(_,n)=>`('${old(n)}','${n%5===4?old(n-1):id(n*7%FILMS)}','${AT}')`));
insert('published_epg_generation','programme_run_id,phase,published_at,payload_sha256,created_at',Array.from({length:RUNS},(_,r)=>`('run-${r}','published','2026-12-${18+r}T16:00:00.000Z','${'b'.repeat(64)}','2026-12-${18+r}T16:00:00.000Z')`));
for(let r=0;r<RUNS;r++){
 const shift=(r-RUNS+1)*24*H,rows=[];
 for(let k=0;k<ROWS;k++){
  // 14,150 rows fall in the 96-hour window; the rest are older or later. Every Film with a show airs two or three times.
  const film=(k*7907%WITH_SHOWS)*2,sealed=k<290,inside=k*7%1000<737;
  const start=NOW+shift+(inside?-72*H+((k*104729)%(96*60))*60000:k%2?24*H+((k*7919)%(48*60))*60000:-72*H-60000-((k*7919)%(24*60))*60000);
  const stored=k%60===0?old(k%REDIRECTS):id(film),owner=k%60===0?ownerOf(k%REDIRECTS):film;
  rows.push(`('run-${r}','${sealed?'L'+owner:'tmdb_'+(100000+owner)}','ch${k}',${start},NULL,'C',NULL,'${sealed?'title_year':'discovery'}',NULL,${sealed?"'L"+owner+"'":'NULL'},'${100000+owner}','${stored}')`);
 }
 insert('published_epg_show','programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id',rows);
}
function ownerOf(n){return n%5===4?(n-1)*7%FILMS:n*7%FILMS;}
insert('published_epg_member','programme_run_id,kind,ordinal,film_id',Array.from({length:RUNS*290},(_,n)=>`('run-${n/290|0}','programme',${n%290},'L${(n%290)*2}')`));
const run='run-'+(RUNS-1);
sqlite(`UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${run}',generation=5,finalized_run_id='${run}' WHERE id=1;UPDATE published_epg_generation SET discovery_replayed_at='${AT}' WHERE programme_run_id='run-${RUNS-2}';`);

const persist=path.join(work,'persist'),script=path.join(work,'w.mjs');fs.writeFileSync(script,'export default {fetch(){return new Response("ok")}}');
const make=()=>new Miniflare(Object.assign(convertV4MiniflareOptions({modules:true,scriptPath:script,modulesRoot:work,compatibilityDate:'2026-10-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'air-854'}}),{resourcePersistencePath:persist}));
let mf=make();await (await mf.getD1Database('DB')).prepare('SELECT 1').first();await mf.dispose();
const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory())walk(f);else if(/^[0-9a-f]{64}\.sqlite$/.test(e.name))found.push(f);}};
walk(path.join(persist,'d1'));fs.copyFileSync(base,found[0]);for(const s of ['-wal','-shm'])fs.rmSync(found[0]+s,{force:true});
mf=make();const RAW=await mf.getD1Database('DB');
const table=[];
const read=async(name,sql,binds=[])=>{const out=await RAW.prepare(sql).bind(...binds).all();table.push({name,rows:out.results.length,rows_read:out.meta.rows_read,ms:Math.round(out.meta.duration),bytes:sql.length});return out.results;};

for(const [label,options] of [['pinned run',{}],['with the Finds carry-over',{carryRunId:'run-'+(RUNS-2)}]]){
 const {hot,start}=availabilityProviders({programmeRunId:run,nowMs:NOW,...options});
 await read(label+': hot walk, every Hot Film',hot.sql);
 await read(label+': hot lookup, one Film',`SELECT * FROM (${hot.keyed.sql}) WHERE film_id=?`,[id(2)]);
 await read(label+': hot lookup, a Film with no show',`SELECT * FROM (${hot.keyed.sql}) WHERE film_id=?`,[id(3)]);
 await read(label+': start walk, first 100 in start order',`SELECT * FROM (${start.sql}) ORDER BY earliest_start_ms LIMIT 100`);
 await read(label+': start walk, every Film',`SELECT * FROM (${start.sql}) ORDER BY earliest_start_ms`);
 await read(label+': start walk, first 100 after the window',`SELECT * FROM (${start.sql}) WHERE earliest_start_ms>? ORDER BY earliest_start_ms LIMIT 100`,[NOW]);
 await read(label+': start lookup, one Film',`SELECT * FROM (${start.keyed.sql}) WHERE film_id=?`,[id(2)]);
 await read(label+': same start relation used as a lookup without its keyed form',`SELECT * FROM (${start.sql}) WHERE film_id=?`,[id(2)]);
}
await read('audit, every row of the run',availabilityAuditSql({programmeRunId:run}));
// The planner statements with the real admission relation (policy: a labelled stand-in that clears every Film).
const measured=[];
const DB={prepare:sql=>({bind:(...binds)=>({all:async()=>{const out=await RAW.prepare(sql).bind(...binds).all();measured.push({rows_read:out.meta.rows_read,rows:out.results.length,ms:Math.round(out.meta.duration),bytes:sql.length,binds:binds.length});return out;}})})};
const firstOf=sql=>({bind:(...binds)=>({first:async()=>(await DB.prepare(sql).bind(...binds).all()).results[0]??null,all:()=>DB.prepare(sql).bind(...binds).all()}),first:async()=>(await DB.prepare(sql).bind().all()).results[0]??null});
{const state=await readAvailabilityPriority({prepare:firstOf},{nowMs:NOW});if(state.status!=='ok'||state.carryRunId!=='run-'+(RUNS-2))throw new Error(JSON.stringify(state).slice(0,300));
 table.push({name:'state read before a selection (pin, certificate, carry run, coverage)',rows:measured.length,rows_read:measured.reduce((n,m)=>n+m.rows_read,0),ms:measured.reduce((n,m)=>n+m.ms,0),statements:measured.length});}
const admission=admissionProvider({orderExpr:DISCOVERY_ORDER_EXPR,policy:{sql:"SELECT id AS film_id,'clear' AS policy_class FROM film"}});
const context={now:NOW,profileHash:'a'.repeat(64),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1};
const verdictOf=async facts=>new Map(facts.map(f=>[f.filmId,{verdict:'compatible',migration:false}]));
const plan=async(name,providers,size=100)=>{measured.length=0;const planner=createSelectionPlanner(DB,{providers:{admission,...providers},verdictOf});const out=await planner.select({size,context});
 table.push({name,rows:out.ids.length,rows_read:measured.reduce((n,m)=>n+m.rows_read,0),ms:measured.reduce((n,m)=>n+m.ms,0),bytes:Math.max(...measured.map(m=>m.bytes)),statements:measured.length,binds:Math.max(...measured.map(m=>m.binds)),outcome:out.outcome,reasons:out.reasons.join('|')||undefined});return out;};
const both=availabilityProviders({programmeRunId:run,nowMs:NOW});
await plan('planner, 100 Films, no availability',{});
await plan('planner, 100 Films, Hot and start (all from Hot)',both);
await plan('planner, 100 Films, start only (known starts first)',{start:both.start});
await plan('planner, 100 Films, Hot and start with the carry-over',availabilityProviders({programmeRunId:run,nowMs:NOW,carryRunId:'run-'+(RUNS-2)}));
// Every Hot Film predicted: the traversal has to pass Hot before it reaches the known starts.
await RAW.prepare("INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,updated_at) SELECT film_id,10,NULL,?,'validation',? FROM ("+both.hot.sql+") WHERE 1").bind(AT,AT).run();
await plan('planner, 100 Films, every Hot Film held (Hot proven empty, then known starts)',both);
console.table(table);
fs.writeFileSync(process.env.AIR854_OUT||path.join(work,'out.json'),JSON.stringify(table,null,1));
await mf.dispose();
