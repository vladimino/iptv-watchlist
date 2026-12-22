import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-793: the per-type lossless mapper of the history import (src/event-history-import.js), offline. Every legacy shape the inventory found round-trips to the stored object;
// every object the mapper cannot reproduce is an exception with evidence, never a silent loss.
import assert from 'node:assert/strict';
import {mapLegacyObject,reconstructLegacy,canonicalLegacy,parseLegacyKey,measureCorpus,MAPPING_VERSION} from '../src/event-history-import.js';
import {admissionDigest,eventBody} from '../src/event-record-store.js';
import {keyOf,legacy,memorySource,putLegacy} from './event-history-import-lib.mjs';
import {historicalTick} from './events-per-tick-historical-fixtures.mjs';

const AT='2026-11-01T10:00:00.000Z';
const bytes=value=>new TextEncoder().encode(typeof value==='string'?value:JSON.stringify(value));
const map=(body,key=keyOf(body.id,body.at))=>mapLegacyObject(key,bytes(body));
const ok=(body,message)=>{const result=map(body);assert.equal(result.ok,true,message+': '+JSON.stringify(result));return result;};
const refuse=(body,code,message,key)=>{const result=map(body,key);assert.equal(result.ok,false,message);assert.equal(result.code,code,message+': '+JSON.stringify(result));assert.ok(result.evidence&&typeof result.evidence==='object',message+': evidence');return result;};
const roundTrip=(body,message)=>{const result=ok(body,message);assert.equal(canonicalLegacy(reconstructLegacy(result.event)),canonicalLegacy(body),message+': round trip');return result;};

// ---- the key ----------------------------------------------------------------------------------------------------------------------
assert.deepEqual(parseLegacyKey(keyOf('abc',AT)),{ok:true,id:'abc',ms:Date.parse(AT)});
for(const bad of ['events/items/abc.json','events/items/123-abc.json','events/pub/'+keyOf('a',AT).slice(13),keyOf('a',AT)+'x','events/items/'+'1'.repeat(13)+'-.json','events/items/'+'1'.repeat(13)+'-a b.json','events/items/9999999999999999-a.json'])
 assert.equal(parseLegacyKey(bad).ok,false,'unmappable key '+bad);
assert.equal(parseLegacyKey(keyOf('x'.repeat(161),AT)).code,'id_over_bound','161 characters is over the bound');
assert.equal(parseLegacyKey(keyOf('x'.repeat(160),AT)).ok,true,'160 characters is the archive bound');
assert.equal(parseLegacyKey(keyOf('a.b:c_d-e',AT)).ok,true,'the id grammar of the publisher');

