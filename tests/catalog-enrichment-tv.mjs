// AIR-1299 (ADR 0327): Catalog Enrichment of a Film admitted as TMDB TV, on the real migrated schema, producer and drain. Synthetic pages and TMDB bodies; no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import {tools,lbPage,movie,res} from './catalog-enrichment-fixtures.mjs';
import * as P from '../src/catalog-enrichment-plan.js';
import * as SRC from '../src/catalog-enrichment-sources.js';
import * as S from '../src/catalog-enrichment-store.js';
import * as PR from '../src/catalog-enrichment-producer.js';
import * as D from '../src/catalog-enrichment-drain.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrichment-tv-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||text);return r;};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};

// ---- the anchor ----
const claim=(scheme,value,over={})=>({scheme,value,trusted:1,conflicting:0,otherOwner:false,retired:false,...over});
{
 const tv=P.computeAnchors([claim('letterboxd','abc'),claim('tmdb_tv','603')]);
 assert.deepEqual(tv.tmdb,{scheme:'tmdb',value:'tv:603'});
 assert.deepEqual(P.applicableSources(tv),['letterboxd','tmdb','wikidata']);
 const films=P.computeAnchors([claim('letterboxd','abc'),claim('tmdb','603')]);
 assert.deepEqual(P.computeAnchors([claim('letterboxd','abc'),claim('tmdb','603'),claim('tmdb_tv','9')]),films,'a trusted movie claim wins and the movie anchor set is unchanged');
 assert.notEqual(await P.anchorDigest(tv),await P.anchorDigest(films),'the same number of another kind is another anchor set');
 for(const [label,list] of [['two ids',[claim('tmdb_tv','1'),claim('tmdb_tv','2')]],['conflicting',[claim('tmdb_tv','1',{conflicting:1})]],['held by another Film',[claim('tmdb_tv','1',{otherOwner:true})]],['untrusted',[claim('tmdb_tv','1',{trusted:0})]]])
  assert.equal(P.computeAnchors(list).tmdb,null,label);
}

// ---- the requests: the token chooses the endpoint and the Wikidata property ----
const tvBody=(over={})=>({id:603,name:'Show',original_name:'The Show',first_air_date:'2011-04-17',number_of_seasons:2,overview:'top',poster_path:'/p.jpg',genres:[{id:10765,name:'x'},{id:18,name:'y'}],production_countries:[{iso_3166_1:'GB'}],
 aggregate_credits:{cast:[{id:11,name:'Neo',original_name:'Neo',order:0}],crew:[{id:12,name:'Lana',original_name:'Lana',jobs:[{job:'Director'}]}]},
 translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{name:'Шоу',overview:'описание'}},{iso_639_1:'en',iso_3166_1:'US',data:{name:'The Show',overview:'english'}}]},
 images:{posters:[{iso_639_1:'ru',file_path:'/ru.jpg',width:600}]},alternative_titles:{results:[{iso_3166_1:'RU',title:'Шоу-шоу'}]},...over});
const env0={TMDB_API_READ_ACCESS_TOKEN:'t'};
{
 const seen=[];
 const answer=await SRC.fetchTmdb(env0,{id:'tv:603',fetchImpl:async url=>{seen.push(String(url));return res(200,JSON.stringify(tvBody()));}});
 assert.match(seen[0],/\/3\/tv\/603\?language=ru-RU&append_to_response=aggregate_credits/);
 assert.equal(answer.status,'ok',JSON.stringify(answer));
 assert.equal(answer.title.value,'Шоу');
 assert.equal(answer.observation.synopsis.value,'описание');
 assert.equal(answer.observation.year.value,2011);
 assert.equal(answer.fields.runtime,null);
 assert.equal(answer.fields.url,'https://www.themoviedb.org/tv/603');
 assert.deepEqual(answer.fields.genres,['Драма','Фантастика','Фэнтези']);
 assert.deepEqual(answer.detail,{countries:['GB'],characters:[]});
 assert.equal(answer.credits.status,'not_requested');
 const gap=SRC.parseTmdbTv(tvBody({genres:[{id:10764,name:'reality'}]}),'603');
 assert.deepEqual(gap.observation.genres.unmapped,['10764']);
 assert.equal(SRC.parseTmdbTv(tvBody({id:604}),'603'),null,'another series');
 for(const [status,expected] of [[404,'failed'],[503,'transport']])
  assert.equal((await SRC.fetchTmdb(env0,{id:'tv:603',fetchImpl:async()=>res(status)})).status,expected);
 const queries=[];
 const wd=async url=>{queries.push(decodeURIComponent(String(url)).replace(/\+/g,' '));return res(200,JSON.stringify({results:{bindings:[]}}));};
 await SRC.fetchWikidata({},{tmdbId:'tv:603',fetchImpl:wd});
 await SRC.fetchWikidata({},{tmdbId:'603',fetchImpl:wd});
 assert.ok(queries[0].includes('wdt:P4983 "603"')&&!queries[0].includes('P4947'),queries[0]);
 assert.ok(queries[1].includes('wdt:P4947 "603"'),queries[1]);
}

