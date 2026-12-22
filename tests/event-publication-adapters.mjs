import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-716: ratings retry and publication refusal at the adapter boundary.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Publication from '../src/event-publication.js';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';

const at='2026-11-29T12:26:58.000Z';
const objects=new Map();
let etag=1;
const bucket={
 async get(key){return objects.has(key)?{etag:String(objects.get(key).etag),json:async()=>objects.get(key).body}:null;},
 async put(key,body,options={}){
  const current=objects.get(key);
  if(options.onlyIf?.etagDoesNotMatch==='*'&&current)return null;
  if(options.onlyIf?.etagMatches&&(!current||String(current.etag)!==String(options.onlyIf.etagMatches)))return null;
  objects.set(key,{etag:++etag,body:JSON.parse(body)});
  return {etag:String(etag)};
 },
};
const env={DB:d1Standin(migrated(57)),BUCKET:bucket,EVENTS_PUBLICATION:'on'};
const context={console,crypto,Date,Math,JSON,Object,Array,Set,Map,Number,String,Error,Promise,parseInt,isNaN};
context.writeRatingsEvent=async(target,event)=>Publication.commitPublishedPayload(target,event);
vm.createContext(context);
vm.runInContext(fs.readFileSync(new URL('../src/letterboxd-ratings.js',import.meta.url),'utf8')+'\nthis.RatingsExport=LetterboxdRatings;',context);
const Ratings=context.RatingsExport;

const event={id:'ratings-run-1',type:'ratings',at,pub:2,runId:'ratings-run-1'};
const corrupt={id:'ratings-run-1',type:'epg',at,pub:2};
objects.set(Publication.eventObjectKey(event),{etag:1,body:corrupt});
await env.BUCKET.put('letterboxd/ratings/run.json',JSON.stringify({state:'complete',ratingsEventAt:at,pendingEvents:[{event,attempts:0,nextAt:0}]}));
const refused=await Ratings.reconcileEvent(env);
assert.equal(refused.written,0);
const run=(await env.BUCKET.get('letterboxd/ratings/run.json')).json();
const pending=await run;
assert.equal(pending.pendingEvents.length,1);
assert.equal(pending.pendingEvents[0].attempts,1);
assert.equal(objects.get(Publication.eventObjectKey(event)).body.type,'epg','a refused ratings delivery does not replace the payload');
assert.equal(await Publication.readPublicationRow(env,event.id),null);

const notice={id:'discovery-hour-abcd1234-20261129T12',type:'discovery',at,pub:2,kind:'report_failed'};
const report={...notice,at:'2026-11-29T13:00:00.000Z',kind:'hour',provisional:false};
await Publication.commitPublishedPayload(env,notice);
const before=await Publication.readPublicationRow(env,notice.id);
const replaced=await Publication.commitPublishedPayload(env,report,{replaceIf:stored=>stored?.kind==='report_failed'});
assert.equal(replaced,'written');
const after=await Publication.readPublicationRow(env,notice.id);
assert.equal(after.seq,before.seq);
assert.equal(after.occurred_at,at);
const stored=objects.get(Publication.eventObjectKey(notice)).body;
assert.equal(stored.kind,'hour');
assert.equal(stored.at,at);

await env.DB.prepare("INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('clash-2','ratings','2026-11-29T12:26:58.000Z','2026-11-29T12:26:58.000Z','events/pub/clash-2.json')").run();
const putsBefore=objects.size;
await assert.rejects(()=>Publication.commitPublishedPayload(env,{id:'clash-2',type:'discovery',at,pub:2,kind:'hour'}),error=>error.code==='event_publication_identity');
assert.equal(objects.size,putsBefore);

