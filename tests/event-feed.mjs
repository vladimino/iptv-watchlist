// AIR-715: merged Events reader (ADR 0230 decisions 4, 7 and 8). Offline sqlite and an in-memory bucket. No production read.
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

assert.equal(await Publication.readMergedEventPage({DB:d1Standin(migrated(56)),BUCKET:{}}),null,'a schema below 57 leaves the legacy reader');
await assert.rejects(Publication.readMergedEventPage({DB:{prepare(){throw new Error('down');}}}),error=>error.code==='event_publication_unavailable');

{// equal published_at stays in seq order across a page boundary; a legacy row behind the first index window waits
 const records=new Map(),file=fresh('ties');
 const rows=[];
 rows.push({id:'tie-low',type:'epg',occurred:AT,published:MID,key:pubKey('tie-low'),event:eventOf('tie-low',AT)});
 rows.push({id:'tie-high',type:'epg',occurred:AT,published:MID,key:pubKey('tie-high'),event:eventOf('tie-high',AT)});
 for(let i=0;i<19;i++)rows.push({id:'n'+i,type:'epg',occurred:AT,published:LATER,key:pubKey('n'+i),event:eventOf('n'+i,AT)});
 records.set(legacyKey('2026-11-29T12:26:00.000Z','old-legacy'),eventOf('old-legacy','2026-11-29T12:26:00.000Z'));
 const env={DB:plant(file,rows,records),BUCKET:bucketOf(records)};
 const first=await Publication.readMergedEventPage(env);
 assert.equal(first.events.length,20);
 assert.equal(first.events.at(-1).id,'tie-high');
 assert.ok(first.events.every(event=>event.id!=='tie-low'&&event.id!=='old-legacy'));
 assert.equal(first.events[0].at,LATER);
 assert.equal(first.events[0].occurredAt,AT);
 assert.equal(first.head.seq,Math.max(...first.events.map(event=>event.seq)));
 const second=await Publication.readMergedEventPage(env,{cursor:first.cursor});
 assert.deepEqual(second.events.map(event=>event.id),['tie-low','old-legacy']);
 assert.equal(second.events[1].seq,undefined);
 assert.equal(second.cursor,null);
 const again=await Publication.readMergedEventPage(env,{cursor:first.cursor});
 assert.deepEqual(again.events.map(event=>event.id),second.events.map(event=>event.id),'the same cursor repeats neither and skips neither');
}

{// four suppressed legacy windows advance the cursor and emit nothing; the next page keeps the unindexed row
 const records=new Map(),file=fresh('suppress');
 const rows=[];
 for(let i=0;i<80;i++){
  const id='twin'+String(i).padStart(3,'0');
  rows.push({id,type:'epg',occurred:AT,published:LATER,key:pubKey(id),event:null});
  records.set(legacyKey(new Date(Date.parse(LATER)-i*1000).toISOString(),id),eventOf(id,LATER));
 }
 records.set(legacyKey('2026-11-29T10:00:00.000Z','kept'),eventOf('kept','2026-11-29T10:00:00.000Z'));
 const env={DB:plant(file,rows,records),BUCKET:bucketOf(records)};
 const cursor=Publication.encodeFeedCursor({s:1,l:null});
 const gets={n:0};
 const counting={...env.BUCKET,async get(key){gets.n++;return env.BUCKET.get(key);}};
 const hidden=await Publication.readMergedEventPage({DB:env.DB,BUCKET:counting},{cursor});
 assert.deepEqual(hidden.events,[],'a budget spent on indexed legacy rows is progress, not the end');
 assert.equal(gets.n,0,'a suppressed legacy window is ranked from the key and reads no body');
 assert.ok(hidden.cursor&&hidden.cursor!==cursor);
 const next=await Publication.readMergedEventPage(env,{cursor:hidden.cursor});
 assert.deepEqual(next.events.map(event=>event.id),['kept']);
}

