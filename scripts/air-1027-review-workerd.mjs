// AIR-1027 cost evidence (offline, no production operation): statements, `rows_read` and time of the Admin title review routes over a disposable local workerd D1 (Miniflare).
// The real Worker bundle answers; a wrapper counts its D1 work. Run it over two builds to compare a change with its baseline:
//   npm run build && node scripts/air-1027-review-workerd.mjs <path to dist/server/index.js> [<path to the baseline bundle>]
// Synthetic, production-shaped: 390 programme members of 16,000 Films, the measured Film with 43 alias rows and a stored owner history. No sqlite_stat1. Time on this machine is not production time.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import './admin-live-domain.mjs';
import * as Live from '../src/admin-live-reader.js';
import {loadSnapshotReviews} from '../src/owner-review-d1.js';

const FILMS=16000,PEOPLE=40000,MEMBERS=390,CAST=40,POOL=9000,TARGET=5,AT='2026-12-22T17:00:00.000Z';
const bundles=process.argv.slice(2);if(!bundles.length)bundles.push('dist/server/index.js');
const work=fs.mkdtempSync(path.join(os.tmpdir(),'air-1027-workerd-'));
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
${series(FILMS)} INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'film',${film},1,'${AT}' FROM s WHERE true ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;
${series(FILMS)} INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) SELECT ${film},'letterboxd','L'||n,1,0 FROM s;
${series(FILMS)} INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) SELECT ${film},'tmdb',CAST(100000+n AS TEXT),1,0 FROM s;
${series(FILMS)} INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) SELECT ${film},1,2000,'[]','{}','${AT}' FROM s;
${series(FILMS)} INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) SELECT ${film},'localization','provisional','wikidata','1','{"sources":[]}','Фильм '||n,'automatic','${AT}' FROM s;
${series(11000)} INSERT INTO film_alias (film_id,kind,value,provenance_json) SELECT ${film},'title','Название '||n,'{"source":"letterboxd"}' FROM s;
${series(42)} INSERT INTO film_alias (film_id,kind,value,provenance_json) SELECT 'film:'||printf('%06d',${TARGET}),'title','Вариант '||n,'{"source":"programme"}' FROM s;
${series(PEOPLE)} INSERT INTO person (id,role_id,contract_version,updated_at) SELECT ${person},'actor/p'||printf('%06d',n),1,'${AT}' FROM s;
${series(PEOPLE)} INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) SELECT ${person},${person},'letterboxd','${AT}','${AT}' FROM s;
${series(PEOPLE)} INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) SELECT ${person},${person},'name','Person '||n,'letterboxd','credit','${AT}' FROM s;
COMMIT;`);
sqlite(`BEGIN;
${series(MEMBERS)},c(k) AS (SELECT 0 UNION ALL SELECT k+1 FROM c WHERE k<${CAST}) INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT 'film:'||printf('%06d',n),'person:actor/p'||printf('%06d',(n*${CAST+1}+k)*7919%${POOL}),'person:actor/p'||printf('%06d',(n*${CAST+1}+k)*7919%${POOL}),CASE WHEN k=0 THEN 'director' ELSE 'actor' END,'legacy',k,NULL,NULL,'${AT}' FROM s,c;
INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run1','published','${AT}','${'b'.repeat(64)}','${AT}');
${series(MEMBERS)} INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) SELECT 'run1','programme',n,'L'||n FROM s;
UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;
UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run1',generation=5 WHERE id=1;
UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
COMMIT;`);
const document=JSON.stringify({runId:'run1',updatedAt:AT,watchlistCount:MEMBERS,films:Array.from({length:MEMBERS},(_,n)=>({id:'L'+n,tmdbId:String(100000+n),original:'Film '+n,title:'Фильм '+n,synopsis:'s'.repeat(3300),directors:[],actors:[],shows:[]})),people:{directors:[],actors:[]},stats:{}});
for(let n=0;n*900000<document.length;n++)sqlite(`INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('run1','programme',${n},'${document.slice(n*900000,(n+1)*900000)}');`);

const wrapper=`import worker from './bundle.js';
export default {async fetch(request,env,ctx){
 const stats={statements:0,rows_read:0},RAW=env.DB;
 const note=out=>{stats.rows_read+=out.meta.rows_read||0;return out;};
 const statement=(sql,binds=[])=>({raw$:()=>RAW.prepare(sql).bind(...binds),bind:(...next)=>statement(sql,next),all:async()=>{stats.statements++;return note(await RAW.prepare(sql).bind(...binds).all());},first:async column=>{stats.statements++;const row=note(await RAW.prepare(sql).bind(...binds).all()).results[0]??null;return column&&row?row[column]:row;},run:async()=>{stats.statements++;return note(await RAW.prepare(sql).bind(...binds).run());},raw:async()=>{stats.statements++;return RAW.prepare(sql).bind(...binds).raw();}});
 const DB={prepare:sql=>statement(sql),batch:async items=>{stats.statements+=items.length;return (await RAW.batch(items.map(item=>item.raw$()))).map(note);},withSession(){return this;}};
 const response=await worker.fetch(request,{...env,DB},ctx);
 const body=await response.text();
 return Response.json({status:response.status,body,statements:stats.statements,rows_read:stats.rows_read});
}};`;
const table=[];
for(const [index,bundle] of bundles.entries()){
 const dir=path.join(work,'w'+index);fs.mkdirSync(dir);
 fs.copyFileSync(bundle,path.join(dir,'bundle.js'));fs.writeFileSync(path.join(dir,'w.js'),wrapper);
 const persist=path.join(dir,'persist');
 const make=()=>new Miniflare(Object.assign(convertV4MiniflareOptions({modules:[{type:'ESModule',path:path.join(dir,'w.js')},{type:'ESModule',path:path.join(dir,'bundle.js')}],modulesRoot:dir,compatibilityDate:'2026-10-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'air-1027'},r2Buckets:['BUCKET']}),{resourcePersistencePath:persist}));
 let mf=make();await (await mf.getD1Database('DB')).prepare('SELECT 1').first();await mf.dispose();
 const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory())walk(f);else if(/^[0-9a-f]{64}\.sqlite$/.test(e.name))found.push(f);}};
 walk(path.join(persist,'d1'));if(found.length!==1)throw new Error('expected one D1 file');
 fs.copyFileSync(base,found[0]);for(const s of ['-wal','-shm'])fs.rmSync(found[0]+s,{force:true});
 mf=make();
 const call=async(name,url,init)=>{const from=performance.now();const out=await (await mf.dispatchFetch('https://iptv.example'+url,init)).json(),ms=Math.round(performance.now()-from);const body=JSON.parse(out.body);table.push({bundle:index?'baseline':'branch',name,status:out.status,statements:out.statements,rows_read:out.rows_read,ms,answer:body.review?.state??body.item?.titleReview?.filmId??body.reason??(body.ok?'ok':body.error??body.verdict?.verdict??null)});return body;};
 const card='/api/admin/film-id/'+encodeURIComponent('film:'+String(TARGET).padStart(6,'0'));
 const post=command=>({method:'POST',headers:{'Content-Type':'application/json',Origin:'https://iptv.example','Cf-Access-Jwt-Assertion':'owner','X-IPTV-Admin-Action':'film_title_review'},body:JSON.stringify(command)});
 let first=await call('card with review, first request',card);
 await call('card with review, warm',card);
 if(!first.review?.item){console.error(JSON.stringify(first.review));}
 else{
  let version=first.review.item.titleReview.version;
  for(let n=0;n<6;n++){
   const written=await call('title review POST '+(n+1),'/api/admin/films/L'+TARGET+'/title-review',post({filmId:first.review.item.id,requestId:'req-'+n,mode:'manual',value:'Моё название '+n,basis:'основание '.repeat(20),expectedVersion:version}));
   version=written.version;
  }
  await call('card with review after writes',card);
 }
 // the review record alone (owner reviews, then the point read), from the source of this tree, over the same D1 after the writes
 if(!index){
  const RAW=await mf.getD1Database('DB');let statements=0,rows=0;
  const note=out=>{rows+=out.meta.rows_read||0;return out;};
  const statement=(sql,binds=[])=>({raw$:()=>RAW.prepare(sql).bind(...binds),bind:(...next)=>statement(sql,next),all:async()=>{statements++;return note(await RAW.prepare(sql).bind(...binds).all());},first:async()=>{statements++;return note(await RAW.prepare(sql).bind(...binds).all()).results[0]??null;}});
  const env={DB:{prepare:sql=>statement(sql),batch:async items=>{statements+=items.length;return (await RAW.batch(items.map(item=>item.raw$()))).map(note);}}};
  for(const [name,run] of [['owner reviews alone',()=>loadSnapshotReviews(env)],['member point read alone',()=>Live.readAdminLiveReview(env,{filmId:'film:'+String(TARGET).padStart(6,'0')})]]){
   statements=0;rows=0;const from=performance.now(),out=await run();
   table.push({bundle:'branch',name,statements,rows_read:rows,ms:Math.round(performance.now()-from),answer:out?.state??(out?.present?'present':null)});
  }
 }
 await mf.dispose();
}
console.log(JSON.stringify(table,null,1));
