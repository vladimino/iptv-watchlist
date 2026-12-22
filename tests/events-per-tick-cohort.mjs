import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-928: the pure per-tick classifier (src/events-per-tick-cohort.js) and the READ-ONLY inventory tool (scripts/events-per-tick-inventory.mjs). Offline: a temporary directory and a fake R2 client.
// The per-tick fixtures are the frozen HISTORICAL bodies of tests/events-per-tick-historical-fixtures.mjs (produced by the pre-retirement writer, revision 1a9a710^; the runtime writer is gone, ADR 0254), so the classifier is held to what production actually wrote.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {historicalTick,historicalTickKey as tickEventKey} from './events-per-tick-historical-fixtures.mjs';
import {episodeEventId,finalEventInput,progressEventInput,transitionEventInput} from '../src/catalog-enrichment-episode-d1.js';
import {CLASS,classifyObject,keyFacts} from '../src/events-per-tick-cohort.js';
import {aggregate,dirSource,inventory,listingDelta,main,r2Source} from '../scripts/events-per-tick-inventory.mjs';

const T=(minute,second=0)=>new Date(Date.UTC(2026,10,1,10,minute,second)).toISOString();
const tickAt=(variant,id,minute)=>historicalTick(variant,{id,at:T(minute,30),startedAt:T(minute)});
const put=(event)=>({key:tickEventKey(event),bytes:JSON.stringify(event)});