// ---- the world ----
const T='2026-11-26T10:00:00.000Z';
const at=s=>new Date(Date.parse(T)+s*1000).toISOString();
const template=path.join(root,'template.sqlite');
migratedCopy(template);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');";
const FILM='film:show',OTHER='film:movie';
let n=0;
async function world({trusted=1,film=FILM}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);
 sqlite(file,OPEN+`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${film}',2,NULL,'The Show','${T}'),('${OTHER}',2,NULL,'Movie','${T}');INSERT INTO film_external_id VALUES ('${film}','letterboxd','abc',1,0,NULL),('${film}','tmdb_tv','603',${trusted},0,NULL),('${OTHER}','tmdb','603',1,0,NULL);`+
  "DELETE FROM enrichment_signal WHERE subject<>'"+film+"';INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'"+T+"','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=revision+1 WHERE id=1;UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1 WHERE id=1;UPDATE film_metadata_provenance_control SET mode='enforce',revision=2,updated_at='"+T+"',updated_by='test';");
 const env={DB:d1Standin(file),TMDB_API_READ_ACCESS_TOKEN:'t'};
 const generation=rows(file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 return {file,env,generation};
}
const pageOf=(type,id)=>lbPage({tmdb:[],year:2011}).replace('<body>',`<body><div data-tmdb-id="${id}" data-tmdb-type="${type}"></div>`);
function net({lb=pageOf('tv','603'),tm=tvBody()}={}){
 const calls=[];
 const impl=async url=>{
  url=String(url);calls.push(url);
  if(url.startsWith('https://boxd.it/'))return res(301,'',{location:'https://letterboxd.com/film/the-matrix/'});
  if(url.startsWith('https://letterboxd.com/film/'))return res(200,lb);
  if(url.startsWith('https://api.themoviedb.org/3/tv/'))return typeof tm==='number'?res(tm):res(200,JSON.stringify(tm));
  if(url.startsWith('https://api.themoviedb.org/'))return res(200,JSON.stringify(movie()));
  if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));
  throw new Error('unexpected '+url);
 };
 impl.calls=calls;
 return impl;
}
let tick=0;
const run=(w,fetchImpl,now=at(10))=>quiet(()=>D.drain(w.env,{runId:'run-'+(tick++),clock:()=>now,tools,fetchImpl}));
const state=(w,film=FILM)=>rows(w.file,`SELECT part,source,status,reason,anchor FROM catalog_enrichment_state WHERE film_id='${film}' ORDER BY part,source,slot`);
const part=(w,name,source)=>state(w).find(row=>row.part===name&&row.source===source);
const meta=w=>rows(w.file,`SELECT year,runtime,synopsis,poster,url,genres_json FROM film_metadata WHERE film_id='${FILM}'`)[0];
const credits=w=>rows(w.file,`SELECT person_id,role FROM film_person_credit WHERE film_id='${FILM}'`);

