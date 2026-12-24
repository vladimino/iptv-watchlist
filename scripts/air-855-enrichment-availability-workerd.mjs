// AIR-855 cost evidence (offline, no production operation): statements and `rows_read` of one Catalog Enrichment pick's relevance facts, before and after the switch of the availability read to `film.id`, on a disposable local
// workerd D1 (Miniflare) built from the current migration chain with a synthetic catalog of the production SHAPE: 15,400 Films, 1,500 redirects, five stored generations of 19,200 rows (1,900 sealed, the rest Discovery) over
// 7,300 Films. Only a Film without a personal fact is asked for availability, so each pick size is run with none, half and all of its Films on the Watchlist. 'whole' classifies every Film of the pick; 'lazy' is the drain's pick, which
// stops at the next live and the next background Film of each of its kinds (the order of the pick is its due order here). The two one-class rows are its worst case: a class with no Film in the pick is proven only by the whole pick.
//   git show <commit before the switch>:src/catalog-enrichment-drain.js > src/air-855-before.tmp.js
//   AIR855_BEFORE=../src/air-855-before.tmp.js node scripts/air-855-enrichment-availability-workerd.mjs     (delete the copy afterwards)
// No sqlite_stat1 exists in the database, as in production. The numbers are recorded in docs/evidence/catalog-enrichment/.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import {classifyToHeads,relevanceFacts} from '../src/catalog-enrichment-drain.js';
import {availabilityPriorityFacts} from '../src/catalog-enrichment-availability.js';
import {readAvailabilityByFilm} from '../src/availability-reader.js';
const before=process.env.AIR855_BEFORE?(await import(process.env.AIR855_BEFORE)).relevanceFacts:null;