// --- per-tick: legacy items layout and the pub_mode=2 layout, both from the real writer
const legacy=tickAt('plain','cet-legacy-1',1);
assert.equal(classifyObject(put(legacy).key,put(legacy).bytes).class,CLASS.PER_TICK);
const withPerson=tickAt('person','cet-person-1',2);
assert.equal(classifyObject(put(withPerson).key,put(withPerson).bytes).class,CLASS.PER_TICK,'the optional person/provenance fields are part of the shape');
const stopped=tickAt('stopped','cet-stopped-1',3);
assert.equal(classifyObject(put(stopped).key,put(stopped).bytes).class,CLASS.PER_TICK);
const pub=tickAt('pub','cet-pub-1',4);
assert.equal(pub.pub,2);assert.match(tickEventKey(pub),/^events\/pub\//);
// commitPublishedPayload stores {...event,pub:2}: the same body under events/pub/<id>.json
const pubVerdict=classifyObject(tickEventKey(pub),JSON.stringify({...pub,pub:2}));
assert.equal(pubVerdict.class,CLASS.PER_TICK);assert.equal(pubVerdict.layout,'pub');
assert.equal(classifyObject(put(legacy).key,Buffer.from(put(legacy).bytes)).class,CLASS.PER_TICK,'bytes as well as text');

// --- the episode report is KEPT, in every shape it can take, even when it sits under a legacy-looking key
const final=finalEventInput({lower_gen:7,closed_through:9,closed_at:'2026-11-02T10:00:00.000Z',close_reason:'quiescence',units:5,film_steps:6,errors:0,failed_statements:0,by_source_json:null,provenance_json:null});
const transition=transitionEventInput({lower_gen:7},'enrichment_error',{finished_at:'2026-11-02T10:00:00.000Z',attempt_gen:8,counts_json:JSON.stringify({errors:2})});
const progress=progressEventInput({lower_gen:7},'20261102t10',{units:3,film_steps:2,errors:0,failed_statements:0,by_source_json:null});
for(const input of [final,transition,progress]){
 const body={id:input.id,type:input.type,at:input.occurredAt,details:input.details};
 const verdict=classifyObject('events/items/'+String(9999999999999-Date.parse(input.occurredAt)).padStart(13,'0')+'-'+input.id+'.json',JSON.stringify(body));
 assert.equal(verdict.class,CLASS.EPISODE_REPORT,input.id);
 assert.equal(classifyObject('events/pub/'+input.id+'.json',JSON.stringify(body)).class,CLASS.EPISODE_REPORT);
}
assert.equal(episodeEventId(7,'final'),final.id);
assert.equal(classifyObject('events/pub/x.json',JSON.stringify({id:'anything',type:'catalog_enrichment',report:'final'})).class,CLASS.EPISODE_REPORT,'a flattened report marker alone keeps the object');
assert.equal(classifyObject('events/pub/x.json',JSON.stringify({id:'anything',type:'catalog_enrichment',report:'progress'})).class,CLASS.EPISODE_REPORT,'a flattened hourly progress marker keeps the object');
assert.equal(classifyObject('events/pub/ceep-1-final.json',JSON.stringify({id:'ceep-1-final',type:'catalog_enrichment'})).class,CLASS.EPISODE_REPORT,'the ceep- id alone keeps the object');

// --- other types are never in the cohort; unreadable and ambiguous are never silently deleted
for(const type of ['canonical_producer','enrichment','discovery','catalog_posters'])assert.equal(classifyObject('events/items/'+'0'.repeat(13)+'-a.json',JSON.stringify({id:'a',type,at:legacy.at})).class,CLASS.OTHER_TYPE);
assert.equal(classifyObject('events/items/'+'0'.repeat(13)+'-a.json','{not json').class,CLASS.UNREADABLE);
assert.equal(classifyObject('events/items/'+'0'.repeat(13)+'-a.json',Uint8Array.from([0xff,0xfe])).class,CLASS.UNREADABLE);
assert.equal(classifyObject('events/items/'+'0'.repeat(13)+'-a.json','[]').class,CLASS.UNREADABLE);
const ambiguous=(mutate,reason,key=put(legacy).key)=>{const body=JSON.parse(put(legacy).bytes);mutate(body);const verdict=classifyObject(key,JSON.stringify(body));assert.equal(verdict.class,CLASS.AMBIGUOUS,reason);assert.equal(verdict.reason,reason);};
ambiguous(body=>{body.extra=1;},'unknown_top_level_field');
ambiguous(body=>{delete body.counts;},'missing_tick_field');
ambiguous(body=>{body.outcome='started';},'outcome_not_terminal');
ambiguous(body=>{body.counts=[];},'counts_or_bySource_not_object');
ambiguous(body=>{body.at='not a time';},'at_not_time');
ambiguous(body=>{body.id='other-id';},'key_id_mismatch');
ambiguous(body=>{body.at='2026-11-01T10:05:30.000Z';},'key_time_mismatch');
ambiguous(body=>{body.pub=2;},'pub_marker_layout_mismatch');
assert.equal(classifyObject('somewhere/else.json',put(legacy).bytes).reason,'key_not_legacy_layout');
assert.equal(classifyObject('events/pub/cet-legacy-1.json',put(legacy).bytes).reason,'pub_marker_layout_mismatch','a pub key whose body is not marked pub: 2 is ambiguous, not cohort');
assert.deepEqual(keyFacts(put(legacy).key),{layout:'items',id:'cet-legacy-1',keyAtMs:Date.parse(legacy.at)});
assert.equal(keyFacts('events/items/short.json'),null);

// --- the inventory over a local mirror: aggregates only on stdout, exact facts only in the out-file, which must be outside the repository
const root=fs.mkdtempSync(path.join(os.tmpdir(),'events-per-tick-'));
const place=(key,bytes)=>{const file=path.join(root,key);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes);};
place(put(legacy).key,put(legacy).bytes);place(put(withPerson).key,put(withPerson).bytes);place(put(stopped).key,put(stopped).bytes);
place(tickEventKey(pub),JSON.stringify({...pub,pub:2}));
place('events/items/'+String(9999999999999-Date.parse(final.occurredAt)).padStart(13,'0')+'-'+final.id+'.json',JSON.stringify({id:final.id,type:final.type,at:final.occurredAt,details:final.details}));
place('events/items/'+'1'.repeat(13)+'-keepme-1.json',JSON.stringify({id:'keepme-1',type:'enrichment',at:'2026-01-01T00:00:00.000Z'}));
place('events/items/'+'2'.repeat(13)+'-broken-1.json','{nope');
let printed='';
const outFile=path.join(os.tmpdir(),'events-per-tick-out-'+process.pid+'.json');
const report=await main(['--dir',root,'--out-file',outFile],{out:text=>{printed+=text+'\n';}});
assert.equal(report.listed,7);assert.equal(report.read,7);assert.equal(report.gone,0);assert.equal(report.changedSinceListing,0);
assert.deepEqual(report.byClass,{episode_report:1,other_type:1,per_tick:4,unreadable:1});
assert.equal(report.perTick.count,4);assert.deepEqual(report.closingListing,{new:0,absent:0,changed:0,unchanged:7});
assert.equal(report.byClassAndLayout['per_tick@pub'],1);assert.equal(report.byClassAndLayout['per_tick@items'],3);
assert.equal(report.perTick.firstAt,'2026-11-01T10:01:30.000Z');assert.equal(report.perTick.lastAt,'2026-11-01T10:04:30.000Z');
for(const secret of ['cet-legacy-1','cet-pub-1','keepme-1','broken-1','events/items','events/pub','sha256'])assert.ok(!printed.includes(secret),'stdout is aggregates only: never '+secret);
const stored=JSON.parse(fs.readFileSync(outFile,'utf8'));
assert.equal(stored.rows.length,7);assert.ok(stored.rows.every(entry=>/^[0-9a-f]{64}$/.test(entry.sha256)&&entry.etag&&entry.size>0));
assert.equal(fs.statSync(outFile).mode&0o777,0o600,'the local artifact is owner-only');
fs.rmSync(outFile);
await assert.rejects(()=>main(['--dir',root,'--out-file',path.join(process.cwd(),'inventory.json')],{out:()=>{}}),/outside the repository/);
// env is empty and the client factory throws: no case below can reach a real credential or a real bucket, whatever the session environment holds.
const sealed={out:()=>{},env:{},clientFactory:()=>{throw new Error('a refused invocation must not open a client');}};
for(const bad of [[],['--delete'],['--dir','/nonexistent-dir-for-test'],['--apply','--r2'],['--r2','--put'],['--r2','--confirm','delete']])await assert.rejects(()=>main(bad,sealed),/usage|--dir|needs/,'no write command exists: '+bad.join(' '));