// ---- every type round-trips -------------------------------------------------------------------------------------------------------
{
 const hour=roundTrip(legacy('d-hour','discovery',AT,{kind:'hour',status:'idle',from:null,counts:{a:1},pub:2}),'discovery hour');
 assert.equal(hour.event.phase,'final');assert.equal(hour.event.details.pub,2,'the publication marker is kept as written, never dropped');assert.deepEqual(hour.event.refs,[]);assert.deepEqual(hour.event.sources,[]);
 assert.equal(roundTrip(legacy('d-prov','discovery',AT,{kind:'hour',provisional:true}),'provisional').event.phase,'provisional');
 assert.equal(roundTrip(legacy('d-fail','discovery',AT,{kind:'report_failed',code:'x'}),'failed').event.phase,'report_failed');
 assert.equal(roundTrip(legacy('d-start','discovery',AT,{kind:'resumed'}),'resumed').event.phase,null);
 roundTrip(legacy('e-1','epg',AT,{films:3,channels:{a:1},policy:{b:2}}),'epg');
 roundTrip(legacy('n-1','enrichment',AT,{details:{x:[1,2]},snapshot:{y:1},stage:'complete'}),'enrichment');
 // AIR-928: the technical per-tick is retired and fails closed; what the classifier cannot prove is not waved through; the episode report and every other type map as before.
 {
  const tick=historicalTick('compact',{id:'cet-mapper-1',at:'2026-11-01T10:00:30.000Z',startedAt:AT});
  const retired=refuse(tick,'unmappable_shape','a per-tick Catalog Enrichment event is never admitted');
  assert.equal(retired.evidence.reason,'retired_per_tick_cohort');assert.deepEqual(Object.keys(retired.evidence),['reason'],'evidence names the reason only, never a field value');
  const unproven=refuse(legacy('c-1','catalog_enrichment',AT,{provenance:{a:1},bySource:{tmdb:2},counts:{n:1}}),'unmappable_shape','an unproven catalog_enrichment object stops, it is not admitted as ordinary');
  assert.equal(unproven.evidence.reason,'catalog_enrichment_ambiguous');assert.equal(unproven.evidence.classifier,'missing_tick_field');
  roundTrip(legacy('ceep-7-final','catalog_enrichment',AT,{details:{report:'final',episode:{lowerGen:7}}}),'an episode report is kept');
 }
 roundTrip(legacy('p-1','canonical_producer',AT,{chain:{a:1}}),'canonical_producer');
 roundTrip(legacy('q-1','catalog_posters',AT,{n:2}),'catalog_posters');
}
{
 // Watchlist, the Letterboxd slot family (a tmdb id is a tmdb reference, the others letterboxd) and the EPG family (spelling classified as written, never a guess at identity).
 const slot=roundTrip(legacy('w-slot','watchlist',AT,{outcome:'ok',addedCount:2,added:[{id:'lid1',title:'A',year:2000},{id:'tmdb_12',title:'B',year:null,tmdb:12}],removed:[{id:'lid2',title:'C',year:1999,rating:4,ratingObservedAt:'2026-10-01T00:00:00.000Z',explainedBy:['x']}]}),'watchlist slot');
 assert.deepEqual(slot.event.refs.map(ref=>[ref.role,ref.ord,ref.sourceKind,ref.sourceRef]),[['added',0,'letterboxd','lid1'],['added',1,'tmdb','tmdb_12'],['removed',0,'letterboxd','lid2']]);
 assert.equal(slot.event.refs[1].tmdb,'12','numeric tmdb is carried as its decimal text');
 assert.ok(!('added' in slot.event.details)&&!('removed' in slot.event.details)&&slot.event.details.addedCount===2,'moved lists leave details, scalars stay');
 assert.deepEqual(slot.normalized,['film_fields'],'the numeric tmdb is a named normalization');
 const epg=roundTrip(legacy('w-epg','watchlist',AT,{added:[{id:'1234',title:'T',year:2020}],removed:[]}),'watchlist epg');
 assert.equal(epg.event.refs[0].sourceKind,'other');assert.deepEqual(epg.event.details.removed,[],'an empty list stays in details as written');
 roundTrip(legacy('w-empty','watchlist',AT,{outcome:'ok'}),'watchlist without lists');
 roundTrip(legacy('w-scalar','watchlist',AT,{added:3}),'a scalar `added` stays in details');
}
{
 const ratings=roundTrip(legacy('r-1','ratings',AT,{runId:'run-1',status:'finished',details:{added:[{id:'f1',title:'F',year:1999,rating:4}],updated:[{id:'f2',title:'G',year:2001,rating:3,from:2}],rated:[],more:false}}),'ratings');
 assert.deepEqual(ratings.event.refs.map(ref=>[ref.role,ref.sourceRef,ref.rating??null,ref.previousRating??null]),[['added','f1',4,null],['updated','f2',3,2]]);
 assert.deepEqual(ratings.event.details.details,{rated:[],more:false},'an empty group and the non-list facts stay in details');
 assert.deepEqual(ratings.event.sources,[],'a legacy object carries no typed source: none is invented (runId stays in details)');
 roundTrip(legacy('r-null','ratings',AT,{details:null,status:'unknown'}),'ratings without details');
 roundTrip(legacy('r-drop','ratings',AT,{details:{detailsDropped:true}}),'ratings with dropped details');
}
{
 const mark=roundTrip(legacy('s-1','started',AT,{film:{id:'tmdb_5',title:'S',year:2010}}),'started');
 assert.deepEqual(mark.event.refs.map(ref=>[ref.role,ref.ord,ref.sourceKind]),[['film',0,'tmdb']]);assert.ok(!('film' in mark.event.details));
 roundTrip(legacy('s-2','unstarted',AT,{film:{id:'lid',title:'U',year:null,tmdb:7}}),'unstarted');
 const text=roundTrip(legacy('s-3','started',AT,{film:'Дюна'}),'a title string is not a film object');
 assert.equal(text.event.refs.length,0,'kept whole in details, no ref invented');assert.equal(text.event.details.film,'Дюна');
}
{
 // The admission digest of the mapped body is the publisher's own; a replay of the same bytes maps to the same digest (idempotent).
 const body=legacy('w-d','watchlist',AT,{outcome:'ok',added:[{id:'lid1',title:'A',year:2000}]});
 const a=ok(body,'digest'),b=ok(body,'digest again');
 assert.equal(await admissionDigest(a.event),await admissionDigest(b.event));
 assert.equal(await admissionDigest(a.event),await admissionDigest(eventBody(a.event)),'the body the digest covers is the mapped body');
 assert.equal(MAPPING_VERSION,1);
}

