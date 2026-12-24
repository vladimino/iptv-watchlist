// AIR-1037 (offline, no production operation): time of the Admin overview and of one queue page of each kind with the built Worker running INSIDE workerd over a local D1, one build after another on the same data.
//   node build.mjs && node scripts/air-1037-admin-overview-workerd.mjs <name>=<dist/server/index.js> ...
// The AIR-1024 / AIR-1025 gates run the bundle in node and reach D1 through Miniflare's proxy, where every prepare and bind is a blocking call: their times grow with the number of statements. Here each D1
// call is made by the Worker itself. D1_DELAY_MS adds that wait to every D1 call, to stand for the round trip to a remote database; OUT=<dir> keeps the answers for a comparison. Synthetic data of the
// AIR-1025 gate. Time on this machine is not production time.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';

const FILMS=15994,PEOPLE=241102,MEMBERS=390,CAST=40,POOL=9000,AT='2026-12-22T17:00:00.000Z';
const work=fs.mkdtempSync(path.join(os.tmpdir(),'air-1037-workerd-'));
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
${series(FILMS)} INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) SELECT ${film},'localization','provisional','wikidata','1','{}','Фильм '||n,'automatic','${AT}' FROM s WHERE n%60<>0;
${series(FILMS)} INSERT INTO catalog_enrichment_state (film_id,part,source,status,due_since,updated_at) SELECT ${film},'core','tmdb',CASE WHEN n%97=0 THEN 'needs_attention' ELSE 'complete' END,'${AT}','${AT}' FROM s;
${series(FILMS)} INSERT INTO film_alias (film_id,kind,value) SELECT ${film},'title','Alias '||n FROM s WHERE n%3<>0;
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
${series(POOL+355)} INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) SELECT ${person},'wikidata','Персона '||n,'1','{}','r','${AT}','${AT}' FROM s WHERE n%8<>0;
UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;
${series(PEOPLE)} INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT 'letterboxd_person','p'||printf('%06d',n),${person},1 FROM s;
UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run1',generation=5 WHERE id=1;
UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
COMMIT;`);
const actor=(n,k)=>{const p=String((n*(CAST+1)+k)*7919%POOL).padStart(6,'0');return {id:'actor/p'+p,name:'Person '+Number(p),original:'Person '+Number(p)};};
const document=JSON.stringify({runId:'run1',updatedAt:AT,films:Array.from({length:MEMBERS},(_,n)=>({id:'L'+n,tmdbId:String(100000+n),original:'Film '+n,title:'Film '+n,synopsis:'s'.repeat(2500),metadataAt:AT,directors:[actor(n,0)],actors:Array.from({length:10},(_,k)=>actor(n,k+1))}))});
for(let n=0;n*900000<document.length;n++)sqlite(`INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('run1','programme',${n},'${document.slice(n*900000,(n+1)*900000)}');`);

if(!process.argv[2])throw new Error('usage: <name>=<dist/server/index.js> ...');
const wrapper=file=>{
 const built=fs.readFileSync(file,'utf8').replace(/^export default /m,'const __default=').replace(/^export\s*\{[^}]*\};?/gm,'').replace(/^export\s+(?=(class|async|function|const))/gm,'');
 return built+`
;export default {async fetch(request,env){
 const seen=[],note=o=>{seen.push(o.meta.rows_read);return o;};
 const RAW=env.DB,wait=()=>new Promise(r=>setTimeout(r,${Number(process.env.D1_DELAY_MS||0)}));
 const st=(sql,binds=[])=>({raw:()=>RAW.prepare(sql).bind(...binds),bind:(...n)=>st(sql,n),all:async()=>{await wait();return note(await RAW.prepare(sql).bind(...binds).all());},first:async()=>{await wait();return note(await RAW.prepare(sql).bind(...binds).all()).results[0]??null;},run:async()=>{throw new Error('read only');}});
 const e={DB:{prepare:sql=>st(sql),batch:async items=>{await wait();return (await RAW.batch(items.map(i=>i.raw()))).map(note);}},BUCKET:{get:async()=>null,head:async()=>null}};
 ADMIN_SNAPSHOT_CACHE=null;
 const url=new URL(request.url);
 const response=await adminReadRoute(request,e,url);
 const body=await response.text();
 return new Response(body,{status:response.status,headers:{'x-statements':String(seen.length),'x-rows':String(seen.reduce((a,b)=>a+b,0))}});
}};`;
};
const persist=path.join(work,'persist');
const builds=process.argv.slice(2).map(item=>item.split('='));
const make=file=>{const script=path.join(work,'w.mjs');fs.writeFileSync(script,wrapper(file));return new Miniflare(Object.assign(convertV4MiniflareOptions({modules:true,scriptPath:script,modulesRoot:work,compatibilityDate:'2026-10-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'air-1037'}}),{resourcePersistencePath:persist}));};
let mf=make(builds[0][1]);await (await mf.getD1Database('DB')).prepare('SELECT 1').first();await mf.dispose();
const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory())walk(f);else if(/^[0-9a-f]{64}\.sqlite$/.test(e.name))found.push(f);}};
walk(path.join(persist,'d1'));if(found.length!==1)throw new Error('expected one D1 file');
fs.copyFileSync(base,found[0]);for(const s of ['-wal','-shm'])fs.rmSync(found[0]+s,{force:true});
const paths=['/api/admin/overview','/api/admin/people?queue=localization-missing','/api/admin/films?queue=localization-missing'];
for(const [name,file] of builds){
 mf=make(file);
 for(const p of paths){
  const times=[];let h,body;
  for(let i=0;i<8;i++){const from=performance.now();const r=await mf.dispatchFetch('http://admin.test'+p);body=await r.text();h=r.headers;if(r.status!==200)throw new Error(body.slice(0,2000));if(i>0)times.push(performance.now()-from);}
  times.sort((a,b)=>a-b);
  fs.writeFileSync((process.env.OUT||work)+'/'+name+'-'+paths.indexOf(p)+'.json',body);
  console.log(name,p,h.get('x-statements'),h.get('x-rows'),'median',times[3]|0,'min',times[0]|0,'max',times[6]|0);
 }
 await mf.dispose();
}
