// AIR-877 S4 Stage 2 (Controller disposition D): an OFFLINE profile of the read/plan path the S4 operator walks (parity and apply).
// For each representative Film shape it reports, separately, (a) D1 STATEMENTS executed, (b) binding ROUND TRIPS (every first/all/run is one,
// a db.batch of N statements is one) and (c) the dependency DEPTH of those round trips (the longest chain that cannot overlap), on a real
// SQLite file over the real migration chain. The depth comes from a deterministic virtual clock (each binding call costs one tick), never
// from wall time, so it is NOT a production throughput figure: it is a model of "how many sequential round trips the algorithm needs".
// Usage: node scripts/film-search-parity-profile.mjs [--json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const here=path.resolve(path.dirname(new URL(import.meta.url).pathname),'..');
const load=rel=>import(pathToFileURL(path.join(here,rel)).href);
const {d1Standin}=await load('tests/d1-standin.mjs');
const {sqliteSync}=await load('tests/sqlite-session.mjs');
const R=await load('src/film-localization-reconciler.js');
const {buildFilmSearchRows,planFilmSearchReplace}=await load('src/domain/film-search-index.js');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'film-search-profile-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status)throw new Error(r.stderr);};
const chain=fs.readdirSync(path.join(here,'migrations')).filter(n=>/^\d{4}_.*\.sql$/.test(n)).sort();
const template=path.join(root,'template.sqlite');
exec(template,chain.map(n=>fs.readFileSync(path.join(here,'migrations',n),'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const T='2026-11-25T10:00:00.000Z';
const q=v=>v==null?'NULL':"'"+String(v).replace(/'/g,"''")+"'";
let count=0;
function database(setup){
 const file=path.join(root,'c-'+(count++)+'.sqlite');
 fs.copyFileSync(template,file);
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 if(setup)setup(file);
 return file;
}
const FID='film:tmdb:1656';
const film=(file,id=FID,title=null)=>exec(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(id)},1,${q('tmdb:'+id.split(':').at(-1))},${q(title)},${q(T)});INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES (${q(id)},'tmdb',${q(id.split(':').at(-1))},1,0,NULL)`);
const source=(file,id,value)=>exec(file,`INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(id)},'tmdb',${q(value)},'v1','null','h',${q(T)},${q(T)})`);
const dimension=(file,id,value)=>exec(file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES (${q(id)},'localization','provisional','tmdb','v1',NULL,${q(value)},NULL,0,'none',${q(T)})`);
const seedIndex=(file,id,input)=>{const unit=buildFilmSearchRows({filmId:id,...input});exec(file,planFilmSearchReplace(unit).map(item=>{let i=0;return item.sql.replace(/\?/g,()=>{const v=item.params[i++];return typeof v==='number'?String(v):q(v);});}).join(';\n'));};
const owner=(file,link,value,key='k1')=>exec(file,`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',${q(key)},${q(JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T}}))},${q(link)},'verified',1)`);
const CASES={
 'empty catalog (fixed overhead)':null,
 'plain Film, automatic source, empty index (index_stale)':f=>{film(f);source(f,FID,'Схватка');},
 'healthy Film, exact index (noop)':f=>{film(f);source(f,FID,'Схватка');dimension(f,FID,'Схватка');seedIndex(f,FID,{displayTitle:'Схватка',originalTitle:null,aliases:[]});},
 'Film with original title and 3 aliases, exact index':f=>{film(f,FID,'Heat');source(f,FID,'Схватка');dimension(f,FID,'Схватка');exec(f,[1,2,3].map(n=>`INSERT INTO film_alias (film_id,kind,value) VALUES (${q(FID)},'request',${q('Alias '+n)})`).join(';'));seedIndex(f,FID,{displayTitle:'Схватка',originalTitle:'Heat',aliases:['Alias 1','Alias 2','Alias 3']});},
 'owner decision on the Film (token with 1 owner row)':f=>{film(f);owner(f,FID,'Жара');},
 'owner conflict (held, 2 owner rows)':f=>{film(f);owner(f,FID,'Жара','k1');owner(f,FID,'Зной','k2');},
 'redirect source + its survivor (2 Films examined)':f=>{film(f);film(f,'film:tmdb:9','x');exec(f,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:9',${q(FID)},${q(T)})`);},
};
function instrument(file){
 // Virtual clock: every binding call (first/all/run/batch) is ONE round trip taking one tick; a call starts after the calls it awaited finished.
 const inner=d1Standin(file);
 const m={statements:0,roundTrips:0,tick:0,depth:0,stages:[]};
 let now=0;const wait=async()=>{m.roundTrips++;const start=++m.tick;await Promise.resolve();return start;};
 // depth: track the number of sequential awaits by timestamping with a logical clock advanced when a call settles.
 const run=async(fn,statements)=>{m.roundTrips++;m.statements+=statements;const start=now;await Promise.resolve();const out=await fn();now=Math.max(now,start+1);m.depth=Math.max(m.depth,now);return out;};
 const wrap=prepared=>({bind:(...p)=>wrapStmt(prepared.bind(...p)),first:()=>run(()=>prepared.first(),1),all:()=>run(()=>prepared.all(),1),run:()=>run(()=>prepared.run(),1)});
 const wrapStmt=s=>({text:s.text,first:()=>run(()=>s.first(),1),all:()=>run(()=>s.all(),1),run:()=>run(()=>s.run(),1)});
 return {db:{prepare:sql=>wrap(inner.prepare(sql)),batch:statements=>run(()=>inner.batch(statements),statements.length)},m,calls:inner.calls};
}
const results=[];
for(const [name,setup] of Object.entries(CASES)){
 const file=database(setup);
 const {db,m}=instrument(file);
 const out=await R.diagnoseFilmSearchParity({DB:db},{now:()=>T});
 results.push({name,examined:out.examined,meterQueries:out.d1Queries,statements:m.statements,roundTrips:m.roundTrips,depth:m.depth,indexStale:out.indexStale,noop:out.projectionNoop,held:out.projectionHeld,absent:out.absent});
}
const base=results[0];
for(const item of results)item.perFilm=item===base?null:{statements:item.statements-base.statements,roundTrips:item.roundTrips-base.roundTrips,depth:item.depth-base.depth};
if(process.argv.includes('--json'))console.log(JSON.stringify(results,null,1));
else{
 console.log('case'.padEnd(62),'stmts','trips','depth','| per Film: stmts trips depth');
 for(const r of results)console.log(r.name.padEnd(62),String(r.statements).padStart(5),String(r.roundTrips).padStart(5),String(r.depth).padStart(5),'|',r.perFilm?[r.perFilm.statements,r.perFilm.roundTrips,r.perFilm.depth].map(v=>String(v).padStart(10)).join(' '):'');
}

// ---- The write side of the same operator: one apply page over ONE stale Film, and the recovery read of the intent it recorded ----
{
 const memory=()=>{const log={records:[],settles:[]};return {log,record:async intent=>{log.records.push(intent);},settle:async(intent,result)=>{log.settles.push(result);}};};
 const file=database(CASES['plain Film, automatic source, empty index (index_stale)']);
 const base=instrument(database(null));
 const {db,m}=instrument(file);
 const port=memory();
 const run=await R.applyLocalizationReconcile({DB:db},{runId:'profile',checkpoint:port,now:()=>T});
 const afterApply={...m};
 const recovered=await R.recoverLocalizationReconcile({DB:db},{intent:port.log.records[0]});
 const emptyApply=instrument(database(null));
 await R.applyLocalizationReconcile({DB:emptyApply.db},{runId:'profile-empty',checkpoint:memory(),now:()=>T});
 const apply={statements:afterApply.statements-emptyApply.m.statements,roundTrips:afterApply.roundTrips-emptyApply.m.roundTrips};
 const recover={statements:m.statements-afterApply.statements,roundTrips:m.roundTrips-afterApply.roundTrips};
 void base;
 results.push({name:'apply page, 1 stale Film written (minus empty page)',written:run.written.length,...apply});
 results.push({name:'recoverLocalizationReconcile, 1 recorded intent',state:recovered.state,...recover});
 if(!process.argv.includes('--json'))for(const r of results.slice(-2))console.log(r.name.padEnd(62),'statements',String(r.statements).padStart(3),'round trips',String(r.roundTrips).padStart(3));
}