// ---- a new TV Film: Russian values from TMDB, runtime and credits from Letterboxd, the movie of the same number untouched; a second run writes and asks nothing ----
{
 const w=await world(),impl=net();
 await run(w,impl);
 const value=meta(w);
 assert.equal(value.synopsis,'описание',JSON.stringify([value,state(w)]));
 assert.equal(value.year,2011);
 assert.equal(value.runtime,136,'runtime stays the Letterboxd one');
 assert.ok(value.poster.endsWith('/ru.jpg'),value.poster);
 assert.ok(value.url.includes('letterboxd.com'),'the url precedence is that of a movie');
 assert.equal(part(w,'core','tmdb').anchor,'tv:603');
 assert.deepEqual([part(w,'credits','tmdb').status,part(w,'credits','tmdb').reason],['not_applicable','tv_credits_from_letterboxd']);
 assert.equal(part(w,'credits','letterboxd').status,'complete');
 assert.equal(part(w,'release','tmdb').status,'complete');
 assert.ok(credits(w).length&&credits(w).every(row=>!row.person_id.includes('tmdb_')),JSON.stringify(credits(w)));
 assert.deepEqual(rows(w.file,`SELECT source,value FROM film_localization_source WHERE film_id='${FILM}'`),[{source:'tmdb',value:'Шоу'}]);
 assert.deepEqual(rows(w.file,`SELECT tmdb_id FROM film_tmdb_detail WHERE film_id='${FILM}'`),[{tmdb_id:'tv:603'}]);
 assert.deepEqual(rows(w.file,`SELECT country_code FROM film_production_country WHERE film_id='${FILM}'`),[{country_code:'GB'}]);
 assert.ok(!impl.calls.some(url=>url.includes('/movie/')),'the movie endpoint is never asked for a series: '+impl.calls.join(' '));
 assert.equal(rows(w.file,`SELECT COUNT(*) AS n FROM film_metadata WHERE film_id='${OTHER}'`)[0].n,0,'the movie with the same number is another Film');
 const before=state(w),again=net();
 await run(w,again,at(20));
 assert.deepEqual(state(w),before);
 assert.equal(again.calls.length,0,again.calls.join(' '));
}

// ---- absent and failing TMDB: never a false complete ----
for(const [label,tm] of [['404',404],['503',503]]){
 const w=await world();
 await run(w,net({tm}));
 assert.ok(['due','deferred_repair'].includes(part(w,'core','tmdb').status),label+' '+JSON.stringify(state(w)));
 assert.ok(rows(w.file,`SELECT retry_at FROM catalog_enrichment_state WHERE film_id='${FILM}' AND part='core' AND source='tmdb' AND retry_at>'${at(10)}'`).length,label+' backs off');
}

// ---- a page naming another work: identity disagreement, nothing written ----
for(const lb of [pageOf('movie','603'),pageOf('tv','604')]){
 const w=await world();
 await run(w,net({lb}));
 assert.equal(state(w).find(row=>row.part==='film').status,'identity_disagreement',JSON.stringify(state(w)));
 assert.equal(meta(w),undefined);
}

// ---- a Film corrected from movie to TV (ADR 0057): its page still names the retired movie id, which is history and not another work ----
for(const [label,retired,expected] of [['retired',true,'active'],['not retired',false,'identity_disagreement']]){
 const w=await world();
 sqlite(w.file,`INSERT INTO film_external_id VALUES ('${FILM}','tmdb','101',0,0,NULL)`+(retired?`;INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('tv-test-retire','${FILM}','retire','abc','101','603','{}','{"by":"owner","at":"${T}","source":"test"}','owner_request','{}','${T}')`:''));
 await run(w,net({lb:pageOf('movie','101')}));
 assert.equal(state(w).find(row=>row.part==='film').status,expected,label+' '+JSON.stringify(state(w)));
 if(retired)assert.equal(meta(w).synopsis,'описание',label);
}

// ---- the settled backlog: a TV Film planned before TV ids were anchors enters the ordinary cycle by itself ----
{
 const w=await world({trusted:0});
 await run(w,net());
 assert.equal(part(w,'core','tmdb'),undefined);
 sqlite(w.file,`UPDATE film_external_id SET trusted=1 WHERE film_id='${FILM}' AND scheme='tmdb_tv'`);
 assert.deepEqual((await S.dueTvFilms(w.env)).map(row=>row.film_id),[FILM]);
 assert.equal(await D.hasRunnableWork(w.env,{now:at(20)}),true);
 const impl=net();
 await run(w,impl,at(20));
 assert.equal(part(w,'core','tmdb')?.anchor,'tv:603',JSON.stringify(state(w)));
 assert.equal(meta(w).synopsis,'описание');
 assert.deepEqual(await S.dueTvFilms(w.env),[],'the selection empties itself');
}

console.log('catalog-enrichment-tv: ok');
