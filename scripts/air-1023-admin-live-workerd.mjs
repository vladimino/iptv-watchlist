// AIR-1023 cost evidence (offline, no production operation): statements and `rows_read` of the Admin live reader of ADR 0273 over a disposable local workerd D1 (Miniflare) built from the current migration chain.
//   node scripts/air-1023-admin-live-workerd.mjs
// Synthetic. 387 programme members; every Film has one director and a cast of 40 (one of them 395), over a pool of Persons; 15,400 Films and 241,102 Persons in all. No sqlite_stat1. Time on this machine is not production time.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import * as Live from '../src/admin-live-reader.js';
import {readOnly} from './admin-live-conflict-count.mjs';
import {PROGRAMME_CREDITS_SQL,programmeHolders} from '../src/film-person-authority.js';

const FILMS=15400,PEOPLE=241102,MEMBERS=387,CAST=40,POOL=9000,AT='2026-12-22T17:00:00.000Z';
const work=fs.mkdtempSync(path.join(os.tmpdir(),'air-1023-workerd-'));
process.on('exit',()=>{try{fs.rmSync(work,{recursive:true,force:true});}catch{/* best effort */}});
const base=path.join(work,'base.sqlite');
const sqlite=text=>{const r=sqliteSync(['-bail',base],{input:text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
sqlite(fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)).sort().map(n=>fs.readFileSync('migrations/'+n,'utf8')).join('\n'));
const series=(n,from=0)=>`WITH RECURSIVE s(n) AS (SELECT ${from} UNION ALL SELECT n+1 FROM s WHERE n<${from+n-1})`;
const person="'person:actor/p'||printf('%06d',n)",film="'film:'||printf('%06d',n)";
sqlite(`BEGIN;
UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
${series(FILMS)} INSERT INTO film (id,contract_version,original_title,updated_at) SELECT ${film},1,'Film '||n,'${AT}' FROM s;
${series(FILMS)} INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) SELECT ${film},'letterboxd','L'||n,1,0 FROM s;
${series(FILMS)} INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) SELECT ${film},'tmdb',CAST(100000+n AS TEXT),1,0 FROM s;
${series(FILMS)} INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) SELECT ${film},1,2000,'[]','{}','${AT}' FROM s;
${series(FILMS)} INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) SELECT ${film},'localization','provisional','wikidata','1','{}','Фильм '||n,'automatic','${AT}' FROM s;
${series(PEOPLE)} INSERT INTO person (id,role_id,contract_version,updated_at) SELECT ${person},'actor/p'||printf('%06d',n),1,'${AT}' FROM s;
${series(PEOPLE)} INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) SELECT ${person},${person},'letterboxd','${AT}','${AT}' FROM s;
${series(PEOPLE)} INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) SELECT ${person},${person},'name','Person '||n,'letterboxd','credit','${AT}' FROM s;
${series(PEOPLE)} INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) SELECT ${person},${person},'letterboxd_person','p'||printf('%06d',n),1,0,'letterboxd','credit','${AT}','{}' FROM s;
COMMIT;`);
// Film n: one director and CAST actors, taken from a pool of POOL Persons; film 0 has 395 actors.
sqlite(`BEGIN;
${series(MEMBERS)},c(k) AS (SELECT 0 UNION ALL SELECT k+1 FROM c WHERE k<${CAST}) INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT 'film:'||printf('%06d',n),'person:actor/p'||printf('%06d',(n*${CAST+1}+k)*7919%${POOL}),'person:actor/p'||printf('%06d',(n*${CAST+1}+k)*7919%${POOL}),CASE WHEN k=0 THEN 'director' ELSE 'actor' END,'legacy',k,NULL,NULL,'${AT}' FROM s,c;
${series(355)} INSERT OR IGNORE INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT 'film:000000','person:actor/p'||printf('%06d',${POOL}+n),'person:actor/p'||printf('%06d',${POOL}+n),'actor','legacy',100+n,NULL,NULL,'${AT}' FROM s;
INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run1','published','${AT}','${'b'.repeat(64)}','${AT}');
${series(MEMBERS)} INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) SELECT 'run1','programme',n,'L'||n FROM s;
UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;
${series(PEOPLE)} INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT 'letterboxd_person','p'||printf('%06d',n),${person},1 FROM s;
UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run1',generation=5 WHERE id=1;
UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
COMMIT;`);
const document=JSON.stringify({runId:'run1',updatedAt:AT,films:Array.from({length:MEMBERS},(_,n)=>({id:'L'+n,tmdbId:String(100000+n),original:'Film '+n,title:'Film '+n,synopsis:'s'.repeat(3300),directors:[],actors:[]}))});
for(let n=0;n*900000<document.length;n++)sqlite(`INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('run1','programme',${n},'${document.slice(n*900000,(n+1)*900000)}');`);

const persist=path.join(work,'persist'),script=path.join(work,'w.mjs');fs.writeFileSync(script,'export default {fetch(){return new Response("ok")}}');
const make=()=>new Miniflare(Object.assign(convertV4MiniflareOptions({modules:true,scriptPath:script,modulesRoot:work,compatibilityDate:'2026-10-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'air-1023'}}),{resourcePersistencePath:persist}));
let mf=make();await (await mf.getD1Database('DB')).prepare('SELECT 1').first();await mf.dispose();
const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory())walk(f);else if(/^[0-9a-f]{64}\.sqlite$/.test(e.name))found.push(f);}};
walk(path.join(persist,'d1'));if(found.length!==1)throw new Error('expected one D1 file');
fs.copyFileSync(base,found[0]);for(const s of ['-wal','-shm'])fs.rmSync(found[0]+s,{force:true});
mf=make();const RAW=await mf.getD1Database('DB');
let seen=[];
const note=out=>{seen.push(out.meta.rows_read);return out;};
const statement=(sql,binds=[])=>({raw:()=>RAW.prepare(sql).bind(...binds),bind:(...next)=>statement(sql,next),all:async()=>note(await RAW.prepare(sql).bind(...binds).all()),first:async()=>note(await RAW.prepare(sql).bind(...binds).all()).results[0]??null,run:async()=>{throw new Error('read only');}});
const env={DB:{prepare:sql=>statement(sql),batch:async items=>(await RAW.batch(items.map(item=>item.raw()))).map(note)}};
const table=[];
const measure=async(name,run,size=out=>out.items.length)=>{seen=[];const from=performance.now(),out=await run(),ms=Math.round(performance.now()-from);table.push({name,statements:seen.length,rows_read:seen.reduce((a,b)=>a+b,0),items:size(out),ms,...(out.unavailable&&Object.keys(out.unavailable).length?{unavailable:Object.keys(out.unavailable).join()}:{})});return out;};

await measure('programme Films, whole, one gate',()=>Live.readAdminLiveProgramme(env,{kind:'film'}));
await measure('programme People (10-actor cap), whole, one gate',()=>Live.readAdminLiveProgramme(env,{kind:'person'}));
const page=await measure('programme People keyset page (keys only)',()=>Live.readAdminLivePopulation(env,{kind:'person'}));
await measure('programme People page facts (500)',()=>Live.readAdminLivePeople(env,page.items.map(item=>item.personId),{runId:'run1'}));
await measure('programme credit rows statement alone',async()=>{const rows=(await env.DB.prepare(PROGRAMME_CREDITS_SQL).bind(JSON.stringify(Array.from({length:MEMBERS},(_,n)=>'film:'+String(n).padStart(6,'0')))).all()).results;return {items:programmeHolders(rows)};});
await measure('all credit holders of the programme Films, no actor cap',async()=>({items:(await env.DB.prepare("SELECT DISTINCT c.person_id FROM json_each(?) f CROSS JOIN film_person_credit_record c ON c.film_id=f.value").bind(JSON.stringify(Array.from({length:MEMBERS},(_,n)=>'film:'+String(n).padStart(6,'0')))).all()).results}));
for(const kind of ['film','person'])for(const after of [null,kind==='film'?'film:010000':'person:actor/p200000']){
 const keys=await measure('all '+kind+' keyset page after '+after,()=>Live.readAdminLivePopulation(env,{kind,population:'all',after}));
 await measure('all '+kind+' page facts (500)',()=>kind==='film'?Live.readAdminLiveFilms(env,keys.items):Live.readAdminLivePeople(env,keys.items.map(item=>item.personId)));
}
await measure('conflict count for the owner, read-only guard',()=>Live.countAdminLiveConflictAdditions(readOnly(env)),out=>out.films.population+out.people.population);
console.log(JSON.stringify(table,null,1));
for(const [name,text] of [['all Films',"SELECT f.id AS id FROM film f WHERE f.id>'film:010000' AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) ORDER BY f.id LIMIT 501"],['all People',"SELECT p.id AS person_id FROM person p WHERE p.id>'person:actor/p200000' AND EXISTS (SELECT 1 FROM person_record r WHERE r.person_id=p.id) ORDER BY p.id LIMIT 501"]])
 console.log(name+': '+(await RAW.prepare('EXPLAIN QUERY PLAN '+text).all()).results.map(row=>row.detail).join(' | '));
await mf.dispose();