// ---- normalizations are named, never silent ---------------------------------------------------------------------------------------
{
 const secondsOnly=legacy('t-1','epg','2026-11-01T10:00:00Z');
 const result=map(secondsOnly,keyOf('t-1','2026-11-01T10:00:00.000Z'));
 assert.equal(result.ok,true);assert.deepEqual(result.normalized,['at_milliseconds']);assert.equal(result.event.occurredAt,'2026-11-01T10:00:00.000Z');
 const nulls=roundTrip(legacy('t-2','watchlist',AT,{added:[{id:'a',title:null,year:null,tmdb:null,rating:null}]}),'null and absent optional film fields are the same fact');
 assert.deepEqual(nulls.normalized,['film_fields']);
}

// ---- exceptions: an object that cannot be reproduced is refused with evidence ---------------------------------------------------
{
 refuse(legacy('x','epg',AT),'unmappable_key','a key outside the grammar','events/items/not-a-key.json');
 refuse(legacy('x'.repeat(161),'epg',AT),'id_over_bound','an id over 160');
 assert.equal(map(legacy('y'.repeat(160),'epg',AT)).ok,true,'an id of exactly 160 is admitted');
 assert.equal(map(legacy('z'.repeat(121),'epg',AT)).ok,true,'an archive id above the LIVE bound of 120 is admitted (ADR 0240 decision 1)');
 assert.equal(mapLegacyObject(keyOf('x',AT),new Uint8Array([0x7b,0xff,0x7d])).code,'invalid_utf8');
 assert.equal(mapLegacyObject(keyOf('x',AT),bytes('{"id":')).code,'invalid_json');
 assert.equal(mapLegacyObject(keyOf('x',AT),bytes('[1]')).code,'invalid_json');
 assert.equal(mapLegacyObject(keyOf('x',AT),bytes('﻿{"id":"x"}')).code,'invalid_json','a byte order mark is not JSON');
 refuse({...legacy('other','epg',AT)},'id_key_mismatch','the body id differs from the key',keyOf('x',AT));
 refuse({id:'x',type:'Bad Type',at:AT},'invalid_event','a type outside the token grammar',keyOf('x',AT));
 refuse({id:'x',type:'epg'},'invalid_event','no at',keyOf('x',AT));
 refuse({id:'x',type:'epg',at:'yesterday'},'invalid_event','an unparsable at',keyOf('x',AT));
 refuse(legacy('x','epg','2026-11-01T10:00:00.000Z'),'at_key_mismatch','the at is not the key time',keyOf('x','2026-11-01T10:00:01.000Z'));
 for(const name of ['seq','rev','occurredAt','phase','refs','refsMore','origin'])refuse(legacy('x','epg',AT,{[name]:1}),'unmappable_shape','a reserved top-level field '+name+' would not be served back as stored');
 refuse(JSON.parse('{"id":"x","type":"epg","at":"'+AT+'","__proto__":{"a":1}}'),'unmappable_shape','an own __proto__ key');
 refuse(legacy('x','watchlist',AT,{added:[{id:'a',poster:'p'}]}),'unmappable_shape','an unknown film field is never dropped');
 refuse(legacy('x','watchlist',AT,{added:[{title:'no id'}]}),'unmappable_shape','a film without an id');
 refuse(legacy('x','watchlist',AT,{added:['a']}),'unmappable_shape','a film entry that is not an object');
 refuse(legacy('x','watchlist',AT,{added:[{id:'a',tmdb:1.5}]}),'unmappable_shape','a tmdb the served text could not reproduce');
 refuse(legacy('x','watchlist',AT,{added:[{id:'a',explainedBy:'text'}]}),'unmappable_shape','explainedBy is a list, never a string that could be re-read as JSON');
 refuse(legacy('x','ratings',AT,{details:{added:[{id:'a',extra:1}]}}),'unmappable_shape','an unknown ratings film field');
 const evidence=refuse(legacy('x','watchlist',AT,{added:[{id:'a',poster:'p'}]}),'unmappable_shape','evidence names fields').evidence;
 assert.deepEqual(evidence.reason,'watchlist_list');assert.ok(!JSON.stringify(evidence).includes('"p"'),'evidence carries field names, never values');
}
{
 // The transport bounds of the publisher are the exception codes (no truncation, no staging).
 const many=Array.from({length:1001},(_, index)=>({id:'f'+index,title:'T',year:null}));
 const refs=refuse(legacy('x','watchlist',AT,{added:many}),'inline_bound_exceeded','1001 references');
 assert.equal(refs.evidence.refs,1001);
 assert.equal(map(legacy('x2','watchlist',AT,{added:many.slice(0,1000)})).ok,true,'1000 references is within the bound');
 refuse(legacy('x','epg',AT,{blob:'a'.repeat(90001)}),'inline_bound_exceeded','details over 90,000 bytes');
 refuse(legacy('x','watchlist',AT,{added:[{id:'a',title:'t'.repeat(80001),year:null}]}),'inline_bound_exceeded','a field over 80,000 bytes');
}

