// AIR-716: shared new-mode publication. Flag off admits nothing. A pub:2 payload is create-only at events/pub/<id>.json and visible only after the index row is read back.
import assert from 'node:assert/strict';
import * as Publication from '../src/event-publication.js';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';

const at='2026-11-29T12:26:58.000Z';
const event={id:'epg-run-1',type:'epg',at,pub:2,films:1};

assert.deepEqual(Publication.publicationConfig({}),{admit:false,intervals:[]});
assert.deepEqual(Publication.publicationConfig({EVENTS_PUBLICATION:'off'}),{admit:false,intervals:[]});
assert.equal(Publication.publicationAdmits({EVENTS_PUBLICATION:'on'}),true);
assert.equal(Publication.discoveryNewMode({EVENTS_PUBLICATION:'on'},{id:'discovery-hour-abcd1234-2026112913'}),false);
const intervals={EVENTS_PUBLICATION:'off:20261129T00-20261129T05,20261129T08-'};
assert.equal(Publication.publicationAdmits(intervals),false);
assert.equal(Publication.discoveryNewMode(intervals,{id:'discovery-hour-abcd1234-20261129T02'}),true);
assert.equal(Publication.discoveryNewMode(intervals,{id:'discovery-hour-abcd1234-20261129T05'}),false);
assert.equal(Publication.discoveryNewMode(intervals,{id:'discovery-hour-abcd1234-20261129T09'}),true);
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
assert.equal(await Publication.admittedPubMode(env),2);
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

let puts=0;
const losing={
 DB:{prepare(){return {bind(){return {async run(){puts++;if(puts===1)return {success:true};throw new Error('lost');},async first(){return null;}};}};}},
};
await assert.rejects(()=>Publication.indexPublishedEvent(losing,event),error=>error.code==='event_publication_not_read_back');
assert.equal(await Publication.indexPublishedEvent(env,{...event,pub:undefined}),null);

console.log('AIR-716 publication writer: flag off, intervals, stable key, readback, lost reply');