const again=await Publication.commitPublishedPayload(env,report,{replaceIf:stored=>stored?.kind==='report_failed'||(stored?.provisional===true&&report.provisional!==true)});
assert.equal(again,'exists');
assert.equal(objects.get(Publication.eventObjectKey(notice)).body.kind,'hour');
assert.equal((await Publication.readPublicationRow(env,notice.id)).seq,before.seq);
const late=await Publication.commitPublishedPayload(env,{...notice,at:'2026-11-29T14:00:00.000Z'},{replaceIf:stored=>stored?.kind==='report_failed'});
assert.equal(late,'exists');
assert.equal(objects.get(Publication.eventObjectKey(notice)).body.kind,'hour');

const bare={id:'discovery-hour-abcd1234-20261129T13',type:'discovery',at,pub:2,kind:'report_failed'};
await env.BUCKET.put(Publication.eventObjectKey(bare),JSON.stringify(bare));
const indexed=await Publication.commitPublishedPayload(env,{...bare,at:'2026-11-29T13:00:00.000Z',kind:'hour',provisional:false},{replaceIf:stored=>stored?.kind==='report_failed'});
assert.equal(indexed,'written');
assert.equal((await Publication.readPublicationRow(env,bare.id)).occurred_at,at);

let inserted=false;
const losing={prepare(sql){const statement=env.DB.prepare(sql);return {bind(...args){const bound=statement.bind(...args);return {async run(){const result=await bound.run();if(sql.startsWith('INSERT'))inserted=true;return result;},async first(){if(inserted&&sql.startsWith('SELECT')){inserted=false;throw new Error('lost');}return bound.first();}};}};}};
const lostId='discovery-hour-abcd1234-20261129T14';
const lostNotice={id:lostId,type:'discovery',at,pub:2,kind:'report_failed'};
await Publication.commitPublishedPayload({DB:env.DB,BUCKET:bucket},lostNotice);
await assert.rejects(()=>Publication.commitPublishedPayload({DB:losing,BUCKET:bucket},{...lostNotice,at:'2026-11-29T15:00:00.000Z',kind:'hour'},{replaceIf:stored=>stored?.kind==='report_failed'}));
const repaired=await Publication.commitPublishedPayload(env,{...lostNotice,at:'2026-11-29T15:00:00.000Z',kind:'hour'},{replaceIf:stored=>stored?.kind==='report_failed'});
assert.equal(repaired,'exists');
assert.equal((await Publication.readPublicationRow(env,lostId)).occurred_at,at);
assert.equal(objects.get(Publication.eventObjectKey(lostNotice)).body.kind,'hour');

const provisional={id:'discovery-hour-abcd1234-20261129T15',type:'discovery',at,pub:2,kind:'hour',provisional:true};
await Publication.commitPublishedPayload(env,provisional);
const filled=await Publication.commitPublishedPayload(env,{...provisional,provisional:false,at:'2026-11-29T16:00:00.000Z'},{replaceIf:stored=>stored?.provisional===true&&stored});
assert.equal(filled,'written');
assert.equal(objects.get(Publication.eventObjectKey(provisional)).body.at,at);

const workerCtx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,Math,Object,Array,Number,String,Error,Promise,parseInt,isNaN,structuredClone,reviewedTitle:()=>null,EPG_GENERATION_KEY:'epg/generation.json'});
vm.runInContext(fs.readFileSync(new URL('../src/event-publication.js',import.meta.url),'utf8').replace(/^export /gm,'')+'\n'+fs.readFileSync(new URL('../src/worker.js',import.meta.url),'utf8').replace('export default','globalThis.worker='),workerCtx);
const hourOf=(hour,kind='hour')=>({id:'discovery-hour-abcd1234-'+hour,type:'discovery',at:hour.slice(0,4)+'-'+hour.slice(4,6)+'-'+hour.slice(6,8)+'T'+hour.slice(9,11)+':00:00.000Z',kind});
const itemsKey=event=>'events/items/'+String(9999999999999-Date.parse(event.at)).padStart(13,'0')+'-'+event.id+'.json';
const opened={...env,EVENTS_PUBLICATION:'off:20261129T01-'};
assert.equal(await workerCtx.writeDiscoveryEvent(opened,hourOf('20261129T02')),'written');
const closed={...env,EVENTS_PUBLICATION:'off:20261129T01-20261129T05,20261129T08-'};
assert.equal(await workerCtx.writeDiscoveryEvent(closed,hourOf('20261129T02')),'exists');
assert.equal(objects.has('events/pub/discovery-hour-abcd1234-20261129T02.json'),false,'AIR-799: leftover intervals write no pub payload');
assert.equal(objects.has(itemsKey(hourOf('20261129T02'))),true);
for(const hour of ['20261129T05','20261129T06','20261129T07']){
 const event=hourOf(hour);
 assert.equal(await workerCtx.writeDiscoveryEvent(closed,event),'written');
 assert.equal(objects.has('events/pub/'+event.id+'.json'),false);
 assert.equal(objects.has(itemsKey(event)),true);
}

