// AIR-1025 measurement gate (ADR 0273 section 7; offline, no production operation): D1 statements, `rows_read` and time of the Admin routes this slice changes, and of the same routes of the baseline builds,
// over one disposable local workerd D1 (Miniflare) built from the current migration chain.
//   node build.mjs && node scripts/air-1025-admin-live-person-workerd.mjs <name>=<baseline dist/server/index.js> ...
// Synthetic, production-shaped: the data of the AIR-1024 gate (390 programme members of one director and 40 actors, one of them 395; 241,102 Persons), with a stored Russian source name for seven Persons of
// eight. No sqlite_stat1. The bundles run in a node context over the workerd binding: time on this machine is not production time and excludes Worker startup.
// AIR-1037: INSIDE_WORKERD=1 runs each build INSIDE workerd instead (name every build, the current one too: new=dist/server/index.js). Above, every prepare and bind is a blocking call into Miniflare's proxy, so times
// grow with the number of statements; inside, the Worker makes each D1 call itself. D1_DELAY_MS adds a wait to every D1 call, to stand for a remote round trip; OUT=<dir> keeps the answers for a comparison.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';

const FILMS=15994,PEOPLE=241102,MEMBERS=390,CAST=40,POOL=9000,AT='2026-12-22T17:00:00.000Z';
const work=fs.mkdtempSync(path.join(os.tmpdir(),'air-1025-workerd-'));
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

const persist=path.join(work,'persist'),script=path.join(work,'w.mjs');fs.writeFileSync(script,'export default {fetch(){return new Response("ok")}}');
const make=(file=script)=>new Miniflare(Object.assign(convertV4MiniflareOptions({modules:true,scriptPath:file,modulesRoot:work,compatibilityDate:'2026-10-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'air-1025'}}),{resourcePersistencePath:persist}));
let mf=make();await (await mf.getD1Database('DB')).prepare('SELECT 1').first();await mf.dispose();
const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory())walk(f);else if(/^[0-9a-f]{64}\.sqlite$/.test(e.name))found.push(f);}};
walk(path.join(persist,'d1'));if(found.length!==1)throw new Error('expected one D1 file');
fs.copyFileSync(base,found[0]);for(const s of ['-wal','-shm'])fs.rmSync(found[0]+s,{force:true});
if(process.env.INSIDE_WORKERD){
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
const builds=process.argv.slice(2).map(item=>item.split('='));
const inside=path.join(work,'inside.mjs');
const paths=['/api/admin/overview','/api/admin/people?queue=localization-missing','/api/admin/films?queue=localization-missing'];
for(const [name,file] of builds){
 fs.writeFileSync(inside,wrapper(file));mf=make(inside);
 for(const p of paths){
  const times=[];let h,body;
  for(let i=0;i<8;i++){const from=performance.now();const r=await mf.dispatchFetch('http://admin.test'+p);body=await r.text();h=r.headers;if(r.status!==200)throw new Error(body.slice(0,2000));if(i>0)times.push(performance.now()-from);}
  times.sort((a,b)=>a-b);
  fs.writeFileSync((process.env.OUT||work)+'/'+name+'-'+paths.indexOf(p)+'.json',body);
  console.log(name,p,h.get('x-statements'),h.get('x-rows'),'median',times[3]|0,'min',times[0]|0,'max',times[6]|0);
 }
 await mf.dispose();
}
 process.exit(0);
}
mf=make();const RAW=await mf.getD1Database('DB');
let seen=[];
const note=out=>{seen.push(out.meta.rows_read);return out;};
const statement=(sql,binds=[])=>({raw:()=>RAW.prepare(sql).bind(...binds),bind:(...next)=>statement(sql,next),all:async()=>note(await RAW.prepare(sql).bind(...binds).all()),first:async()=>note(await RAW.prepare(sql).bind(...binds).all()).results[0]??null,run:async()=>{throw new Error('read only');}});
const env={DB:{prepare:sql=>statement(sql),batch:async items=>(await RAW.batch(items.map(item=>item.raw()))).map(note)}};
const routes=file=>{
 const built=fs.readFileSync(file,'utf8');
 const context=vm.createContext({console,crypto:webcrypto,TextEncoder,TextDecoder,URL,URLSearchParams,Response,Request,Headers,fetch:async()=>{throw new Error('no network');},setTimeout,clearTimeout,AbortController,AbortSignal,atob,btoa,structuredClone});
 vm.runInContext(built.replace(/^export default /m,'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm,'').replace(/^export\s+/gm,'')+'\nglobalThis.__route=adminReadRoute;',context,{filename:file});
 return async pathname=>{
  // A cold isolate: the held snapshot projection is dropped before every request.
  vm.runInContext('ADMIN_SNAPSHOT_CACHE=null',context);
  const url=new URL('https://admin.test'+pathname);
  const response=await context.__route(new context.Request(url),{...env,BUCKET:{get:async()=>null,head:async()=>null}},url);
  return {status:response.status,body:await response.json()};
 };
};
const table=[];
const measure=async(build,route,name,pathname)=>{
 const times=[];let answer;
 for(let i=0;i<3;i++){seen=[];const from=performance.now();answer=await route(pathname);times.push(Math.round(performance.now()-from));}
 if(answer.status!==200)throw new Error(build+' '+name+' '+answer.status+' '+JSON.stringify(answer.body));
 table.push({build,name,statements:seen.length,rows_read:seen.reduce((a,b)=>a+b,0),ms:times.sort((a,b)=>a-b)[1],items:answer.body.items?.length,counts:answer.body.counts});
 return answer.body;
};
const builds=[...process.argv.slice(2).map(item=>item.split('=')),['AIR-1025','dist/server/index.js']];
for(const [build,file] of builds){
 const route=routes(file);
 await measure(build,route,'overview','/api/admin/overview');
 for(const queue of ['localization-missing','localization-provisional','localization-conflict','external-id-conflict'])await measure(build,route,'queue page '+queue,'/api/admin/people?queue='+queue);
 const first=await route('/api/admin/people?queue=localization-provisional');
 if(build==='AIR-1025'&&first.body.nextCursor)await measure(build,route,'queue page 2','/api/admin/people?queue=localization-provisional&cursor='+encodeURIComponent(first.body.nextCursor));
 await measure(build,route,'queue search','/api/admin/people?queue=localization-missing&q=person');
}
console.log(JSON.stringify(table));
await mf.dispose();
