// AIR-857 cost evidence (offline, no production operation): statements, `rows_read` and bytes of the Admin snapshot's programme read as it runs today (the completed read) and after the later switch (the sealed
// read), of a by-film read of the same Films for comparison, and of the per-channel show count, on a disposable local workerd D1 (Miniflare) built from the current migration chain.
//   node scripts/air-857-admin-availability-workerd.mjs
// Synthetic, production SHAPE: 15,400 Films, five stored generations of 19,200 show rows (290 sealed, the rest Discovery, about 7,100 Films), 387 members in a sealed document of about 1.4 MB. No sqlite_stat1.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import {currentGeneration,readCompletedProgramme,readDocument,DOCUMENT_BYTES} from '../src/published-epg.js';
import {readAvailabilityByFilm} from '../src/availability-reader.js';

const FILMS=15400,RUNS=5,ROWS=19200,WITH_SHOWS=7100,MEMBERS=387,SEALED=290,H=3600000,NOW=Date.parse('2026-12-22T19:00:00Z'),AT='2026-12-22T17:00:00.000Z';
const work=fs.mkdtempSync(path.join(os.tmpdir(),'air-857-workerd-'));
process.on('exit',()=>{try{fs.rmSync(work,{recursive:true,force:true});}catch{/* best effort */}});
const base=path.join(work,'base.sqlite');
const sqlite=text=>{const r=sqliteSync(['-bail',base],{input:text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
sqlite(fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)).sort().map(n=>fs.readFileSync('migrations/'+n,'utf8')).join('\n'));
const id=n=>'film:'+String(n).padStart(6,'0'),run=r=>'run-'+r,live=run(RUNS-1);
const insert=(table,columns,rows)=>{for(let i=0;i<rows.length;i+=400)sqlite(`BEGIN;INSERT INTO ${table} (${columns}) VALUES ${rows.slice(i,i+400).join(',')};COMMIT;`);};
insert('film','id,contract_version,updated_at',Array.from({length:FILMS},(_,n)=>`('${id(n)}',1,'${AT}')`));
insert('film_external_id','film_id,scheme,value,trusted,conflicting',Array.from({length:FILMS},(_,n)=>`('${id(n)}','tmdb','${100000+n}',1,0),('${id(n)}','letterboxd','L${n}',1,0)`));
insert('published_epg_generation','programme_run_id,phase,published_at,payload_sha256,created_at',Array.from({length:RUNS},(_,r)=>`('${run(r)}','published','2026-12-${18+r}T16:00:00.000Z','${'b'.repeat(64)}','2026-12-${18+r}T16:00:00.000Z')`));
insert('published_epg_member','programme_run_id,kind,ordinal,film_id',Array.from({length:RUNS*MEMBERS},(_,n)=>`('${run(n/MEMBERS|0)}','programme',${n%MEMBERS},'L${n%MEMBERS}')`));
const sealedShows=new Map();
for(let r=0;r<RUNS;r++){
 const shift=(r-RUNS+1)*24*H,rows=[];
 for(let k=0;k<ROWS;k++){
  const sealed=k<SEALED,film=sealed?k%MEMBERS:MEMBERS+(k*7907%WITH_SHOWS)*2,inside=k*7%1000<737;
  const start=NOW+shift+(inside?-72*H+((k*104729)%(96*60))*60000:k%2?24*H+((k*7919)%(48*60))*60000:-72*H-60000-((k*7919)%(24*60))*60000);
  rows.push(`('${run(r)}','${sealed?'L'+film:'tmdb_'+(100000+film)}','ch${k%240}',${start},NULL,'Channel',NULL,'${sealed?'title_year':'discovery'}',NULL,${sealed?`'L${film}'`:'NULL'},'${100000+film}','${id(film)}')`);
  if(sealed&&r===RUNS-1)sealedShows.set(film,[...(sealedShows.get(film)||[]),{channelId:'ch'+k,channel:'Channel',start,end:null}]);
 }
 insert('published_epg_show','programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id',rows);
}
const document=JSON.stringify({runId:live,updatedAt:AT,watchlistCount:MEMBERS,films:Array.from({length:MEMBERS},(_,n)=>({id:'L'+n,tmdbId:String(100000+n),title:'Film '+n,year:2000,synopsis:'s'.repeat(3300),shows:sealedShows.get(n)||[]})),people:{directors:[],actors:[]},stats:{}});
insert('published_epg_document','programme_run_id,kind,ordinal,payload_json',Array.from({length:Math.ceil(document.length/DOCUMENT_BYTES)},(_,n)=>`('${live}','programme',${n},'${document.slice(n*DOCUMENT_BYTES,(n+1)*DOCUMENT_BYTES)}')`));
sqlite(`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${live}',generation=5 WHERE id=1;UPDATE published_epg_generation SET discovery_replayed_at='${AT}' WHERE programme_run_id IN ('${run(RUNS-2)}','${live}');`);

const persist=path.join(work,'persist'),script=path.join(work,'w.mjs');fs.writeFileSync(script,'export default {fetch(){return new Response("ok")}}');
const make=()=>new Miniflare(Object.assign(convertV4MiniflareOptions({modules:true,scriptPath:script,modulesRoot:work,compatibilityDate:'2026-10-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'air-857'}}),{resourcePersistencePath:persist}));
let mf=make();await (await mf.getD1Database('DB')).prepare('SELECT 1').first();await mf.dispose();
const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory())walk(f);else if(/^[0-9a-f]{64}\.sqlite$/.test(e.name))found.push(f);}};
walk(path.join(persist,'d1'));fs.copyFileSync(base,found[0]);for(const s of ['-wal','-shm'])fs.rmSync(found[0]+s,{force:true});
mf=make();const RAW=await mf.getD1Database('DB');
if((await RAW.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='sqlite_stat1'").first()).n!==0)throw new Error('the database must have no statistics');
let seen=[];
const note=out=>{seen.push(out.meta.rows_read);return out;};
const statement=(sql,binds=[])=>({raw:()=>RAW.prepare(sql).bind(...binds),bind:(...next)=>statement(sql,next),all:async()=>note(await RAW.prepare(sql).bind(...binds).all()),first:async()=>note(await RAW.prepare(sql).bind(...binds).all()).results[0]??null});
const DB={prepare:sql=>statement(sql),batch:async items=>(await RAW.batch(items.map(item=>item.raw()))).map(note)},env={DB};
const table=[];
const measure=async(name,work,describe=()=>({}))=>{seen=[];const from=performance.now(),out=await work(),ms=Math.round(performance.now()-from);table.push({name,statements:seen.length,rows_read:seen.reduce((a,b)=>a+b,0),ms,...describe(out)});return out;};
// What `adminD1Programme` does around either read: the fence, the body, the fence again, one digest of the serialized body.
const snapshot=read=>async()=>{const open=await currentGeneration(env),body=await read(env,open.programmeRunId);await currentGeneration(env);const text=JSON.stringify(body);await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));return {text,body};};
const size=out=>({bytes:out.text.length,shows:out.body.films.reduce((n,f)=>n+f.shows.length,0)+(out.body.catalogFilms||[]).reduce((n,f)=>n+f.shows.length,0)});
await snapshot(readCompletedProgramme)();
await measure('today: completed read, replay finished',snapshot(readCompletedProgramme),size);
await measure('after the switch: sealed read',snapshot((e,r)=>readDocument(e,r,'programme')),size);
await RAW.prepare('UPDATE published_epg_generation SET discovery_replayed_at=NULL WHERE programme_run_id=?').bind(live).run();
await measure('today: completed read, during the carry-over',snapshot(readCompletedProgramme),size);
await measure('after the switch: sealed read, during the carry-over',snapshot((e,r)=>readDocument(e,r,'programme')),size);
for(const count of [1,25,MEMBERS])await measure('by-film read, '+count+' member Film'+(count>1?'s':''),()=>readAvailabilityByFilm(env,Array.from({length:count},(_,n)=>id(n)),{nowMs:NOW,budgetLimit:400}),out=>({shows:(out.films||[]).reduce((n,f)=>n+f.shows.length,0),status:out.reason||out.status}));
const presence=/prepare\('(SELECT channel_id AS channelId, [^']+)'\)/.exec(fs.readFileSync('src/admin/channels.js','utf8'))[1];
await measure('per-channel show count (/api/admin/channels), unchanged',()=>DB.prepare(presence).all(),out=>({channels:out.results.length}));
console.table(table);
await mf.dispose();