// --- drift: an object that changes or vanishes between the listing and the read is reported, never read as current; a closing listing exposes late writers
const source=dirSource(root);
const victim=put(legacy).key;
const drifting={...source,async get(key,options){if(key===victim){fs.unlinkSync(path.join(root,key));}return source.get(key,options);}};
const drift=await inventory(drifting);
assert.deepEqual(drift.gone,[victim]);assert.equal(drift.rows.length,6);assert.equal(drift.delta.absent,1);
place(victim,put(legacy).bytes);
const lateWriter={...source,async list(prefix){const objects=await source.list(prefix);if(!lateWriter.armed){lateWriter.armed=true;return objects;}place('events/items/'+'3'.repeat(13)+'-late-1.json','{}');return source.list(prefix);}};
const late=await inventory(lateWriter);
assert.ok(late.delta.new>=1,'a writer that lands between the two listings shows up as new');
assert.deepEqual(listingDelta([{key:'a',etag:'1'},{key:'b',etag:'1'}],[{key:'b',etag:'2'},{key:'c',etag:'1'}]),{new:1,absent:1,changed:1,unchanged:0});
fs.rmSync(root,{recursive:true,force:true});

// --- the R2 adapter: strict listing by cursor over BOTH prefixes, 412 is a changed object, 404 a gone one, a client error is not swallowed; the client is only ever asked to list and get
const calls=[];
const fake={
 async list(cursor,prefix){calls.push(['list',prefix,cursor]);return cursor===null&&prefix==='events/items/'?{objects:[{key:'events/items/a.json',etag:'e1',size:3}],truncated:true,nextCursor:'events/items/a.json'}:cursor!==null?{objects:[{key:'events/items/b.json',etag:'e2',size:4}],truncated:false}:{objects:[],truncated:false};},
 async get(key,{ifMatch}){calls.push(['get',key,ifMatch]);if(key.endsWith('gone.json'))return null;if(key.endsWith('moved.json')){const error=new Error('x');error.kind='source_changed';throw error;}if(key.endsWith('boom.json'))throw new Error('network');return {etag:'e1',body:new Blob(['{}']).stream()};},
};
const r2=r2Source(fake);
assert.deepEqual((await r2.list('events/items/')).map(o=>o.key),['events/items/a.json','events/items/b.json']);
assert.deepEqual(calls.filter(call=>call[0]==='list').map(call=>call[2]),[null,'events/items/a.json']);
assert.equal((await r2.get('events/items/gone.json',{ifMatch:'e'})).status,404);
assert.equal((await r2.get('events/items/moved.json',{ifMatch:'e'})).status,412);
await assert.rejects(()=>r2.get('events/items/boom.json',{ifMatch:'e'}),/network/);
assert.equal((await r2.get('events/items/ok.json',{ifMatch:'e1'})).status,200);
assert.ok(calls.every(call=>['list','get'].includes(call[0])));
assert.equal(aggregate({rows:[],gone:[],moved:[],listed:0,delta:{new:0,absent:0,changed:0,unchanged:0}}).perTick.firstAt,null);
console.log('events-per-tick-cohort: ok');
