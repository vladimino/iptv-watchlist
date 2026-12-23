// ADR 0177 (retired, AIR-649): the production bundle against an instrumented sqlite D1 and R2, with D1 failures injected. A failed read of the programme or the Watchlist is a
// typed refusal: no R2 mirror is read, nothing is written, and no request header changes a write. Local stand-ins only; nothing calls Cloudflare, TMDB or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {loadBundle,buildScenario,root,SITE} from './get-write-audit-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';

const bundle=await loadBundle(),scenario=await buildScenario('d1');
const RUN='22222222-2222-4222-8222-222222222222';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const link=id=>({status:'resolved',link:{type:'movie',id:Number(id)}});
const film=(id,tmdb,title,year=2020)=>({id,tmdbId:String(tmdb),title,original:title,year,runtime:100,genres:[],directors:[],actors:[],tmdbLink:link(tmdb),shows:[]});
const PAST='2026-11-19T10:00:00.000Z';
const mirrorProgramme=films=>({runId:RUN,updatedAt:PAST,watchlistCount:films.length,films,stats:{}});

class Bucket extends MemoryBucket{
 constructor(){super();this.writes=[];this.gets=[];this.lists=0;}
 async put(key,body,options){this.writes.push('put:'+key);return super.put(key,body,options);}
 async delete(key){this.writes.push('delete:'+key);return super.delete(key);}
 async get(key){this.gets.push(key);return super.get(key);}
 async list(options){this.lists++;return super.list(options);}
}
const MIRROR_KEYS=key=>key==='programme.json'||key==='watchlist.json'||key==='epg/published-generation.json'||/^epg\/generations\/[^/]+\/(programme|watchlist)\.json$/.test(key);
let counter=0;
// `fail(sql)` throws a D1-style error for a statement; `mirrors(bucket)` replaces what R2 holds; `prepare(db)` changes the database before the request.
async function call(pathname,{init={},fail=null,message='D1 DB is overloaded',mirrors=null,prepare=null,open=true}={}){
 const file=path.join(root,'m'+(counter++)+'.sqlite');fs.copyFileSync(scenario.dbFile,file);
 if(open)d1Standin(file).sql(OPEN);
 if(prepare)prepare(d1Standin(file));
 const bucket=new Bucket();
 // The scenario's own R2 side has current mirrors of its published generation; each case here states exactly which mirror objects exist, so they are not copied.
 for(const [key,item] of scenario.snapshot)if(!MIRROR_KEYS(key))bucket.objects.set(key,{text:item.text,customMetadata:{}});
 if(mirrors)mirrors(bucket);
 const writes=[];
 const db=d1Standin(file,{onQuery:async text=>{if(/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(text))writes.push(text.slice(0,60));if(fail&&fail(text))throw new Error(typeof message==='function'?message(text):message);}});
 const env={BUCKET:bucket,DB:db,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
 const events=[];const log=console.log;console.log=(...args)=>{try{events.push(JSON.parse(args[0]));}catch{}};
 let response;try{response=await bundle.worker.fetch(new Request(SITE+pathname,init),env,{waitUntil(){}});}finally{console.log=log;}
 const text=await response.text();let body=null;try{body=JSON.parse(text);}catch{}
 return {status:response.status,body,headers:response.headers,bucket,writes,events};
}
const put=(bucket,key,value)=>bucket.objects.set(key,{text:typeof value==='string'?value:JSON.stringify(value),customMetadata:{}});
const seed=({programme=mirrorProgramme([film('tmdb_42',42,'Mirror film')]),watchlist={updatedAt:PAST,films:[film('tmdb_42',42,'Mirror film')]},rootToo=true}={})=>bucket=>{
 put(bucket,'epg/published-generation.json',{programmeRunId:RUN,phase:'published'});
 if(programme){put(bucket,'epg/generations/'+RUN+'/programme.json',programme);if(rootToo)put(bucket,'programme.json',programme);}
 if(watchlist){put(bucket,'epg/generations/'+RUN+'/watchlist.json',watchlist);if(rootToo)put(bucket,'watchlist.json',watchlist);}
};
const documentSelect=sql=>/FROM published_epg_document/.test(sql);

// ---- healthy D1: the normal answer, no mirror read at all, no write ----
for(const route of ['/api/programme','/api/watchlist']){
 const healthy=await call(route,{mirrors:seed()});
 assert.equal(healthy.status,200,route);assert.equal(healthy.body.source,undefined);assert.equal(healthy.body.readOnly,undefined);assert.equal(healthy.headers.get('X-Data-Origin'),null);
 assert.deepEqual(healthy.bucket.gets.filter(MIRROR_KEYS),[],route+': no mirror object is read');assert.equal(healthy.bucket.lists,0,'no R2 list');
 assert.deepEqual(healthy.bucket.writes,[]);assert.deepEqual(healthy.writes,[]);
}
// ---- a D1 failure, temporary or structural, is a typed 503 although usable mirrors sit in R2 ----
for(const route of ['/api/programme','/api/watchlist']){
 for(const [name,options] of [
  ['the marker read fails',{fail:sql=>/FROM published_epg_authority/.test(sql)}],
  ['a later document read fails',{fail:documentSelect}],
  ['a missing table',{fail:documentSelect,message:'D1_ERROR: no such table: published_epg_document: SQLITE_ERROR'}],
  ['a marker that is not d1/open (ADR 0162)',{prepare:db=>db.sql("UPDATE published_epg_authority SET cutover='held'")}],
 ]){
  const r=await call(route,{mirrors:seed(),...options});
  assert.equal(r.status,503,route+': '+name);assert.equal(r.body.code,'published_epg_unavailable',route+': '+name);
  assert.equal(r.body.films,undefined);assert.equal(r.body.source,undefined);assert.equal(r.headers.get('X-Data-Origin'),null);
  assert.deepEqual(r.bucket.gets.filter(MIRROR_KEYS),[],route+': '+name+': no mirror object is read');assert.equal(r.bucket.lists,0);
  assert.deepEqual(r.bucket.writes,[]);assert.deepEqual(r.writes,[]);
 }
}
// ---- the degraded-origin and expected-run write fence is retired: the headers of an old tab change nothing, the handler's own checks decide ----
for(const headers of [{'X-Data-Origin':'mirror'},{'X-Expected-Run':'11111111-1111-4111-8111-111111111111'}]){
 const post={init:{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify({id:'bad id!',started:true})}};
 const r=await call('/api/started',post);
 assert.equal(r.status,400,'the handler validates the request: '+Object.keys(headers)[0]);
}
// ---- Finds and the view are the same typed 503 with Retry-After, never a generic 502 or an empty list ----
for(const [route,fail,message] of [
 ['/api/catalog/available',sql=>/FROM published_epg_authority/.test(sql)],
 ['/api/catalog/available',documentSelect],
 ['/api/catalog/available',documentSelect,'D1_ERROR: no such column: payload_json at offset 7: SQLITE_ERROR'],
 ['/api/enrichment/view',sql=>/FROM published_epg_authority/.test(sql)],
]){
 const r=await call(route,{fail,...(message?{message}:{})});
 assert.equal(r.status,503,route);assert.equal(r.body.code,'published_epg_unavailable',route);assert.equal(r.headers.get('Retry-After'),'1',route);assert.equal(r.body.films,undefined,route);
 assert.deepEqual(r.bucket.writes,[]);assert.deepEqual(r.writes,[]);
}
console.log('programme load failure: typed 503 with no mirror read and no write; retired fence headers are ignored');