const watchId='run-1-watchlist';
const watch={id:watchId,type:'watchlist',at,pub:2,added:[],removed:[]};
const watchKey='events/pub/'+watchId+'.json';
objects.set(watchKey,{etag:3,body:{id:watchId,type:'watchlist',at,added:[],removed:[]}});
await env.DB.prepare("INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('"+watchId+"','watchlist','"+at+"','"+at+"','"+watchKey+"')").run();
const bareWatch={id:watchId,type:'watchlist',at,added:[],removed:[]};
await assert.rejects(()=>workerCtx.writeEvent(env,bareWatch,watchKey,{id:watchId,type:'watchlist'}),error=>error.code==='event_publication_identity');
assert.equal(objects.get(watchKey).body.pub,undefined);
const clashId='run-3-watchlist';
const clashKey='events/pub/'+clashId+'.json';
const clash={id:clashId,type:'watchlist',at,pub:2,added:[],removed:[{id:'film-z'}]};
objects.set(clashKey,{etag:4,body:clash});
await env.DB.prepare("INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('"+clashId+"','ratings','"+at+"','"+at+"','"+clashKey+"')").run();
await assert.rejects(()=>workerCtx.writeEvent(env,clash,clashKey,{id:clashId,type:'watchlist'}),error=>error.code==='event_publication_identity');
assert.equal(objects.get(clashKey).body.removed[0].rating,undefined);
const raceId='run-2-watchlist';
const race={id:raceId,type:'watchlist',at,pub:2,added:[],removed:[]};
const raceKey='events/pub/'+raceId+'.json';
let raceGets=0;
const racing={
 async get(key){
  if(key!==raceKey)return env.BUCKET.get(key);
  raceGets++;
  return {etag:'e'+raceGets,json:async()=>raceGets===1?{...race,removed:[{id:'a'}]}:{...race,type:'epg'}};
 },
 async put(){return null;},
};
await assert.rejects(()=>workerCtx.writeEvent({...env,BUCKET:racing},race,raceKey,{id:raceId,type:'watchlist'}),error=>error.code==='event_identity');
assert.equal(raceGets>=2,true);

const plainId='plain-watch';
const goodId='good-watch';
const plainKey='events/pub/'+plainId+'.json';
const goodKey='events/pub/'+goodId+'.json';
objects.set(plainKey,{etag:5,body:{id:plainId,type:'watchlist',at,removed:[{id:'film-a'}]}});
objects.set(goodKey,{etag:6,body:{id:goodId,type:'watchlist',at,pub:2,removed:[{id:'film-b'}]}});
await env.DB.prepare("INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('"+plainId+"','watchlist','"+at+"','"+at+"','"+plainKey+"')").run();
await env.DB.prepare("INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('"+goodId+"','watchlist','"+at+"','"+at+"','"+goodKey+"')").run();
await workerCtx.enrichRecentRemovalRatings(env,{ 'film-a':4, 'film-b':4 }, at);
assert.equal(objects.get(plainKey).body.removed[0].rating,undefined);
assert.equal(objects.get(goodKey).body.removed[0].rating,undefined,'AIR-799: leftover events/pub payloads are not mutated');

