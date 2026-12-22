import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-797 / AIR-715: Events publication writers and removal settlement (the merged GET reader is retired). Offline sqlite and an in-memory bucket. No production read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Publication from '../src/event-publication.js';

const M57=fs.readFileSync('migrations/0057_event_publication.sql','utf8');
const run=(file,text)=>{const result=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
const fresh=label=>{const file=migrated(56)+'.'+label;fs.copyFileSync(migrated(56),file);run(file,M57);return file;};
const AT='2026-11-29T12:26:58.000Z',LATER='2026-11-29T13:00:00.000Z',MID='2026-11-29T12:50:00.000Z';
const legacyKey=(at,id)=>'events/items/'+String(9999999999999-Date.parse(at)).padStart(13,'0')+'-'+id+'.json';
const pubKey=id=>'events/pub/'+id+'.json';
const eventOf=(id,at,type='epg')=>({id,type,at,films:1});
function bucketOf(records){
 return {async get(key){return records.has(key)?{json:async()=>structuredClone(records.get(key))}:null;},async list({prefix,startAfter,limit=20}){
  const keys=[...records.keys()].filter(key=>key.startsWith(prefix)&&(!startAfter||key>startAfter)).sort();
  return {objects:keys.slice(0,limit).map(key=>({key})),truncated:keys.length>limit};
 }};
}
function plant(file,rows,records){
 for(const row of rows){
  run(file,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('${row.id}','${row.type}','${row.occurred}','${row.published}','${row.key}');`);
  if(row.event)records.set(row.key,row.event);
 }
 return d1Standin(file);
}

assert.equal(Publication.readMergedEventPage,undefined,'AIR-797: the merged two-stream GET is gone');
assert.equal(Publication.encodeFeedCursor,undefined);
assert.equal(Publication.decodeFeedCursor,undefined);

{// removal references accept both families; the historical scan still lists only events/items/
 const source=fs.readFileSync('src/enrichment.js','utf8');
 assert.match(source,/events\\\/pub\\\/\[A-Za-z0-9_.:-\]\{1,120\}/);
 assert.match(source,/prefix:'events\/items\/'/);
 assert.match(source,/linkLegacyRemovalRefs/);
}

{// the Worker route: GET without EventAuthority is fail-closed (no R2 list); the recent rating write still uses the stable key
 const records=new Map();
 const bucket={async get(key){return records.has(key)?{json:async()=>structuredClone(records.get(key)),etag:'e'}:null;},async put(key,value,options){if(options?.onlyIf?.etagDoesNotMatch==='*'&&records.has(key))return null;records.set(key,JSON.parse(value));return {etag:'e'};},async list({prefix,cursor,startAfter,limit=20}){
  const keys=[...records.keys()].filter(key=>key.startsWith(prefix)&&(!startAfter||key>startAfter)).sort();
  const offset=startAfter?0:Number(cursor||0);
  const slice=keys.slice(offset,offset+limit);
  return {objects:slice.map(key=>({key})),truncated:offset+limit<keys.length,cursor:String(offset+limit)};
 }};
 const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,btoa,atob,reviewedTitle:()=>null,EPG_GENERATION_KEY:'epg/generation.json'});
 vm.runInContext(fs.readFileSync('src/event-publication.js','utf8').replace(/^export /gm,'')+'\n'+fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),ctx);
 const file=fresh('route');
 const db=d1Standin(file);
 const key=pubKey('epg-1');
 records.set(key,{id:'epg-1',type:'epg',at:AT,films:1});
 run(file,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('epg-1','epg','${AT}','${LATER}','${key}');`);
 const env={DB:db,BUCKET:bucket};
 const response=await ctx.worker.fetch(new Request('https://site.example/api/events'),env);
 assert.equal(response.status,503);
 assert.equal((await response.json()).code,'event_publication_unavailable','GET never lists R2 after AIR-797');
 const old=await ctx.worker.fetch(new Request('https://site.example/api/events'),{BUCKET:bucket});
 assert.equal(old.status,503);
 assert.equal((await old.json()).code,'event_publication_unavailable');
 const watch=pubKey('watch-1');
 records.set(watch,{id:'watch-1',type:'watchlist',at:AT,pub:2,added:[],removed:[{id:'film-1',title:'Film',year:2001}]});
 run(file,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('watch-1','watchlist','${AT}','${LATER}','${watch}');`);
 await ctx.enrichRecentRemovalRatings(env,{'film-1':4},LATER);
 assert.equal(records.get(watch).removed[0].rating,undefined,'AIR-799: leftover events/pub payloads are not mutated');
 assert.equal([...records.keys()].filter(item=>item.startsWith('events/items/')).length,0,'the rating pass does not invent an items twin');
 const catchup=await ctx.worker.fetch(new Request('https://site.example/api/events?after=0'),env);
 assert.equal(catchup.status,503);
 let lists=0;
 const listing=bucket.list.bind(bucket);
 bucket.list=async options=>{lists++;return listing(options);};
 for(let i=0;i<101;i++)records.set(legacyKey(new Date(Date.parse(AT)-i*1000).toISOString(),'old'+i),eventOf('old'+i,AT));
 const watch2=pubKey('watch-2');
 records.set(watch2,{id:'watch-2',type:'watchlist',at:AT,pub:2,added:[],removed:[{id:'film-2',title:'Two',year:2002}]});
 run(file,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('watch-2','watchlist','${AT}','${LATER}','${watch2}');`);
 await ctx.enrichRecentRemovalRatings(env,{'film-2':3.5},LATER);
 assert.equal(lists,5,'the legacy cap stops after 100 objects and does not list a sixth page');
 assert.equal(records.get(watch2).removed[0].rating,undefined,'AIR-799: leftover events/pub payloads are not mutated');
 records.set(watch2,{id:'not-watch-2',type:'watchlist',at:AT,added:[],removed:[{id:'film-2',title:'Two',year:2002}]});
 await ctx.enrichRecentRemovalRatings(env,{'film-2':5},LATER);
 assert.equal(records.get(watch2).id,'not-watch-2');
 assert.equal(records.get(watch2).removed[0].rating,undefined);
}

{// a new-family reference settles through the real settler: missing payload waits, a wrong index row is not overwritten, a later matching payload is
 const records=new Map();
 const bucket={async get(key){return records.has(key)?{json:async()=>structuredClone(records.get(key)),etag:'e'}:null;},async put(key,value,options){if(options?.onlyIf?.etagMatches&&options.onlyIf.etagMatches!=='e')return null;if(options?.onlyIf?.etagDoesNotMatch==='*'&&records.has(key))return null;records.set(key,JSON.parse(value));return {etag:'e'};},async list(){return {objects:[],truncated:false};}};
 const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,btoa,atob,reviewedTitle:()=>null,EPG_GENERATION_KEY:'epg/generation.json'});
 vm.runInContext(fs.readFileSync('src/event-publication.js','utf8').replace(/^export /gm,'')+'\n'+fs.readFileSync('src/enrichment.js','utf8')+'\n'+fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),ctx);
 const file=fresh('settle');
 const db=d1Standin(file);
 const key=pubKey('pre-pub');
 const queueKey='enrichment/removal-rating-lookups.json';
 const event={id:'pre-pub',type:'watchlist',at:AT,added:[],removed:[{id:'film-9',title:'Nine',year:2009}]};
 records.set(queueKey,{schemaVersion:2,films:{'film-9':{state:'rated',rating:4,checkedAt:LATER,refs:[{eventKey:key,at:AT,resolved:false}]}}});
 let summary=await ctx.settleRemovalRefs({DB:db,BUCKET:bucket});
 assert.equal(summary.waiting,1);
 assert.equal(records.get(queueKey).films['film-9'].refs[0].issue,'event_missing');
 records.set(key,event);
 run(file,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('pre-pub','epg','${AT}','${LATER}','events/pub/other.json');`);
 records.set(queueKey,{schemaVersion:2,films:{'film-9':{state:'rated',rating:4,checkedAt:LATER,refs:[{eventKey:key,at:AT,resolved:false}]}}});
 summary=await ctx.settleRemovalRefs({DB:db,BUCKET:bucket});
 assert.equal(summary.mismatched,1);
 assert.equal(records.get(key).removed[0].rating,undefined);
 assert.equal(records.get(queueKey).films['film-9'].refs[0].resolved,false);
 const open=pubKey('pre-open');
 records.set(open,{id:'pre-open',type:'watchlist',at:AT,pub:2,added:[],removed:[{id:'film-9',title:'Nine',year:2009}]});
 records.set(queueKey,{schemaVersion:2,films:{'film-9':{state:'rated',rating:4,checkedAt:LATER,refs:[{eventKey:open,at:AT,resolved:false}]}}});
 summary=await ctx.settleRemovalRefs({DB:db,BUCKET:bucket});
 assert.equal(summary.resolved,1);
 assert.equal(records.get(open).removed[0].rating,4);
 const lost=pubKey('lost-pub');
 records.set(lost,{id:'lost-pub',type:'watchlist',at:AT,pub:2,added:[],removed:[{id:'film-9',title:'Nine',year:2009}]});
 records.set(queueKey,{schemaVersion:2,films:{'film-9':{state:'rated',rating:4,checkedAt:LATER,refs:[{eventKey:lost,at:AT,resolved:false}]}}});
 const realPut=bucket.put.bind(bucket);
 bucket.put=async(key,value,options)=>{if(key===lost){records.delete(lost);return null;}return realPut(key,value,options);};
 summary=await ctx.settleRemovalRefs({DB:db,BUCKET:bucket});
 bucket.put=realPut;
 assert.equal(summary.waiting,1);
 assert.equal(records.get(queueKey).films['film-9'].refs[0].issue,'event_missing');
 assert.equal(records.get(queueKey).films['film-9'].refs[0].resolved,false);
 assert.equal(records.has(lost),false);
 const blank=pubKey('blank-pub');
 records.set(blank,{id:'blank-pub',type:'watchlist',at:AT,pub:2,added:[],removed:[{id:'film-9',title:'Nine',year:2009}]});
 records.set(queueKey,{schemaVersion:2,films:{'film-9':{state:'rated',rating:4,checkedAt:LATER,refs:[{eventKey:blank,at:AT,resolved:false}]}}});
 let blankPuts=0;
 bucket.put=async(key,value,options)=>{
  if(key===blank){blankPuts++;records.set(blank,null);return null;}
  return realPut(key,value,options);
 };
 summary=await ctx.settleRemovalRefs({DB:db,BUCKET:bucket});
 bucket.put=realPut;
 assert.equal(summary.mismatched,1);
 assert.equal(records.get(queueKey).films['film-9'].refs[0].issue,'event_identity');
 assert.equal(records.get(queueKey).films['film-9'].refs[0].resolved,false);
 assert.equal(records.get(blank),null);
 assert.equal(blankPuts,1,'the conflicting put does not store the caller body');
 const opaque=await ctx.worker.fetch(new Request('https://site.example/api/events?cursor=opaque-r2-cursor'),{DB:db,BUCKET:bucket});
 assert.equal(opaque.status,503,'no EventAuthority in this fixture: GET is fail-closed, no R2 cursor decode');
 const gone=pubKey('gone');
 records.set(gone,{id:'gone',type:'watchlist',at:AT,added:[],removed:[]});
 let goneGets=0;
 const fading={async get(key){if(key!==gone)return bucket.get(key);goneGets++;if(goneGets===1)return {etag:'e1',json:async()=>({id:'gone',type:'watchlist',at:AT,pub:2,added:[],removed:[]})};return null;},async put(){return null;}};
 await assert.rejects(ctx.writeEvent({BUCKET:fading},{id:'gone',type:'watchlist',at:AT,pub:2,added:[],removed:[]},gone,{id:'gone',type:'watchlist'}),error=>error.code==='event_missing');
 const brokenKey=legacyKey(AT,'broken-json');
 records.set(brokenKey,{id:'broken-json',type:'watchlist',at:AT,added:[],removed:[]});
 const broken={async get(key){return {etag:'e',json:async()=>{throw new Error('bad json');}};},async put(){throw new Error('must not replace');}};
 await assert.rejects(ctx.writeEvent({BUCKET:broken},{id:'broken-json',type:'watchlist',at:AT,added:[],removed:[]},brokenKey),/bad json/);
}

console.log('AIR-797: merged GET retired, dual-key removal refs, stable rating key, settler');
