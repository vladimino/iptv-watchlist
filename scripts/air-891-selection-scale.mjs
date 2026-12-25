// AIR-891 cost evidence (offline, no production operation): `rows_read` of every statement of the film_id prediction selection and diagnostics, on a disposable local workerd D1 (Miniflare) built from the
// current migration chain, with a synthetic catalog of the production SHAPE: 15,400 current Films, 1,500 redirects, ~110,000 credits, five EPG generations of 19,200 rows, 5,000 predictions, Personal facts and a Watchlist.
//   node scripts/air-891-selection-scale.mjs            (AIR891_SCALE=0.25 for a smaller catalog; AIR891_OUT=<file> keeps the statements)
// No sqlite_stat1 exists in the database, as in production.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import {buildPlanner,canonicalRecoveryProvider} from '../src/film-prediction-runtime.js';

const SCALE=Number(process.env.AIR891_SCALE||1),n=x=>Math.round(x*SCALE);
const FILMS=n(15400),REDIRECTS=n(1500),RUNS=5,ROWS=n(19200),WITH_SHOWS=n(7100),PREDICTED=n(5000),H=3600000,NOW=Date.parse('2026-12-22T19:00:00Z'),AT='2026-12-22T17:00:00.000Z';
const work=fs.mkdtempSync(path.join(os.tmpdir(),'air-891-scale-'));
process.on('exit',()=>{try{fs.rmSync(work,{recursive:true,force:true});}catch{/* best effort */}});
const base=path.join(work,'base.sqlite');
const sqlite=text=>{const r=sqliteSync(['-bail',base],{input:text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
sqlite(fs.readdirSync('migrations').filter(x=>/^\d{4}_.*\.sql$/.test(x)).sort().map(x=>fs.readFileSync('migrations/'+x,'utf8')).join('\n'));
// fixture only: rows are inserted directly into this disposable database
const triggers=sqlite("SELECT name FROM sqlite_master WHERE type='trigger';").split('\n').filter(Boolean);
sqlite(triggers.map(t=>`DROP TRIGGER ${t};`).join('\n'));
const id=k=>'film:'+String(k).padStart(6,'0'),old=k=>'film:old'+String(k).padStart(5,'0'),hex=k=>k.toString(16).padStart(64,'0');
const q=v=>v===null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const insert=(table,columns,rows)=>{for(let i=0;i<rows.length;i+=2000){sqlite(`BEGIN;INSERT INTO ${table} (${columns}) VALUES ${rows.slice(i,i+2000).join(',')};COMMIT;`);}};
const many=(count,fn)=>Array.from({length:count},(_,k)=>fn(k));
insert('film','id,contract_version,original_title,updated_at,discovered_at_ms,discovery_source,discovery_proof_digest',many(FILMS,k=>`('${id(k)}',1,'The Film ${k}','${AT}',${NOW-((k*7919)%FILMS)*60000-H},'historical','${'a'.repeat(64)}')`));
insert('film','id,contract_version,updated_at',many(REDIRECTS,k=>`('${old(k)}',1,'${AT}')`));
insert('film_external_id','film_id,scheme,value,trusted,conflicting',many(FILMS,k=>`('${id(k)}','tmdb','${100000+k}',1,0),('${id(k)}','letterboxd','L${k}',1,0),('${id(k)}','imdb','tt${k}',1,0)`));
insert('film_redirect','from_id,to_film_id,at',many(REDIRECTS,k=>`('${old(k)}','${k%5===4?old(k-1):id(k*7%FILMS)}','${AT}')`));
const synopsis='Длинное описание фильма о людях и событиях. '.repeat(8);
const GENRES=['["Драма"]','["Комедия","Драма"]','["Триллер","Боевик","Криминал"]','["Музыка"]','["Ужасы"]'];
insert('film_metadata','film_id,schema_version,year,runtime,synopsis,genres_json,people_version,payload_json,updated_at',many(FILMS,k=>`('${id(k)}',1,${1950+k%70},${80+k%60},${q(synopsis)},${q(GENRES[k%GENRES.length])},1,'{}','${AT}')`));
insert('film_metadata_field','film_id,field,tier,source,origin,anchor_scheme,anchor_value,anchor_digest,agreement,observed_at,checked_at,value_digest,write_key,written_revision,updated_at',
 many(FILMS,k=>['year','runtime','synopsis','genres','poster','url'].map(f=>`('${id(k)}','${f}','automatic','tmdb','catalog_enrichment','tmdb','${100000+k}','${hex(k)}','confirmed','${AT}','${AT}','${hex(k*8+f.length)}','w${k}${f}',1,'${AT}')`).join(',')));
insert('film_metadata_history','film_id,field,reason,new_value_digest,new_tier,new_source,write_key,at',many(FILMS,k=>`('${id(k)}','synopsis','replaced','${hex(k*8+8)}','automatic','tmdb','w${k}','${AT}')`));
const PEOPLE=n(57000);
insert('person','id,role_id,contract_version,updated_at',many(PEOPLE,k=>`('person:${k}','r${k}',1,'${AT}')`));
insert('film_person_credit','film_id,person_id,role,ordinal',many(FILMS,k=>many(7,c=>`('${id(k)}','person:${(k*7+c*7919)%PEOPLE}','${c?'actor':'director'}',${c})`).join(',')));
insert('film_dimension','film_id,dimension,status,value,updated_at',many(FILMS,k=>['identity','metadata','localization','fingerprint','prediction'].map(d=>`('${id(k)}','${d}','reviewed','Название ${k}','${AT}')`).join(',')));
insert('film_alias','film_id,kind,value',many(FILMS,k=>`('${id(k)}','title','Alias ${k}'),('${id(k)}','original','Other ${k}')`));
insert('canonical_write_receipt','request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,applied_revision,marker_generation,state,attempts,created_at,updated_at,settled_at',many(FILMS,k=>`('rq${k}','film_admission','discovery','film','${id(k)}','${hex(k)}',0,1,1,'applied',1,'${AT}','${AT}','${AT}')`));
// predictions: one current version, fingerprint, generation and two bases each
const P=k=>id((k*3)%FILMS),PH=hex(1);
insert('film_prediction_fingerprint','film_id,fingerprint_hash,features_json,content_sha256,created_at',many(PREDICTED,k=>`('${P(k)}','${hex(k+10)}','{}','${hex(k)}','${AT}')`));
insert('film_prediction_fingerprint_generation','film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,created_at',many(PREDICTED,k=>`('${P(k)}','gen-${k}','${hex(k+10)}',1,1,'legacy_import','unknown','${AT}')`));
insert('film_prediction_version','film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at',many(PREDICTED,k=>`('${P(k)}','${hex(k+20)}',3.5,0.4,'medium',1,'${PH}',1,'gen-${k}','${hex(k+10)}',1,'{}','${hex(k)}','${AT}')`));
insert('film_prediction_pointer','film_id,state,version_id,current_fingerprint_generation_id,updated_at',many(PREDICTED,k=>`('${P(k)}','present','${hex(k+20)}','gen-${k}','${AT}')`));
for(const [owner,value] of [['version_id',k=>hex(k+20)],['generation_event_id',k=>'gen-'+k]])
 insert(`film_prediction_basis`,`film_id,${owner},role,basis_version,year_state,year_digest,year_digest_source,runtime_state,synopsis_state,synopsis_digest,synopsis_digest_source,genres_state,original_title_state,credits_state,recorded_at`,
  many(PREDICTED,k=>{const f=(k*3)%FILMS;return `('${P(k)}','${value(k)}','generated_with',1,'present','${hex(f*8+4)}','field_row','missing','present','${hex(f*8+8)}','field_row','missing','missing','missing','${AT}')`;}));
insert('film_prediction_retry','film_id,attempts,retry_at,failed_at,kind,updated_at',many(n(200),k=>`('${id(k*11%FILMS)}',10,NULL,'${AT}','validation','${AT}')`));
insert('watchlist_film','film_id,updated_at',many(n(2000),k=>`('${id(k*5%FILMS)}','${AT}')`));
sqlite(`INSERT OR REPLACE INTO watchlist_membership_authority (id,mode,generation,changed_at) VALUES (1,'sync',1,'${AT}');`);
for(const [kind,count,step] of [['watched',n(4000),2],['rating',n(8000),1]])
 insert('personal_fact','film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at',many(count,k=>`('${id(k*step%FILMS)}','${kind}',${kind==='watched'?k%10?1:0:4},'${AT}','owner','k${kind}${k}','${hex(k*2+(kind==='rating'?1:0))}',1,'${AT}')`));
sqlite(`INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',2,2,'${AT}');`);
insert('published_epg_generation','programme_run_id,phase,published_at,payload_sha256,created_at',many(RUNS,r=>`('run-${r}','published','2026-12-${18+r}T16:00:00.000Z','${'b'.repeat(64)}','2026-12-${18+r}T16:00:00.000Z')`));
const ownerOf=k=>k%5===4?(k-1)*7%FILMS:k*7%FILMS;
for(let r=0;r<RUNS;r++){
 const shift=(r-RUNS+1)*24*H,rows=[];
 for(let k=0;k<ROWS;k++){
  const film=(k*7907%WITH_SHOWS)*2,sealed=k<290,inside=k*7%1000<737;
  const start=NOW+shift+(inside?-72*H+((k*104729)%(96*60))*60000:k%2?24*H+((k*7919)%(48*60))*60000:-72*H-60000-((k*7919)%(24*60))*60000);
  const stored=k%60===0?old(k%REDIRECTS):id(film),owner=k%60===0?ownerOf(k%REDIRECTS):film;
  rows.push(`('run-${r}','${sealed?'L'+owner:'tmdb_'+(100000+owner)}','ch${k}',${start},NULL,'C',NULL,'${sealed?'title_year':'discovery'}',NULL,${sealed?"'L"+owner+"'":'NULL'},'${100000+owner}','${stored}')`);
 }
 insert('published_epg_show','programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id',rows);
}
const run='run-'+(RUNS-1);
sqlite(`UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${run}',generation=5,finalized_run_id='${run}' WHERE id=1;UPDATE published_epg_generation SET discovery_replayed_at='${AT}' WHERE programme_run_id='run-${RUNS-2}';`);

const persist=path.join(work,'persist'),script=path.join(work,'w.mjs');fs.writeFileSync(script,'export default {fetch(){return new Response("ok")}}');
const make=()=>new Miniflare(Object.assign(convertV4MiniflareOptions({modules:true,scriptPath:script,modulesRoot:work,compatibilityDate:'2026-10-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'air-891'}}),{resourcePersistencePath:persist}));
let mf=make();await (await mf.getD1Database('DB')).prepare('SELECT 1').first();await mf.dispose();
const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory())walk(f);else if(/^[0-9a-f]{64}\.sqlite$/.test(e.name))found.push(f);}};
walk(path.join(persist,'d1'));fs.copyFileSync(base,found[0]);for(const s of ['-wal','-shm'])fs.rmSync(found[0]+s,{force:true});
mf=make();const RAW=await mf.getD1Database('DB');

let measured=[];
const record=(sql,binds,out)=>measured.push({sql,binds,rows_read:out.meta.rows_read,rows:out.results.length,ms:Math.round(out.meta.duration)});
const run1=async(sql,binds)=>{try{const out=await RAW.prepare(sql).bind(...binds).all();record(sql,binds,out);return out;}catch(error){measured.push({sql,binds,rows_read:0,rows:0,ms:0,error:String(error.message)});throw error;}};
const wrap=(sql,binds=[])=>({bind:(...b)=>wrap(sql,b),all:()=>run1(sql,binds),first:async()=>(await run1(sql,binds)).results[0]??null});
const DB={prepare:sql=>wrap(sql)};
const context={now:NOW,profileHash:PH,profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1};
const rule=async()=>({work:()=>({outcome:'current'})});
const table=[],statements=[];
const step=async(name,fn)=>{measured=[];const started=Date.now();let note='';try{const out=await fn();note=out?.outcome?out.outcome+' '+(out.ids?.length??'')+' '+(out.reasons||[]).join('|').slice(0,200):'';}catch(error){note=String(error.message).slice(0,120);}
 const worst=measured.reduce((a,b)=>b.rows_read>(a?.rows_read??-1)?b:a,null);
 table.push({name,statements:measured.length,rows_read:measured.reduce((s,m)=>s+m.rows_read,0),ms:Date.now()-started,worst_rows_read:worst?.rows_read,worst_ms:worst?.ms,note});
 statements.push({name,measured});console.log(JSON.stringify(table.at(-1)));};
if(process.env.AIR891_PROBE){await (await import(path.resolve(process.env.AIR891_PROBE))).default({RAW,DB,NOW,context,rule,id,base,take:()=>{const out=measured;measured=[];return out;}});await mf.dispose();process.exit(0);}
const planner=await buildPlanner(DB,{context,rule});
await step('recovery facts',()=>canonicalRecoveryProvider(DB,{nowMs:NOW}));
await step('availability read + planner build',()=>buildPlanner(DB,{context,rule}));
await step('select 100',()=>planner.select({size:100,context}));
await step('one page of 100 (all categories)',()=>planner.page(context,'ordinary',null,100));
await step('diagnostics',()=>planner.diagnostics(context));
await step('inspect one Film',()=>planner.inspect([id(3)],context));
// everything above the Cold categories held: the selection has to walk the Cold partitions
await RAW.prepare("INSERT OR IGNORE INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,updated_at) SELECT DISTINCT canonical_film_id,10,NULL,?,'validation',? FROM published_epg_show WHERE canonical_film_id IN (SELECT id FROM film) ").bind(AT,AT).run();
await RAW.prepare("INSERT OR IGNORE INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,updated_at) SELECT film_id,10,NULL,?,'validation',? FROM watchlist_film WHERE 1").bind(AT,AT).run();
await step('select 100, Hot and Watchlist held (Cold)',()=>planner.select({size:100,context}));
if(process.env.AIR891_OUT)fs.writeFileSync(process.env.AIR891_OUT,JSON.stringify({table,statements,db:base},null,1));
if(process.env.AIR891_DB)fs.copyFileSync(base,process.env.AIR891_DB);
console.table(table);
await mf.dispose();
