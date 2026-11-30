// AIR-716: ratings retry and publication refusal at the adapter boundary.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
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

console.log('AIR-716 adapters: ratings retry keeps owed, discovery replacement keeps the first time, a conflicting row is not written');