const FILMS=15400,REDIRECTS=1500,RUNS=5,ROWS=19200,SEALED=1900,WITH_SHOWS=7300,H=3600000,NOW=Date.parse('2026-12-22T19:00:00Z'),AT='2026-12-22T17:00:00.000Z';
const work=fs.mkdtempSync(path.join(os.tmpdir(),'air-855-workerd-'));
process.on('exit',()=>{try{fs.rmSync(work,{recursive:true,force:true});}catch{/* best effort */}});
const base=path.join(work,'base.sqlite');
const sqlite=text=>{const r=sqliteSync(['-bail',base],{input:text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
sqlite(fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)).sort().map(n=>fs.readFileSync('migrations/'+n,'utf8')).join('\n'));
const id=n=>'film:'+String(n).padStart(6,'0'),old=n=>'film:old'+String(n).padStart(5,'0');
const fill=(into,rows)=>{for(let i=0;i<rows.length;i+=400)sqlite(`BEGIN;INSERT INTO ${into} VALUES ${rows.slice(i,i+400).join(',')};COMMIT;`);};
const range=(n,f)=>Array.from({length:n},(_,i)=>f(i));
fill('film (id,contract_version,updated_at)',[...range(FILMS,n=>`('${id(n)}',1,'${AT}')`),...range(REDIRECTS,n=>`('${old(n)}',1,'${AT}')`)]);
fill('canonical_revision (kind,id,revision,updated_at)',range(FILMS,n=>`('film','${id(n)}',3,'${AT}')`));
fill('film_external_id (film_id,scheme,value,trusted,conflicting)',range(FILMS,n=>`('${id(n)}','tmdb','${100000+n}',1,0),('${id(n)}','letterboxd','L${n}',1,0)`));
// one redirect in five is the second hop of a chain
fill('film_redirect (from_id,to_film_id,at)',range(REDIRECTS,n=>`('${old(n)}','${n%5===4?old(n-1):id(n*7%FILMS)}','${AT}')`));
const ownerOf=n=>n%5===4?(n-1)*7%FILMS:n*7%FILMS;
fill('published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at)',range(RUNS,r=>`('run-${r}','published','2026-12-${18+r}T16:00:00.000Z','${'b'.repeat(64)}','2026-12-${18+r}T16:00:00.000Z','2026-12-${18+r}T17:00:00.000Z')`));
for(let r=0;r<RUNS;r++)fill('published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id)',range(ROWS,k=>{
 // even Films have shows (two or three each); one row in sixty is stored on a merged Film
 const film=(k*7907%WITH_SHOWS)*2,sealed=k<SEALED,merged=k%60===0,owner=merged?ownerOf(k%REDIRECTS):film;
 return `('run-${r}','${sealed?'L'+owner:'tmdb_'+(100000+owner)}','ch${k}',${NOW+(r-RUNS+1)*24*H-72*H+((k*104729)%(144*60))*60000},NULL,'C',NULL,'${sealed?'title_year':'discovery'}',NULL,${sealed?"'L"+owner+"'":'NULL'},'${100000+owner}','${merged?old(k%REDIRECTS):id(film)}')`;
}));
fill('published_epg_member (programme_run_id,kind,ordinal,film_id)',range(RUNS*390,n=>`('run-${n/390|0}','programme',${n%390},'L${(n%390)*2}')`));
const run='run-'+(RUNS-1);
sqlite(`UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${run}',generation=5 WHERE id=1;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`);
if(sqlite("SELECT COUNT(*) FROM sqlite_master WHERE name='sqlite_stat1';").trim()!=='0')throw new Error('the database must have no statistics');

const persist=path.join(work,'persist'),script=path.join(work,'w.mjs');fs.writeFileSync(script,'export default {fetch(){return new Response("ok")}}');
const make=()=>new Miniflare(Object.assign(convertV4MiniflareOptions({modules:true,scriptPath:script,modulesRoot:work,compatibilityDate:'2026-10-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'air-855'}}),{resourcePersistencePath:persist}));
let mf=make();await (await mf.getD1Database('DB')).prepare('SELECT 1').first();await mf.dispose();
const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory())walk(f);else if(/^[0-9a-f]{64}\.sqlite$/.test(e.name))found.push(f);}};
walk(path.join(persist,'d1'));fs.copyFileSync(base,found[0]);for(const s of ['-wal','-shm'])fs.rmSync(found[0]+s,{force:true});
mf=make();const RAW=await mf.getD1Database('DB');
// a binding that counts what D1 reports for every statement, `first()` included
let cost;
const tally=(sql,params,meta)=>{cost.statements++;cost.rows_read+=meta.rows_read;cost.rows_written+=meta.rows_written;cost.ms+=meta.duration;cost.bytes=Math.max(cost.bytes,new TextEncoder().encode(sql+params.map(String).join('')).length);if(/published_epg_(member|authority)/.test(sql)&&!/film_redirect/.test(sql))cost.epg+=meta.rows_read;};
const bound=(sql,params)=>({sql,params,raw:RAW.prepare(sql).bind(...params),async all(){cost.trips++;const out=await this.raw.all();tally(sql,params,out.meta);return out;},async first(){return (await this.all()).results[0]??null;}});
const DB={prepare:sql=>({bind:(...params)=>bound(sql,params),all:()=>bound(sql,[]).all(),first:()=>bound(sql,[]).first()}),
 async batch(list){cost.trips++;const out=await RAW.batch(list.map(item=>item.raw));out.forEach((answer,index)=>tally(list[index].sql,list[index].params,answer.meta));return out;}};
const table=[];
const measure=async(name,films,work)=>{cost={statements:0,trips:0,rows_read:0,rows_written:0,ms:0,bytes:0,epg:0};const known=await work();table.push({name,films,statements:cost.statements,trips:cost.trips,rows_read:cost.rows_read,ms:Math.round(cost.ms),largest:cost.bytes,...known});if(cost.rows_written)throw new Error('a read wrote');return cost;};
// three kinds of Film, as ADR 0280 gives a universal pick: the core stream's own, the window's Films that lack core and the others. `kinds` 1 is a pick of one kind.
const lazy=async(ids,kinds=3)=>{const facts=await relevanceFacts({DB},ids,{universal:true,occurrences:{state:'absent'},availability:false});const kindAt=new Map(ids.map((filmId,k)=>[filmId,(k/7|0)%kinds]));
 const head=await classifyToHeads({DB},ids.map(filmId=>({filmId})),facts,true,entry=>kindAt.get(entry.filmId));return {classified:head.length,asked:head.filter(e=>facts.get(e.filmId).personal===false).length};};
const split=values=>({live:values.filter(v=>v===true).length,none:values.filter(v=>v===false).length,unknown:values.filter(v=>v===null).length});
// a pick: distinct due Films spread over the catalog, half of them with shows
const pick=n=>range(n,k=>id((k*3571+11)%FILMS));
const onWatchlist=async ids=>{await RAW.prepare('DELETE FROM watchlist_film').run();if(ids.length)await RAW.prepare("INSERT INTO watchlist_film (film_id,updated_at) SELECT value,? FROM json_each(?)").bind(AT,JSON.stringify(ids)).run();};
const factsOf=async(read,ids)=>{const facts=await read({DB},ids,{universal:true,occurrences:{state:'absent'}});const asked=ids.filter(i=>facts.get(i).personal===false);return {asked:asked.length,...split(asked.map(i=>facts.get(i).available))};};
for(const n of [1,12,50,100,300,500]){
 const ids=pick(n);
 for(const [mix,personal] of [['none personal',[]],['half personal',ids.filter((_,k)=>k%2)],['all personal',ids]]){
  await onWatchlist(personal);
  if(before)await measure('pick before, '+mix,n,()=>factsOf(before,ids));
  await measure('pick whole, '+mix,n,()=>factsOf(relevanceFacts,ids));
  await measure('pick lazy, one kind, '+mix,n,()=>lazy(ids,1));
  await measure('pick lazy, three kinds, '+mix,n,()=>lazy(ids));
 }
 await onWatchlist([]);
 await measure('replaced read, two statements',n,async()=>{const pin=await DB.prepare("SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND programme_run_id IS NOT NULL").first();
  await DB.prepare("SELECT DISTINCT film_id FROM published_epg_member WHERE programme_run_id=? AND kind IN ('programme','watchlist') AND film_id IN (SELECT value FROM json_each(?))").bind(pin.programme_run_id,JSON.stringify(ids)).all();return {};});
 // worst cases of the lazy pick: every Film has a show (no background to find), no Film has one (no live to find)
 const hasShow=pick(3*n+40).filter(i=>Number(i.slice(5))%2===0&&Number(i.slice(5))<2*WITH_SHOWS),noShow=pick(3*n+40).filter(i=>Number(i.slice(5))%2===1);
 for(const [mix,list] of [['every Film has a show',hasShow],['no Film has a show',noShow]]){if(list.length<n)throw new Error('pool');await measure('pick lazy, '+mix,n,()=>lazy(list.slice(0,n)));}
 await measure('by film alone',n,async()=>split([...(await availabilityPriorityFacts({DB},ids)).values()]));
}
for(const size of [12,16,25,50,75,100])await measure('one by-film read of '+size,size,async()=>{const out=await readAvailabilityByFilm({DB},pick(size),{nowMs:0,perFilmMax:1});return {status:out.status,reason:out.reason};});
await RAW.prepare('UPDATE published_epg_generation SET discovery_replayed_at=NULL WHERE programme_run_id=?').bind(run).run();
await measure('by film alone, replay not finished',300,async()=>split([...(await availabilityPriorityFacts({DB},pick(300))).values()]));
console.table(table);
if(process.env.AIR855_OUT)fs.writeFileSync(process.env.AIR855_OUT,JSON.stringify(table,null,1));
await mf.dispose();