// ---- the corpus measurement uses the real mapper and writes nothing ---------------------------------------------------------------
{
 const source=memorySource({pageSize:2});
 putLegacy(source,legacy('m1','watchlist',AT,{added:[{id:'a',title:'A',year:null},{id:'b',title:'B',year:null}]}));
 putLegacy(source,legacy('m2','ratings','2026-11-01T11:00:00.000Z',{details:{added:[{id:'a',title:'A',year:null,rating:3}]}}));
 putLegacy(source,legacy('m3','epg','2026-11-01T12:00:00.000Z',{films:1}));
 source.objects.put('events/items/'+'1'.repeat(13)+'-bad.json','not json');
 putLegacy(source,legacy('m3','epg','2026-11-01T12:00:01.000Z',{films:2}));
 const report=await measureCorpus(source);
 assert.equal(report.objects,5);assert.equal(report.mapped,4);assert.deepEqual(report.exceptions,{invalid_json:1});
 assert.equal(report.logicalIds,4);assert.equal(report.multiKeyIds,1);
 assert.equal(report.stats.maxRefs,2);assert.equal(report.stats.maxSources,0);assert.ok(report.stats.maxDetailsBytes>0&&report.stats.maxFieldBytes>0);
 assert.deepEqual(report.types,{watchlist:1,ratings:1,epg:2});
}
console.log('event history import mapper ok');