vm.runInContext(fs.readFileSync(new URL('../src/discovery-workflow.js',import.meta.url),'utf8'),workerCtx);
const v4=['abcd1234','20261129T04',0,0];
const v5=['abcd1234','20261129T03',5,0,1];
await env.BUCKET.put('events/discovery-report-faults.json',JSON.stringify({schemaVersion:2,faults:[v4]}));
await env.BUCKET.put('events/discovery-report-faults-v2.json',JSON.stringify({schemaVersion:2,faults:[v5]}));
const realPut=env.BUCKET.put.bind(env.BUCKET);
env.BUCKET.put=async(key,value,options)=>{if(String(key).startsWith('events/pub/')||String(key).startsWith('events/items/'))throw new Error('r2 down');return realPut(key,value,options);};
const held=await workerCtx.deliverDiscoveryReportFaults(closed);
assert.equal(held.delivered,0);
assert.equal((await (await env.BUCKET.get('events/discovery-report-faults.json')).json()).faults.length,1);
assert.equal((await (await env.BUCKET.get('events/discovery-report-faults-v2.json')).json()).faults.length,1);
env.BUCKET.put=realPut;
const realPrepare=env.DB.prepare.bind(env.DB);
env.DB.prepare=sql=>{const statement=realPrepare(sql);if(/^\s*INSERT\s+INTO\s+event_publication/i.test(sql))return {bind(){return {async run(){throw new Error('d1 down');}};}};return statement;};
const heldIndex=await workerCtx.deliverDiscoveryReportFaults(closed);
assert.equal(heldIndex.delivered,2,'AIR-799: leftover drain writes items and does not insert event_publication');
assert.equal((await (await env.BUCKET.get('events/discovery-report-faults.json')).json()).faults.length,0);
assert.equal((await (await env.BUCKET.get('events/discovery-report-faults-v2.json')).json()).faults.length,0);
assert.equal(await Publication.readPublicationRow(env,'discovery-hour-abcd1234-20261129T04'),null);
assert.equal(await Publication.readPublicationRow(env,'discovery-hour-abcd1234-20261129T03'),null);
env.DB.prepare=realPrepare;
const drained=await workerCtx.deliverDiscoveryReportFaults(closed);
assert.equal(drained.delivered,0,'a second drain finds an empty leftover ledger');
assert.equal((await (await env.BUCKET.get('events/discovery-report-faults.json')).json()).faults.length,0);
assert.equal((await (await env.BUCKET.get('events/discovery-report-faults-v2.json')).json()).faults.length,0);
for(const hour of ['20261129T04','20261129T03']){
 const event=hourOf(hour);
 const id=event.id;
 assert.equal(objects.has('events/pub/'+id+'.json'),false,'AIR-799: leftover drain does not admit pub');
 assert.equal(objects.get(itemsKey(event)).body.kind,'report_failed');
 assert.equal(await Publication.readPublicationRow(env,id),null);
}
const legacyRefKey='events/items/'+String(9999999999999-Date.parse(at)).padStart(13,'0')+'-legacy-pub-watch.json';
objects.set(legacyRefKey,{etag:9,body:{id:'legacy-pub-watch',type:'watchlist',at,pub:2,added:[],removed:[]}});
await assert.rejects(()=>workerCtx.writeEvent(env,{id:'legacy-pub-watch',type:'watchlist',at,added:[],removed:[]},legacyRefKey,{id:'legacy-pub-watch',type:'watchlist'}),error=>error.code==='event_publication_identity');
assert.equal(objects.get(legacyRefKey).body.pub,2);

console.log('AIR-716 adapters: ratings retry keeps owed, discovery replay repairs the index and keeps the first time');