{// a publication id may contain ":" or "."; the legacy twin is still suppressed from the key, inside one id lookup and the body budget
 const records=new Map(),file=fresh('punct');
 const rows=[];
 let idLookups=0,gets=0;
 for(let i=0;i<20;i++){
  const id='event:'+String(i).padStart(2,'0');
  rows.push({id,type:'epg',occurred:AT,published:LATER,key:pubKey(id),event:eventOf(id,AT)});
  records.set(legacyKey(new Date(Date.parse(LATER)-i*1000).toISOString(),id),eventOf(id,AT));
 }
 const inner=plant(file,rows,records);
 const db={prepare(sql){if(/ id IN \(/.test(sql))idLookups++;return inner.prepare(sql);}};
 const bucket=bucketOf(records);
 const counting={...bucket,async get(key){gets++;return bucket.get(key);}};
 const page=await Publication.readMergedEventPage({DB:db,BUCKET:counting});
 assert.equal(page.events.length,20);
 assert.equal(page.events.filter(event=>event.seq==null).length,0,'the legacy twins are not emitted');
 assert.equal(gets,20,'one body per emitted index row and none for the twins');
 assert.equal(idLookups,1,'the twins share one id lookup');
 records.set('events/items/local-fixture-epg.json',eventOf('local-fixture-epg',AT));
 const odd=await Publication.readMergedEventPage({DB:db,BUCKET:counting},{cursor:page.cursor});
 assert.ok(odd.events.some(event=>event.id==='local-fixture-epg'),'a nonstandard key is still read, not dropped');
}

{// a full window of keys outside the parsed alphabet spends the body budget, then the next round emits the newer index row
 const records=new Map(),file=fresh('plus');
 const rows=[{id:'newer',type:'epg',occurred:AT,published:LATER,key:pubKey('newer'),event:eventOf('newer',AT)}];
 for(let i=0;i<20;i++)records.set(legacyKey(new Date(Date.parse(AT)-i*1000).toISOString(),'plus+'+i),eventOf('plus+'+i,AT));
 const inner=plant(file,rows,records);
 let idLookups=0,gets=0;
 const db={prepare(sql){if(/ id IN \(/.test(sql))idLookups++;return inner.prepare(sql);}};
 const bucket=bucketOf(records);
 const counting={...bucket,async get(key){gets++;return bucket.get(key);}};
 const first=await Publication.readMergedEventPage({DB:db,BUCKET:counting});
 assert.equal(first.events[0].id,'newer');
 assert.equal(first.events.length,20);
 assert.equal(gets,21,'twenty legacy bodies, then one index body in the next round');
 assert.equal(idLookups,2,'each round looks up ids once and does not list again');
 const second=await Publication.readMergedEventPage({DB:db,BUCKET:counting},{cursor:first.cursor});
 assert.equal(second.events.length,1);
 assert.equal(second.events[0].id.startsWith('plus+'),true);
 assert.equal(second.cursor,null);
}

{// an indexed twin later in the same legacy window is consumed, not emitted after the ordinary row in front of it
 const records=new Map(),file=fresh('interleave');
 const twinAt='2026-11-29T13:00:00.000Z',ordinaryAt='2026-11-29T12:55:00.000Z',oldAt='2026-11-29T12:26:00.000Z';
 records.set(legacyKey(ordinaryAt,'ordinary'),eventOf('ordinary',ordinaryAt));
 records.set(legacyKey(oldAt,'twin'),eventOf('twin',oldAt));
 const rows=[{id:'twin',type:'epg',occurred:AT,published:twinAt,key:pubKey('twin'),event:eventOf('twin',AT)}];
 const env={DB:plant(file,rows,records),BUCKET:bucketOf(records)};
 const page=await Publication.readMergedEventPage(env);
 assert.deepEqual(page.events.map(event=>event.id),['twin','ordinary']);
 assert.equal(page.events.filter(event=>event.id==='twin').length,1);
 assert.equal(page.cursor,null);
}

{// the head read is the high-water mark: a row committed after it is not in this response, and a failed result is not an empty page
 const records=new Map(),file=fresh('watermark');
 const rows=[{id:'visible',type:'epg',occurred:AT,published:LATER,key:pubKey('visible'),event:eventOf('visible',AT)}];
 const inner=plant(file,rows,records);
 let bookmark=null;
 const db={withSession(mode){bookmark=mode;return db;},prepare(sql){const statement=inner.prepare(sql);return {bind(...args){const bound=statement.bind(...args);return {first:()=>bound.first(),async all(){if(/ORDER BY seq DESC/.test(sql))run(file,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('sneak','epg','${AT}','2026-11-29T14:00:00.000Z','${pubKey('sneak')}');`);return bound.all();}};},first(){return this.bind().first();},all(){return this.bind().all();}};}};
 const page=await Publication.readMergedEventPage({DB:db,BUCKET:bucketOf(records)});
 assert.equal(bookmark,'first-primary');
 assert.deepEqual(page.events.map(event=>event.id),['visible']);
 assert.equal(page.head.seq,1);
 let calls=0;
 const failing={prepare(sql){const statement=inner.prepare(sql);return {bind(...args){const bound=statement.bind(...args);return {first:()=>bound.first(),async all(){if(++calls>1)return {success:false,error:'busy'};return bound.all();}};},first(){return this.bind().first();},all(){return this.bind().all();}};}};
 await assert.rejects(Publication.readMergedEventPage({DB:failing,BUCKET:bucketOf(records)}),error=>error.code==='event_publication_unavailable');
 const afterFile=fresh('after-mark'),afterRecords=new Map();
 const afterInner=plant(afterFile,[{id:'visible',type:'epg',occurred:AT,published:LATER,key:pubKey('visible'),event:eventOf('visible',AT)}],afterRecords);
 const afterDb={prepare(sql){const statement=afterInner.prepare(sql);return {bind(...args){const bound=statement.bind(...args);return {first:()=>bound.first(),async all(){if(/ORDER BY seq ASC/.test(sql))run(afterFile,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('sneak-after','epg','${AT}','2026-11-29T15:00:00.000Z','${pubKey('sneak-after')}');`);return bound.all();}};},first(){return this.bind().first();},all(){return this.bind().all();}};}};
 const caught=await Publication.readMergedEventPage({DB:afterDb,BUCKET:bucketOf(afterRecords)},{after:0});
 assert.deepEqual(caught.events.map(event=>event.id),['visible']);
 assert.equal(caught.head.seq,1);
}

{// a missing indexed payload is not consumed; ?after stops before it
 const records=new Map(),file=fresh('missing');
 const rows=[
  {id:'good',type:'epg',occurred:AT,published:LATER,key:pubKey('good'),event:eventOf('good',AT)},
  {id:'gap',type:'epg',occurred:AT,published:MID,key:pubKey('gap'),event:null},
  {id:'later-seq',type:'epg',occurred:AT,published:AT,key:pubKey('later-seq'),event:eventOf('later-seq',AT)},
 ];
 const env={DB:plant(file,rows,records),BUCKET:bucketOf(records)};
 await assert.rejects(Publication.readMergedEventPage(env),error=>error.code==='event_payload_unreadable');
 const seqs=(await env.DB.prepare('SELECT seq, id FROM event_publication ORDER BY seq').all()).results;
 const good=seqs.find(row=>row.id==='good').seq,gap=seqs.find(row=>row.id==='gap').seq;
 const partial=await Publication.readMergedEventPage(env,{after:0});
 assert.deepEqual(partial.events.map(event=>event.id),['good']);
 assert.equal(partial.incomplete,true);
 assert.ok(partial.events.every(event=>event.seq<gap));
 const rest=await Publication.readMergedEventPage(env,{after:gap});
 assert.deepEqual(rest.events.map(event=>event.id),['later-seq']);
 assert.equal(rest.incomplete,false);
 assert.equal(partial.head.seq,seqs.at(-1).seq);
 void good;
}

{// removal references accept both families; the historical scan still lists only events/items/
 const source=fs.readFileSync('src/enrichment.js','utf8');
 assert.match(source,/events\\\/pub\\\/\[A-Za-z0-9_.:-\]\{1,120\}/);
 assert.match(source,/prefix:'events\/items\/'/);
 assert.match(source,/linkLegacyRemovalRefs/);
}

{// the Worker route: absent stays the R2 cursor; active adds head and refuses a bad payload; the recent rating write uses the stable key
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
 assert.equal(response.status,200);
 const body=await response.json();
 assert.equal(body.events[0].id,'epg-1');
 assert.equal(body.events[0].at,LATER);
 assert.equal(body.events[0].occurredAt,AT);
 assert.equal(body.head.seq,body.events[0].seq);
 const old=await ctx.worker.fetch(new Request('https://site.example/api/events'),{BUCKET:bucket});
 assert.equal(old.status,200);
 assert.equal((await old.json()).head,undefined,'no database keeps the legacy page');
 records.delete(key);
 const missing=await ctx.worker.fetch(new Request('https://site.example/api/events'),env);
 assert.equal(missing.status,503);
 assert.equal((await missing.json()).code,'event_payload_unreadable');
 records.set(key,{id:'epg-1',type:'epg',at:AT,films:1});
 const watch=pubKey('watch-1');
 records.set(watch,{id:'watch-1',type:'watchlist',at:AT,pub:2,added:[],removed:[{id:'film-1',title:'Film',year:2001}]});
 run(file,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('watch-1','watchlist','${AT}','${LATER}','${watch}');`);
 await ctx.enrichRecentRemovalRatings(env,{'film-1':4},LATER);
 assert.equal(records.get(watch).removed[0].rating,4);
 assert.equal([...records.keys()].filter(item=>item.startsWith('events/items/')).length,0,'the rating stays on the stable key');
 const catchup=await ctx.worker.fetch(new Request('https://site.example/api/events?after=0'),env);
 const caught=await catchup.json();
 assert.equal(catchup.status,200);
 assert.equal(caught.events[0].id,'epg-1');
 assert.equal(caught.events[0].seq,body.events[0].seq);
 assert.equal(caught.events[1].id,'watch-1');
 let lists=0;
 const listing=bucket.list.bind(bucket);
 bucket.list=async options=>{lists++;return listing(options);};
 for(let i=0;i<101;i++)records.set(legacyKey(new Date(Date.parse(AT)-i*1000).toISOString(),'old'+i),eventOf('old'+i,AT));
 const watch2=pubKey('watch-2');
 records.set(watch2,{id:'watch-2',type:'watchlist',at:AT,pub:2,added:[],removed:[{id:'film-2',title:'Two',year:2002}]});
 run(file,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('watch-2','watchlist','${AT}','${LATER}','${watch2}');`);
 await ctx.enrichRecentRemovalRatings(env,{'film-2':3.5},LATER);
 assert.equal(lists,5,'the legacy cap stops after 100 objects and does not list a sixth page');
 assert.equal(records.get(watch2).removed[0].rating,3.5);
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
 assert.equal(opaque.status,400);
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

console.log('AIR-715 merged reader: legacy inert, ties, suppressed windows, missing payload, seq catch-up, stable rating key');
