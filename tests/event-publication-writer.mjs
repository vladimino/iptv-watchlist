import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-716: shared new-mode publication. Flag off admits nothing. A pub:2 payload is create-only at events/pub/<id>.json and visible only after the index row is read back.
import assert from 'node:assert/strict';
import * as Publication from '../src/event-publication.js';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';

const at='2026-11-29T12:26:58.000Z';
const event={id:'epg-run-1',type:'epg',at,pub:2,films:1};

assert.deepEqual(Publication.publicationConfig({}),{admit:false,intervals:[]});
assert.deepEqual(Publication.publicationConfig({EVENTS_PUBLICATION:'off'}),{admit:false,intervals:[]});
assert.equal(Publication.publicationAdmits({EVENTS_PUBLICATION:'on'}),false,'AIR-799: on admits nothing');
assert.equal(Publication.discoveryNewMode({EVENTS_PUBLICATION:'on'},{id:'discovery-hour-abcd1234-2026112913'}),false);
const intervals={EVENTS_PUBLICATION:'off:20261129T00-20261129T05,20261129T08-'};
assert.equal(Publication.publicationAdmits(intervals),false);
assert.equal(Publication.discoveryNewMode(intervals,{id:'discovery-hour-abcd1234-20261129T02'}),false,'AIR-799: leftover intervals admit no Discovery hour');
assert.equal(Publication.discoveryNewMode(intervals,{id:'discovery-hour-abcd1234-20261129T05'}),false);
assert.equal(Publication.discoveryNewMode(intervals,{id:'discovery-hour-abcd1234-20261129T09'}),false);
// ADR 0239: a work-episode start still maps to the hour that contains its UTC second; AIR-799 never admits that hour.
assert.equal(Publication.discoveryHourKey({id:'discovery-work-abcd1234ef01-20261129T020000Z'}),'20261129T02');
assert.equal(Publication.discoveryNewMode(intervals,{id:'discovery-work-abcd1234ef01-20261129T025959Z'}),false);
assert.equal(Publication.discoveryNewMode(intervals,{id:'discovery-work-abcd1234ef01-20261129T050000Z'}),false);
assert.equal(Publication.discoveryNewMode(intervals,{id:'discovery-work-abcd1234ef01-20261129T090000Z'}),false);
assert.equal(Publication.discoveryNewMode({EVENTS_PUBLICATION:'on'},{id:'discovery-work-abcd1234ef01-20261129T020000Z'}),false);
for(const junk of ['discovery-work-abcd-2026112902','discovery-work--20261129T020000Z','discovery-work-abcd-20261129T020000','discovery-work-abcd-20261129T0200000Z'])assert.equal(Publication.discoveryHourKey({id:junk}),null,junk);
assert.throws(()=>Publication.publicationConfig({EVENTS_PUBLICATION:'on:nope'}),error=>error.code==='event_publication_config_invalid');
assert.throws(()=>Publication.publicationConfig({EVENTS_PUBLICATION:'on:20261129T08-,20261129T10-'}),error=>error.code==='event_publication_config_invalid');

assert.equal(Publication.eventObjectKey({id:'epg-run-1',at,type:'epg'}).startsWith('events/items/'),true);
assert.equal(Publication.eventObjectKey(event),'events/pub/epg-run-1.json');

const objects=new Map();
const bucket={
 async get(key){return objects.has(key)?{etag:'1',json:async()=>objects.get(key)}:null;},
 async put(key,body,options={}){
  if(options.onlyIf?.etagDoesNotMatch==='*'&&objects.has(key))return null;
  objects.set(key,JSON.parse(body));
  return {etag:'1'};
 },
};
const env={DB:d1Standin(migrated(57)),BUCKET:bucket,EVENTS_PUBLICATION:'off'};
assert.equal(await Publication.admittedPubMode(env),null);
env.EVENTS_PUBLICATION='on';
assert.equal(await Publication.admittedPubMode(env),null,'AIR-799: on with an installed 0057 schema still admits nothing');
env.EVENTS_PUBLICATION='off';

const put=await env.BUCKET.put(Publication.eventObjectKey(event),JSON.stringify(event),{onlyIf:{etagDoesNotMatch:'*'}});
assert.ok(put);
const row=await Publication.indexPublishedEvent(env,event);
assert.equal(row.id,'epg-run-1');
assert.equal(row.payload_key,'events/pub/epg-run-1.json');
assert.equal(row.occurred_at,at);
const again=await Publication.indexPublishedEvent(env,event);
assert.equal(again.seq,row.seq);
assert.equal(objects.size,1);

const lostEvent={...event,id:'epg-lost'};
await env.BUCKET.put(Publication.eventObjectKey(lostEvent),JSON.stringify(lostEvent),{onlyIf:{etagDoesNotMatch:'*'}});
let lostReads=0;
const base=env.DB;
const lostDb={
 prepare(sql){
  const statement=base.prepare(sql);
  return {bind(...args){
   const bound=statement.bind(...args);
   return {
    run:()=>bound.run(),
    first:async()=>{
     if(sql.includes('event_publication')&&lostReads++===0)throw new Error('lost reply');
     return bound.first();
    },
   };
  }};
 },
};
await assert.rejects(()=>Publication.indexPublishedEvent({DB:lostDb,BUCKET:bucket},lostEvent),error=>error.code==='event_publication_unavailable');
const recovered=await Publication.indexPublishedEvent({DB:lostDb,BUCKET:bucket},lostEvent);
const reread=await Publication.readPublicationRow(env,lostEvent.id);
assert.equal(recovered.seq,reread.seq);
assert.equal(recovered.occurred_at,at);

const clash={...event,id:'clash',type:'epg'};
await env.BUCKET.put(Publication.eventObjectKey(clash),JSON.stringify(clash));
await env.DB.prepare("INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('clash','ratings','2026-11-29T12:26:58.000Z','2026-11-29T12:26:58.000Z','events/pub/clash.json')").run();
const before=await Publication.readPublicationRow(env,'clash');
await assert.rejects(()=>Publication.indexPublishedEvent(env,clash),error=>error.code==='event_publication_identity');
const after=await Publication.readPublicationRow(env,'clash');
assert.equal(after.seq,before.seq);
assert.equal(after.type,'ratings');
assert.equal(await Publication.publicationReady(env,clash),false);
assert.equal(await Publication.publicationReady(env,{...event,pub:undefined}),true);
assert.equal(await Publication.indexPublishedEvent(env,{...event,pub:undefined}),null);

console.log('AIR-716 publication writer: flag off, intervals, stable key, readback, lost reply, identity');
