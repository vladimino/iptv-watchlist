import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-793: the protocol of the manifest-driven history import (src/event-history-import.js) over the REAL migrations and the REAL shared publisher, against an in-memory stand-in for
// the read-only R2 listing. Offline scratch sqlite only. Every counterexample of the card is a case here; none touches R2, a production database or a flag.
import assert from 'node:assert/strict';
import {sqliteSync} from './sqlite-session.mjs';
import * as Import from '../src/event-history-import.js';
import * as Store from '../src/event-record-store.js';
import {keyOf,legacy,memorySource,putLegacy,world} from './event-history-import-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';

const T=(minute,second=0)=>new Date(Date.UTC(2026,10,1,10,minute,second)).toISOString();
const OLD=new Date(Date.UTC(2026,10,1,9,0)).toISOString();
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const exec=(file,text)=>{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
// Negative fixtures only: corrupt an append-only table the way a faulty writer would, then put its guard trigger back so the rest of the schema is intact.
const tamper=(w,trigger,statement)=>{const sql=w.sql("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='"+trigger+"'")[0].sql;exec(w.file,'DROP TRIGGER '+trigger+';'+statement+';'+sql+';');};
const cycle=async(w,options={})=>{const pass=await Import.listingPass(w.env,w.source,options.list);const read=await Import.readPass(w.env,w.source);const apply=await Import.applyPass(w.env,w.source);return {pass,read,apply};};
const states=w=>Object.fromEntries(w.sql("SELECT legacy_key AS k,state FROM event_import_manifest").map(row=>[row.k,row.state]));
const count=(w,table,where='1=1')=>Number(w.sql(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const seed=(source,n=6,at=index=>T(index))=>{const keys=[];for(let i=0;i<n;i++)keys.push(putLegacy(source,legacy('e'+i,'epg',at(i),{films:i})));return keys;};

// ---- 1. a complete run: resumable listing, conditional read, apply, parity, idempotent re-run ---------------------------------
{
 const w=world({source:memorySource({pageSize:2})});
 seed(w.source,7);
 const partial=await Import.listingPass(w.env,w.source,{maxPages:2});
 assert.equal(partial.state,'listing');assert.equal(partial.complete,false);assert.equal(partial.listed,4);
 assert.equal(await code(Import.readPass(w.env,w.source)),'read_needs_complete_pass','nothing is read from an incomplete manifest');
 assert.equal(await code(Import.applyPass(w.env,w.source)),'apply_needs_complete_pass');
 const listsBefore=w.source.objects.stats.lists;
 const done=await Import.listingPass(w.env,w.source);
 assert.equal(done.passId,partial.passId,'the open pass resumes');assert.equal(done.state,'complete');assert.equal(done.listed,7);assert.equal(done.new,7);assert.equal(done.pages,4);
 assert.equal(w.source.objects.stats.lists-listsBefore,2,'it continued after the last committed page');
 assert.equal(new Set(w.source.objects.stats.listed).size,7);
 const read=await Import.readPass(w.env,w.source);
 assert.equal(read.read,7);assert.equal(read.held,7);assert.equal(read.exceptions,0);assert.equal(read.remaining,0);
 assert.ok(w.sql("SELECT count(*) AS n FROM event_import_manifest WHERE read_digest IS NOT NULL AND read_etag=etag AND read_size=size")[0].n===7,'the body digest and size of the bytes actually read are recorded, bound to the etag');
 const apply=await Import.applyPass(w.env,w.source);
 assert.equal(apply.imported,7);assert.equal(apply.exceptions,0);assert.equal(apply.pending,0);assert.deepEqual(apply.outcomes,{published:7});
 assert.deepEqual(await Import.manifestCounts(w.env),{imported:7});
 assert.equal(count(w,'event_record',"origin='archive'"),7);assert.equal(count(w,'event_legacy_key'),7);
 assert.ok(w.sql("SELECT count(*) AS n FROM event_import_manifest WHERE applied_etag=etag AND applied_gen=(SELECT gen FROM event_record WHERE id=event_id) AND mapping_version=1")[0].n===7);
 const parity=await Import.verifyParity(w.env,w.source);
 assert.deepEqual(parity.mismatches,[]);assert.equal(parity.ok,true);assert.equal(parity.checked,7);assert.equal(parity.order.matches,true);
 // A verification pass over the unchanged source changes nothing: every key unchanged, no row written, no seq consumed, nothing to read or apply.
 const before=w.sql("SELECT (SELECT max(seq) FROM event_record) AS seq,(SELECT count(*) FROM event_record) AS records,(SELECT total_changes()) AS x")[0];
 const verification=await Import.listingPass(w.env,w.source,{kind:'verification'});
 assert.equal(verification.unchanged,7);assert.equal(verification.new,0);assert.equal(verification.changed,0);assert.equal(verification.absent,0);
 const idle=await cycle(w);
 assert.equal(idle.read.read,0);assert.equal(idle.apply.imported,0);
 const after=w.sql("SELECT (SELECT max(seq) FROM event_record) AS seq,(SELECT count(*) FROM event_record) AS records")[0];
 assert.equal(after.seq,before.seq);assert.equal(after.records,before.records);
 const baseline=await Import.switchReadiness(w.env,{legacyLink:{match:0}});
 assert.equal(baseline.ready,false,'one baseline pass is not a stable listing');assert.equal(baseline.blockers.baselineOnly,true);assert.equal(baseline.passKind,'baseline');
 await Import.listingPass(w.env,w.source,{kind:'verification'});
 const ready=await Import.switchReadiness(w.env,{legacyLink:{match:0}});
 assert.equal(ready.ready,true,JSON.stringify(ready));assert.equal(ready.accepted,false,'readiness is not final acceptance');assert.equal(ready.acceptance.finalPassMissing,true);
 assert.equal((await Import.switchReadiness(w.env)).blockers.legacyLinkUnassessed,true,'the legacy link obligations must be assessed before the switch is ready');
 assert.equal((await Import.switchReadiness(w.env)).ready,false);
}

// ---- 2. writes on both sides of the listing cursor ---------------------------------------------------------------------------------
{
 const source=memorySource({pageSize:2,hooks:{onList:(page,api)=>{
  if(page===2){
   // Legacy keys ascend NEWEST first (reverse timestamp): a newer Event sorts behind the cursor, an older one ahead of it.
   api.put(keyOf('behind',T(59)),JSON.stringify(legacy('behind','epg',T(59),{films:1})));      // sorts BEFORE the cursor: this pass cannot see it
   api.put(keyOf('ahead',OLD),JSON.stringify(legacy('ahead','epg',OLD,{films:1})));            // sorts AFTER the cursor: this pass lists it
  }
 }}});
 const w=world({source});
 seed(source,6);
 const first=await Import.listingPass(w.env,w.source);
 assert.equal(first.complete,true);
 const listed=w.sql("SELECT legacy_key FROM event_import_manifest").map(row=>row.legacy_key);
 assert.ok(listed.includes(keyOf('ahead',OLD)),'a write ahead of the cursor is listed by the same pass');
 assert.ok(!listed.includes(keyOf('behind',T(59))),'a write behind the cursor is NOT listed by that pass');
 await Import.readPass(w.env,w.source);await Import.applyPass(w.env,w.source);
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).ready,false,'the first pass alone cannot tell it is incomplete: a baseline is never readiness');
 const second=await Import.listingPass(w.env,w.source,{kind:'verification'});
 assert.equal(second.new,1,'the next complete pass finds the object written behind the cursor');
 assert.equal(count(w,'event_import_manifest',"state='listed'"),1);
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).ready,false,'a newly found object is unread work: the switch is not ready');
 await Import.readPass(w.env,w.source);await Import.applyPass(w.env,w.source);
 const unstable=await Import.switchReadiness(w.env,{legacyLink:{match:0}});
 assert.equal(unstable.ready,false,'the pass that found a new object is not stable');assert.equal(unstable.blockers.passUnstable,true);
 const third=await Import.listingPass(w.env,w.source,{kind:'final'});
 assert.equal(third.new+third.changed+third.absent,0,'a pass that finds nothing changed is the only evidence of stability');
 const ready=await Import.switchReadiness(w.env,{legacyLink:{match:0}});
 assert.equal(ready.ready,true,JSON.stringify(ready));assert.equal(ready.accepted,false);assert.equal(ready.acceptance.parityMissing,true,'acceptance needs the parity result');
 const parity=await Import.verifyParity(w.env,w.source);
 assert.equal(parity.ok,true,JSON.stringify(parity.mismatches));assert.equal(parity.pass,third.passId);
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0},parity})).accepted,true);
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0},parity:{...parity,ok:false}})).acceptance.parityFailed,true);
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0},parity:{...parity,pass:parity.pass-1}})).accepted,false,'a parity result of another pass never accepts');
 // A newer ABANDONED attempt is not a blocker of readiness, but it voids acceptance: the earlier final pass and parity are obsolete until a fresh complete final pass and parity exist.
 const list=w.source.list;
 w.source.list=async()=>{throw new Error('listing failed');};
 await Import.listingPass(w.env,w.source,{kind:'final'}).then(()=>assert.fail('abandoned'),()=>{});
 w.source.list=list;
 assert.equal(count(w,'event_import_pass',"state='abandoned'"),1);
 const after=await Import.switchReadiness(w.env,{legacyLink:{match:0},parity});
 assert.equal(after.ready,true);assert.equal(after.accepted,false,'a failed later final attempt voids the earlier acceptance');assert.equal(after.acceptance.newerAttempt,true);
 const fresh=await Import.listingPass(w.env,w.source,{kind:'final'});
 const parity2=await Import.verifyParity(w.env,w.source);
 assert.equal(parity2.pass,fresh.passId);
 const reaccepted=await Import.switchReadiness(w.env,{legacyLink:{match:0},parity:parity2});
 assert.equal(reaccepted.accepted,true,'a fresh complete final pass and its parity accept again');assert.equal(reaccepted.passKind,'final');
}
{
 // A change behind the cursor (an existing, already listed key) and a removed key are classified by the next complete pass wherever they sit.
 const w=world({source:memorySource({pageSize:2})});
 const keys=seed(w.source,6);
 await cycle(w);
 w.source.objects.put(keys[0],JSON.stringify(legacy('e0','epg',T(0),{films:999})));   // the first key, long behind any cursor
 w.source.objects.remove(keys[5]);
 const next=await Import.listingPass(w.env,w.source,{kind:'verification'});
 assert.equal(next.changed,1);assert.equal(next.absent,1);assert.equal(next.unchanged,4);
 assert.deepEqual((await Import.absentKeys(w.env)).map(item=>item.key),[keys[5]],'an absent key is reported, never dropped');
 assert.equal(states(w)[keys[0]],'changed');
 const ready=await Import.switchReadiness(w.env,{legacyLink:{match:0}});
 assert.equal(ready.ready,false);assert.equal(ready.blockers.absent,1);assert.equal(ready.blockers.unread,1);
 // The rewritten epg object is not a lawful revision (the closed table has no epg mutation): an exception, never an overwrite.
 await Import.readPass(w.env,w.source);const apply=await Import.applyPass(w.env,w.source);
 assert.equal(apply.exceptions,1);assert.equal(states(w)[keys[0]],'exception');
 assert.equal(w.sql("SELECT code FROM event_import_exception WHERE legacy_key='"+keys[0]+"'")[0].code,'unclassified_change');
 assert.equal(JSON.parse(w.sql("SELECT details FROM event_record WHERE id='e0'")[0].details).films,0,'the stored Event is untouched by a refused change');
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).blockers.openExceptions,1);
}

// ---- 3. the etag race: read conditionally, never trust a body of another version ---------------------------------------------------
{
 let raced=false;
 const source=memorySource({pageSize:5,hooks:{onGet:(key,api)=>{if(!raced&&key.includes('-e2.json')){raced=true;api.put(key,JSON.stringify(legacy('e2','epg',T(2),{films:77})));}}}});
 const w=world({source});
 seed(source,4);
 await Import.listingPass(w.env,w.source);
 const read=await Import.readPass(w.env,w.source);
 assert.deepEqual(read.changed,[keyOf('e2',T(2))],'a 412 is reported and nothing of that body is recorded');
 assert.equal(read.held,3);assert.equal(states(w)[keyOf('e2',T(2))],'listed');
 assert.equal(w.sql("SELECT read_digest FROM event_import_manifest WHERE legacy_key='"+keyOf('e2',T(2))+"'")[0].read_digest,null);
 assert.equal(w.source.objects.stats.gets,4);
 const relist=await Import.listingPass(w.env,w.source,{kind:'verification'});
 assert.equal(relist.changed,1,'the next pass sees the new etag');
 assert.equal(states(w)[keyOf('e2',T(2))],'listed','a key never read is still just listed with its newest etag');
 const done=await cycle(w);
 assert.equal(done.apply.pending,0);assert.equal(JSON.parse(w.sql("SELECT details FROM event_record WHERE id='e2'")[0].details).films,77,'the version imported is the version that was read');
}
{
 // A response that contradicts the listing (another etag or size under the same key) and the same etag over other bytes are both refused.
 const source=memorySource({pageSize:5});
 const w=world({source});
 const keys=seed(source,3);
 await Import.listingPass(w.env,w.source);
 const get=source.get;
 source.get=async(key,options)=>{const answer=await get(key,options);return key===keys[0]&&answer.status===200?{...answer,etag:'other'}:answer;};
 const read=await Import.readPass(w.env,source);
 assert.deepEqual(read.changed,[keys[0]],'a contradicting etag is a changed object');
 source.get=get;
 await Import.readPass(w.env,source);
 // Between the read and the apply the same etag now serves other bytes of the same size (an adapter or a proxy that cannot be trusted): the digest binds the apply. (Other bytes of another size are already a contradicted read.)
 source.objects.put(keys[1],JSON.stringify(legacy('e1','epg',T(1),{films:9})),{etag:w.source.objects.etagOf(keys[1])});   // same size, same etag, other bytes
 const apply=await Import.applyPass(w.env,source);
 assert.deepEqual(apply.skipped.map(item=>item.reason),['digest_moved']);
 assert.equal(states(w)[keys[1]],'held');assert.equal(count(w,'event_record'),2,'only the two intact objects were imported');
}

// ---- 4. equal time, order and the tie edge ----------------------------------------------------------------------------------------
{
 const w=world({source:memorySource({pageSize:3})});
 const at=T(5);
 for(const id of ['b','a','c','a2'])putLegacy(w.source,legacy(id,'epg',at,{films:1}));
 putLegacy(w.source,legacy('early','epg',T(1),{films:1}));
 await cycle(w);
 const parity=await Import.verifyParity(w.env,w.source);
 assert.deepEqual(parity.mismatches,[],'equal-time Events follow the legacy order');assert.equal(parity.order.matches,true);assert.equal(parity.order.tieOnly,false);
 // The documented edge: an id that is another id plus a character below `.` (here `a-1` against `a`) sorts differently as a legacy key (`a-1.json` before `a.json`) than as an
 // archive tie (`a` before `a-1`). It is a hard `feed_order` mismatch (flagged `tieOnly`): reported, never repaired and never waived.
 const edge=world({source:memorySource({pageSize:3})});
 for(const id of ['a','a-1','b'])putLegacy(edge.source,legacy(id,'epg',at,{films:1}));
 await cycle(edge);
 const report=await Import.verifyParity(edge.env,edge.source);
 assert.equal(report.ok,false,'the equal-millisecond tie edge is a real order difference: reported, never waived');assert.equal(report.order.matches,false);
 assert.deepEqual(report.mismatches.map(item=>item.kind),['feed_order']);assert.equal(report.mismatches[0].tieOnly,true,'the difference is named as confined to equal-millisecond keys');
 assert.deepEqual(edge.sql("SELECT id FROM event_record ORDER BY sort_key").map(row=>row.id),['a','a-1','b']);
}

// ---- 5. duplicate and conflicting keys: never guessed ----------------------------------------------------------------------------
{
 const w=world({source:memorySource({pageSize:4})});
 const one=putLegacy(w.source,legacy('dup','enrichment',T(1),{details:{n:1}}));
 const two=putLegacy(w.source,legacy('dup','enrichment',T(2),{details:{n:2}}));
 putLegacy(w.source,legacy('solo','epg',T(3)));
 const {apply}=await cycle(w);
 assert.equal(apply.imported,1,'the unambiguous object imports');assert.equal(apply.exceptions,2);
 assert.deepEqual([states(w)[one],states(w)[two]],['exception','exception']);assert.equal(count(w,'event_record',"id='dup'"),0,'neither key is imported: nothing picks one');
 const evidence=JSON.parse(w.sql("SELECT evidence FROM event_import_exception WHERE legacy_key='"+one+"'")[0].evidence);
 assert.equal(evidence.siblings.length,1);assert.deepEqual(evidence.differing,['details','occurredAt']);assert.ok(!JSON.stringify(evidence).includes('"n"'),'evidence carries digests and field names, never a body');
 assert.equal(w.sql("SELECT code FROM event_import_exception WHERE legacy_key='"+two+"'")[0].code,'conflict_multi_key');
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).blockers.openExceptions,2);
 // An owner disposition is bound to the exact etag: one for another version never applies.
 const etag=w.source.objects.etagOf(one);
 await Import.recordDisposition(w.env,{scope:'conflict',legacyKey:one,etag:'not-this-version',decision:'canonical',registerAlias:true,approvalSource:'https://example.test/approval'}).then(()=>assert.fail('unknown version'),error=>assert.equal(error.code,'disposition_unknown_version'));
 await Import.recordDisposition(w.env,{scope:'conflict',legacyKey:one,etag,decision:'canonical',registerAlias:true,approvalSource:'https://example.test/approval/1'});
 // The ordinary workflow, no SQL by hand: discovery raised the exceptions above; a decision for one key is not a decision for the group, so the group keeps waiting.
 const half=await Import.applyPass(w.env,w.source);
 assert.equal(half.imported,0,'a decision for one key of the group is not a decision for the group');assert.equal(half.waiting.length,1);assert.deepEqual(half.waiting[0].undecided,[two]);
 assert.equal(count(w,'event_record'),1,'only the unambiguous object is an Event');
 // The second decision completes the group: the same pass resumes it from the manifest and disposition facts, closes both conflict exceptions and imports the chosen key.
 await Import.recordDisposition(w.env,{scope:'conflict',legacyKey:two,etag:w.source.objects.etagOf(two),decision:'evidence',registerAlias:true,approvalSource:'https://example.test/approval/2'});
 const resumed=await Import.applyPass(w.env,w.source);
 assert.equal(resumed.imported,1);assert.equal(resumed.aliased,1);assert.equal(resumed.exceptions,0);
 assert.deepEqual([states(w)[one],states(w)[two]],['imported','alias']);
 assert.equal(count(w,'event_import_exception',"state='open'"),0);assert.equal(count(w,'event_import_exception',"state='resolved' AND resolution='disposition'"),2);
 assert.equal(JSON.parse(w.sql("SELECT details FROM event_record WHERE id='dup'")[0].details).details.n,1);
 await Import.listingPass(w.env,w.source,{kind:'verification'});
 const parity=await Import.verifyParity(w.env,w.source);assert.equal(parity.ok,true,JSON.stringify(parity.mismatches));
}
for(const alias of [false,true]){
 const w=world({source:memorySource({pageSize:4})});
 const one=putLegacy(w.source,legacy('dup','enrichment',T(1),{details:{n:1}}));
 const two=putLegacy(w.source,legacy('dup','enrichment',T(2),{details:{n:2}}));
 await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);
 await Import.recordDisposition(w.env,{scope:'conflict',legacyKey:two,etag:w.source.objects.etagOf(two),decision:'canonical',registerAlias:true,approvalSource:'https://example.test/approval/two'});
 await Import.recordDisposition(w.env,{scope:'conflict',legacyKey:one,etag:w.source.objects.etagOf(one),decision:'evidence',registerAlias:alias,approvalSource:'https://example.test/approval/one'});
 const apply=await Import.applyPass(w.env,w.source);
 assert.equal(apply.imported,1);assert.equal(apply.exceptions,0);assert.equal(apply.aliased,alias?1:0);assert.equal(apply.evidence,alias?0:1);
 assert.equal(states(w)[two],'imported');assert.equal(states(w)[one],alias?'alias':'evidence');
 assert.equal(JSON.parse(w.sql("SELECT details FROM event_record WHERE id='dup'")[0].details).details.n,2,'the owner chose the canonical key');
 assert.equal(w.sql("SELECT occurred_at FROM event_record WHERE id='dup'")[0].occurred_at,T(2));
 assert.equal(count(w,'event_legacy_key',"legacy_key='"+one+"'"),alias?1:0,'an alias is registered only when the disposition says so');
 assert.equal(count(w,'event_legacy_key',"legacy_key='"+two+"'"),1);
 assert.equal((await Import.verifyParity(w.env,w.source)).ok,true);
 // A changed evidence key needs a new decision: the old disposition never covers a body it was not made for.
 w.source.objects.put(one,JSON.stringify(legacy('dup','enrichment',T(1),{details:{n:3}})));
 await Import.listingPass(w.env,w.source,{kind:'verification'});
 assert.equal(states(w)[one],'changed');
}

// ---- 6. ids above 120 and above 160 -----------------------------------------------------------------------------------------------
{
 const w=world({source:memorySource({pageSize:4})});
 const a=putLegacy(w.source,legacy('x'.repeat(121),'epg',T(1)));
 const b=putLegacy(w.source,legacy('y'.repeat(160),'epg',T(2)));
 const c=putLegacy(w.source,legacy('z'.repeat(161),'epg',T(3)));
 const {read,apply}=await cycle(w);
 assert.equal(apply.imported,2);assert.equal(read.exceptions,1);
 assert.deepEqual([states(w)[a],states(w)[b],states(w)[c]],['imported','imported','exception']);
 assert.equal(w.sql("SELECT code FROM event_import_exception WHERE legacy_key='"+c+"'")[0].code,'id_over_bound');
 assert.equal(w.sql("SELECT event_id FROM event_import_manifest WHERE legacy_key='"+c+"'")[0].event_id,null);
 assert.equal(count(w,'event_record',"origin='archive' AND length(id)>120"),2,'archive identities up to 160 characters are admitted; live ones stay within 120');
 const parity=await Import.verifyParity(w.env,w.source);
 assert.deepEqual(parity.mismatches.map(item=>[item.key,item.kind]),[[c,'unaccounted']],'an object without a disposition is reported, not skipped');
}

// ---- 7. a changed archive Event is a lawful revision, never a live announcement -----------------------------------------------------
{
 const w=world({source:memorySource({pageSize:4})});
 const wl=putLegacy(w.source,legacy('w-1','watchlist',T(1),{outcome:'ok',removed:[{id:'lid1',title:'R',year:2000}]}));
 const hour=putLegacy(w.source,legacy('d-1','discovery',T(2),{kind:'report_failed',code:'x'}));
 await cycle(w);
 const before=w.sql("SELECT id,seq,sort_key,published_at,occurred_at,origin,rev,phase FROM event_record ORDER BY id");
 // The legacy removal path rewrites the key with the rating fill-once; the hour report replaces its notice by the real report.
 w.source.objects.put(wl,JSON.stringify(legacy('w-1','watchlist',T(1),{outcome:'ok',removed:[{id:'lid1',title:'R',year:2000,rating:4,ratingObservedAt:T(30),explainedBy:['a']}]})));
 w.source.objects.put(hour,JSON.stringify(legacy('d-1','discovery',T(2),{kind:'hour',status:'idle'})));
 await Import.listingPass(w.env,w.source,{kind:'verification'});
 const read=await Import.readPass(w.env,w.source);const apply=await Import.applyPass(w.env,w.source);
 assert.equal(read.held,2);assert.equal(apply.exceptions,0);assert.deepEqual(apply.outcomes,{mutated:2});
 const after=w.sql("SELECT id,seq,sort_key,published_at,occurred_at,origin,rev,phase FROM event_record ORDER BY id");
 assert.deepEqual(after.map(row=>[row.id,row.seq,row.sort_key,row.published_at,row.occurred_at,row.origin]),before.map(row=>[row.id,row.seq,row.sort_key,row.published_at,row.occurred_at,row.origin]),'seq, order, times and origin never move');
 assert.deepEqual(after.map(row=>row.rev),[1,1]);assert.equal(after.find(row=>row.id==='d-1').phase,'final');
 assert.equal(w.sql("SELECT rating FROM event_ref WHERE event_id='w-1'")[0].rating,4);
 assert.equal((await Import.verifyParity(w.env,w.source)).ok,true,'D1 now equals the current legacy objects');
 assert.equal(w.sql("SELECT applied_digest<>(SELECT gen FROM event_record WHERE id='w-1') AS moved FROM event_import_manifest WHERE legacy_key='"+wl+"'")[0].moved,1,'the manifest records the digest of the revision applied; the admission generation is the Event\'s own');
 // A rating that is already stored cannot change, and a removed phase cannot go back: an exception with no write.
 w.source.objects.put(wl,JSON.stringify(legacy('w-1','watchlist',T(1),{outcome:'ok',removed:[{id:'lid1',title:'R',year:2000,rating:5,ratingObservedAt:T(30),explainedBy:['a']}]})));
 w.source.objects.put(hour,JSON.stringify(legacy('d-1','discovery',T(2),{kind:'report_failed',code:'x'})));
 await Import.listingPass(w.env,w.source,{kind:'verification'});await Import.readPass(w.env,w.source);
 const refused=await Import.applyPass(w.env,w.source);
 assert.equal(refused.exceptions,1,'the rating change is refused; the stale report_failed is a settled replay of an older phase');
 assert.equal(w.sql("SELECT rating FROM event_ref WHERE event_id='w-1'")[0].rating,4);
}

// ---- 8. lost acknowledgement, a pre-issued key, a switch in the middle --------------------------------------------------------------
{
 // The batch commits and its answer is lost: the manifest update is IN the batch, so a re-run finds the key imported and writes nothing twice.
 const w=world({source:memorySource({pageSize:4})});
 seed(w.source,3);
 await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);
 const batch=w.env.DB.batch.bind(w.env.DB);let lost=0;
 w.env.DB.batch=async statements=>{const result=await batch(statements);if(!lost&&statements.some(statement=>/INSERT INTO event_record /.test(statement.text||''))){lost++;throw new Error('network lost the answer');}return result;};
 assert.equal(await code(Import.applyPass(w.env,w.source)),'event_record_unavailable','the publisher reports a lost answer as unavailable, never as success');
 assert.equal(count(w,'event_record'),1,'the committed batch is durable');assert.equal(count(w,'event_import_manifest',"state='imported'"),1);
 const again=await Import.applyPass(w.env,w.source);
 assert.equal(again.imported,2);assert.equal(count(w,'event_record'),3);assert.equal(count(w,'event_legacy_key'),3);
 assert.equal(w.sql("SELECT count(DISTINCT seq) AS n FROM event_record")[0].n,3);
 // A listing page whose answer is lost abandons the pass; the next pass starts clean and every upsert is idempotent.
 const l=world({source:memorySource({pageSize:2})});seed(l.source,5);
 const lbatch=l.env.DB.batch.bind(l.env.DB);let page=0;
 l.env.DB.batch=async statements=>{const result=await lbatch(statements);if(++page===3)throw new Error("listing answer lost");return result;};
 assert.equal(await code(Import.listingPass(l.env,l.source)),'listing answer lost');   // batch 1 opens the pass (fenced), 2 and 3 are the first two pages
 assert.equal(l.sql("SELECT state FROM event_import_pass")[0].state,'abandoned');assert.equal(count(l,'event_import_manifest'),4,'the committed pages stay');
 l.env.DB.batch=lbatch;
 const restart=await Import.listingPass(l.env,l.source);
 assert.equal(restart.state,'complete');assert.equal(restart.listed,5);assert.equal(restart.new,1,'only the key no earlier page committed is new');assert.equal(restart.unchanged,4);
}
{
 // A key issued ahead of the import (a legacy key registered for another id, or naming a different body) is refused whole: no row of that Event, an exception, the switch stops.
 const w=world({source:memorySource({pageSize:4})});
 const [k0,k1]=seed(w.source,2);
 await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);
 await Store.publishEvent({DB:w.env.DB},legacy('x','epg','2026-01-01T00:00:00.000Z'),{}).catch(()=>{});
 exec(w.file,"INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count,source_count) VALUES (900,'other','epg','archive',0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','"+Store.archiveSortKey('other','2026-01-01T00:00:00.000Z')+"','"+'a'.repeat(64)+"',0,'"+'a'.repeat(64)+"',NULL,'{}',0,0);"
  +"INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES ('"+k0+"','other',NULL,NULL);");
 const apply=await Import.applyPass(w.env,w.source);
 assert.equal(apply.imported,1);assert.equal(apply.exceptions,1);assert.equal(count(w,'event_record',"id='e0'"),0,'the whole batch rolled back: no parent, no child, no alias');
 assert.equal(states(w)[k0],'exception');assert.equal(states(w)[k1],'imported');
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).blockers.openExceptions,1);
 // The same key pre-registered for the SAME id is idempotent.
 const same=world({source:memorySource({pageSize:4})});
 const [s0]=seed(same.source,1);
 await Import.listingPass(same.env,same.source);await Import.readPass(same.env,same.source);
 const mapped=Import.mapLegacyObject(s0,same.source.objects.stats?new TextEncoder().encode(JSON.stringify(legacy('e0','epg',T(0),{films:0}))):null);
 await Store.publishEvent(same.env,mapped.event,{archive:{authority:await Import.importAuthority(same.env),legacyKey:s0,etag:null,uploadedAt:null}});
 assert.equal((await Import.applyPass(same.env,same.source)).imported,1);assert.equal(count(same,'event_record'),1);
}
{
 // The legacy fence: a switch landing between the read and the batch aborts the batch (`event_authority_stale`); nothing is written.
 const w=world({source:memorySource({pageSize:4})});
 seed(w.source,2);
 await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);
 let flipped=false;
 const get=w.source.get;
 w.source.get=async(key,options)=>{const answer=await get(key,options);if(!flipped){flipped=true;switchEventsToD1(w.file);}return answer;};
 assert.equal(await code(Import.applyPass(w.env,w.source)),'event_authority_stale','the legacy fence refuses a batch after the switch');
 assert.equal(count(w,'event_record'),0);
 for(const call of [()=>Import.listingPass(w.env,w.source),()=>Import.readPass(w.env,w.source),()=>Import.applyPass(w.env,w.source)])
  assert.equal(await code(call()),'import_authority_not_r2','after the switch no pass runs at all');
}

// ---- 9. exceptions and dispositions ----------------------------------------------------------------------------------------------
{
 const w=world({source:memorySource({pageSize:4})});
 const bad=w.source.objects.put('events/items/'+'1'.repeat(13)+'-x.json','not json');
 seed(w.source,2);
 const {read,apply}=await cycle(w);
 assert.equal(read.exceptions,1);assert.equal(apply.imported,2);
 const key='events/items/'+'1'.repeat(13)+'-x.json';
 assert.equal(states(w)[key],'exception');
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).ready,false,'an open exception stops the switch');
 await Import.recordDisposition(w.env,{scope:'exception',legacyKey:key,etag:bad,decision:'evidence_only',registerAlias:false,approvalSource:'https://example.test/approval/x'});
 assert.deepEqual(await Import.applyExceptionDispositions(w.env),{resolved:1});
 assert.equal(states(w)[key],'evidence');assert.equal(count(w,'event_import_exception',"state='open'"),0);
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).blockers.openExceptions,0,'a disposition bound to the exact version clears it');
 assert.equal(count(w,'event_record'),2,'an exception key never becomes an Event');
 // The key changes: the old disposition does not cover the new version, and the old exception is superseded.
 w.source.objects.put(key,'still not json');
 await Import.listingPass(w.env,w.source,{kind:'verification'});await Import.readPass(w.env,w.source);
 assert.equal(count(w,'event_import_exception',"state='open'"),1,'a new version is a new exception');
}

// ---- 10. review: conflict groups resume from the manifest and disposition facts, through every ordinary change -----------------------
{
 const approve=(w,key,decision,registerAlias=false)=>Import.recordDisposition(w.env,{scope:'conflict',legacyKey:key,etag:w.source.objects.etagOf(key),decision,registerAlias,approvalSource:'https://example.test/approval/'+decision});
 // (a) restart after a successful canonical apply: the evidence key was unreadable for a moment; the retry finishes it without any new canonical choice.
 const w=world({source:memorySource({pageSize:4})});
 const one=putLegacy(w.source,legacy('dup','enrichment',T(1),{details:{n:1}}));
 const two=putLegacy(w.source,legacy('dup','enrichment',T(2),{details:{n:2}}));
 await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);
 const undecided=await Import.applyPass(w.env,w.source);
 assert.equal(undecided.imported,0);assert.equal(undecided.waiting.length,1);assert.deepEqual(undecided.waiting[0].undecided.sort(),[one,two].sort());
 assert.equal((await Import.applySweep(w.env,w.source)).verdict,'owner_decision','the sweep says whose decision is missing, and applies nothing');
 await approve(w,two,'canonical',true);await approve(w,one,'evidence',true);
 const get=w.source.get;let blocked=true;
 w.source.get=async(key,options)=>key===one&&blocked?{status:404}:get(key,options);
 const first=await Import.applyPass(w.env,w.source);
 assert.equal(first.imported,1);assert.deepEqual(first.skipped,[{key:one,reason:'gone'}]);assert.equal(states(w)[two],'imported');assert.equal(states(w)[one],'exception');
 blocked=false;w.source.get=get;
 const second=await Import.applyPass(w.env,w.source);
 assert.equal(second.imported,0);assert.equal(second.aliased,1,'the other key finishes with no new canonical decision');assert.equal(states(w)[one],'alias');
 assert.equal(count(w,'event_import_exception',"state='open'"),0);
 // (b) a sibling found by the NEXT complete pass: the imported canonical stays, the new key needs its own exact-etag decision.
 const three=putLegacy(w.source,legacy('dup','enrichment',T(3),{details:{n:3}}));
 const listed=await Import.listingPass(w.env,w.source,{kind:'verification'});assert.equal(listed.new,1);
 await Import.readPass(w.env,w.source);
 const found=await Import.applyPass(w.env,w.source);
 assert.equal(found.imported,0);assert.equal(found.exceptions,1);assert.deepEqual(found.waiting[0].undecided,[three]);assert.equal(states(w)[three],'exception');
 assert.equal(states(w)[two],'imported','the admitted canonical is never disturbed');
 await approve(w,three,'evidence',false);
 const settled=await Import.applyPass(w.env,w.source);
 assert.equal(settled.evidence,1);assert.equal(states(w)[three],'evidence');assert.equal(count(w,'event_import_exception',"state='open'"),0);
 // (c) a changed evidence key needs a decision for its NEW version only.
 w.source.objects.put(three,JSON.stringify(legacy('dup','enrichment',T(3),{details:{n:33}})));
 await Import.listingPass(w.env,w.source,{kind:'verification'});await Import.readPass(w.env,w.source);
 const changed=await Import.applyPass(w.env,w.source);
 assert.equal(changed.exceptions,1,'the old disposition does not cover the new version');assert.equal(states(w)[three],'exception');
 await approve(w,three,'evidence',false);
 assert.equal((await Import.applyPass(w.env,w.source)).evidence,1);assert.equal(states(w)[three],'evidence');
 await Import.listingPass(w.env,w.source,{kind:'final'});
 const parity=await Import.verifyParity(w.env,w.source);assert.equal(parity.ok,true,JSON.stringify(parity.mismatches));
 // (c2) a key that was an owner-approved ALIAS and then changes: retaining the alias for the new version is idempotent; keeping it as evidence WITHOUT an alias cannot be implemented (the issued
 // alias is permanent), so it is a named blocker and parity never accepts an unregistered-evidence claim.
 assert.equal(states(w)[one],'alias');
 w.source.objects.put(one,JSON.stringify(legacy('dup','enrichment',T(1),{details:{n:11}})));
 await Import.listingPass(w.env,w.source,{kind:'verification'});await Import.readPass(w.env,w.source);await Import.applyPass(w.env,w.source);
 await approve(w,one,'evidence',false);
 const incompatible=await Import.applyPass(w.env,w.source);
 assert.equal(incompatible.imported+incompatible.evidence+incompatible.aliased,0,'nothing of the group is applied');assert.ok(incompatible.waiting.some(item=>item.blocker==='alias_already_registered'));
 assert.equal(count(w,'event_legacy_key',"legacy_key='"+one+"'"),1,'the issued alias is never deleted');
 assert.equal(JSON.parse(w.sql("SELECT evidence FROM event_import_exception WHERE legacy_key='"+one+"' AND code='unclassified_change' AND state='open'")[0].evidence).refused,'alias_already_registered');
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).ready,false,'the named blocker stops the switch');
 w.source.objects.put(one,JSON.stringify(legacy('dup','enrichment',T(1),{details:{n:12}})));
 await Import.listingPass(w.env,w.source,{kind:'verification'});await Import.readPass(w.env,w.source);
 const regrouped=await Import.applyPass(w.env,w.source);
 assert.equal(regrouped.exceptions,1,'the new version is undecided again');
 await approve(w,one,'evidence',true);
 const retained=await Import.applyPass(w.env,w.source);
 assert.equal(retained.aliased,1,'retaining the issued alias is idempotent');assert.equal(states(w)[one],'alias');assert.equal(count(w,'event_legacy_key',"legacy_key='"+one+"'"),1);
 await Import.listingPass(w.env,w.source,{kind:'final'});
 const retainedParity=await Import.verifyParity(w.env,w.source);assert.equal(retainedParity.ok,true,JSON.stringify(retainedParity.mismatches));
 // (d) an already imported key with no canonical disposition cannot be left implicit once a sibling appears.
 const s=world({source:memorySource({pageSize:4})});
 const solo=putLegacy(s.source,legacy('late','enrichment',T(1),{details:{n:1}}));
 await cycle(s);assert.equal(states(s)[solo],'imported');
 const later=putLegacy(s.source,legacy('late','enrichment',T(2),{details:{n:2}}));
 await Import.listingPass(s.env,s.source,{kind:'verification'});await Import.readPass(s.env,s.source);
 await Import.applyPass(s.env,s.source);
 await approve(s,later,'evidence',true);
 const blockedGroup=await Import.applyPass(s.env,s.source);
 assert.equal(blockedGroup.aliased,0);assert.deepEqual(blockedGroup.waiting[0].importedWithoutCanonicalDisposition,[solo],'the admitted key must be confirmed canonical by the owner');
 await approve(s,solo,'canonical',true);
 assert.equal((await Import.applyPass(s.env,s.source)).aliased,1);assert.deepEqual([states(s)[solo],states(s)[later]],['imported','alias']);
 // (e) an owner choice the immutable Event refuses is a concrete exception, never a silent change: the other key's body is the canonical choice but the Event already exists from the first key.
 const r=world({source:memorySource({pageSize:4})});
 const first1=putLegacy(r.source,legacy('fix','enrichment',T(1),{details:{n:1}}));
 await cycle(r);
 const second1=putLegacy(r.source,legacy('fix','enrichment',T(2),{details:{n:2}}));
 await Import.listingPass(r.env,r.source,{kind:'verification'});await Import.readPass(r.env,r.source);await Import.applyPass(r.env,r.source);
 await approve(r,first1,'evidence',true);await approve(r,second1,'canonical',true);
 const refused=await Import.applyPass(r.env,r.source);
 assert.equal(count(r,'event_record'),1);assert.equal(JSON.parse(r.sql("SELECT details FROM event_record WHERE id='fix'")[0].details).details.n,1,'the admitted Event is untouched');
 assert.equal(refused.exceptions>=1||refused.waiting.length>=1,true);
}

// ---- 11. review: bounded passes always advance and end in an explicit verdict ----------------------------------------------------
{
 const redo=(key,films)=>{const id=key.slice(27,-5);return JSON.stringify(legacy(id,'epg',T(Number(id.slice(1))),{films}));};
 // read: a vanished head key must not hide the valid object behind it (limit 1)
 const w=world({source:memorySource({pageSize:4})});
 const keys=seed(w.source,3).sort();
 await Import.listingPass(w.env,w.source);
 w.source.objects.remove(keys[0]);
 const a=await Import.readPass(w.env,w.source,{limit:1});
 assert.deepEqual(a.gone,[keys[0]]);assert.equal(a.next,keys[0],'the scan moves past the unreadable key');
 const b=await Import.readPass(w.env,w.source,{limit:1,after:a.next});
 assert.equal(b.held,1);assert.equal(b.next,keys[1]);
 const c=await Import.readPass(w.env,w.source,{limit:1,after:b.next});
 assert.equal(c.held,1);assert.equal(c.next,null);assert.equal(c.remaining,1,'the vanished key stays pending: never dropped');
 // the sweep runs the whole loop and says what to do
 const sweep=await Import.readSweep(w.env,w.source,{pageSize:1});
 assert.equal(sweep.verdict,'relist');assert.deepEqual(sweep.gone,[keys[0]]);
 await Import.listingPass(w.env,w.source,{kind:'verification'});
 const end=await Import.readSweep(w.env,w.source,{pageSize:1});
 assert.equal(end.verdict,'stop_absent','a key the source no longer lists is owed an owner decision, reported and kept');assert.deepEqual((await Import.absentKeys(w.env)).map(item=>item.key),[keys[0]]);
 // 412 at the head: a new listing finds the new etag, the next sweep reads it and ends done
 const x=world({source:memorySource({pageSize:4})});
 const xk=seed(x.source,3).sort();
 await Import.listingPass(x.env,x.source);
 x.source.objects.put(xk[0],redo(xk[0],99));
 const stuck=await Import.readSweep(x.env,x.source,{pageSize:1});
 assert.equal(stuck.verdict,'relist');assert.deepEqual(stuck.changed,[xk[0]]);assert.equal(stuck.held,2);
 await Import.listingPass(x.env,x.source,{kind:'verification'});
 const done=await Import.readSweep(x.env,x.source,{pageSize:1});
 assert.equal(done.verdict,'done');assert.equal(done.held,1);
 // apply: a changed head key does not hide the rest; the sweep says relist, then done
 const apply=await Import.applySweep(x.env,x.source,{pageSize:1});
 assert.equal(apply.verdict,'done');assert.equal(apply.imported,3);
 const y=world({source:memorySource({pageSize:4})});
 const yk=seed(y.source,3).sort();
 await Import.listingPass(y.env,y.source);await Import.readPass(y.env,y.source);
 y.source.objects.put(yk[0],redo(yk[0],7));
 const moved=await Import.applySweep(y.env,y.source,{pageSize:1});
 assert.equal(moved.verdict,'relist');assert.equal(moved.imported,2,'the valid objects behind the moved key are applied');assert.deepEqual(moved.skipped,[{key:yk[0],reason:'changed'}]);
 await Import.listingPass(y.env,y.source,{kind:'verification'});await Import.readSweep(y.env,y.source);
 assert.equal((await Import.applySweep(y.env,y.source)).verdict,'done');assert.equal(count(y,'event_record'),3);
 // the same etag over other bytes is a stop, not a retry
 const z=world({source:memorySource({pageSize:4})});
 const zk=seed(z.source,2).sort();
 await Import.listingPass(z.env,z.source);await Import.readPass(z.env,z.source);
 z.source.objects.put(zk[0],redo(zk[0],9),{etag:z.source.objects.etagOf(zk[0])});
 assert.equal((await Import.applySweep(z.env,z.source,{pageSize:1})).verdict,'stop');
 // apply with maxRows=1 and the carry: the changed head key is still named when the next call ends the sweep, and the ordinary relist, read, apply path converges
 const cc=world({source:memorySource({pageSize:4})});
 const ck=seed(cc.source,3).sort();
 await Import.listingPass(cc.env,cc.source);await Import.readPass(cc.env,cc.source);
 cc.source.objects.put(ck[0],redo(ck[0],5));
 let step=await Import.applySweep(cc.env,cc.source,{pageSize:1,maxRows:1});
 assert.equal(step.verdict,'continue');assert.deepEqual(step.skipped,[{key:ck[0],reason:'changed'}]);
 let guard=0;
 while(step.verdict==='continue'&&guard++<5)step=await Import.applySweep(cc.env,cc.source,{pageSize:1,maxRows:1,after:step.next,carry:step});
 assert.equal(step.verdict,'relist','the boundary does not lose the reason');assert.deepEqual(step.skipped,[{key:ck[0],reason:'changed'}]);
 await Import.listingPass(cc.env,cc.source,{kind:'verification'});
 let rs=await Import.readSweep(cc.env,cc.source,{pageSize:1,maxRows:1});
 while(rs.verdict==='continue')rs=await Import.readSweep(cc.env,cc.source,{pageSize:1,maxRows:1,after:rs.next,carry:rs});
 assert.equal(rs.verdict,'done');
 let ap=await Import.applySweep(cc.env,cc.source,{pageSize:1,maxRows:1});
 while(ap.verdict==='continue')ap=await Import.applySweep(cc.env,cc.source,{pageSize:1,maxRows:1,after:ap.next,carry:ap});
 assert.equal(ap.verdict,'done');assert.equal(count(cc,'event_record'),3);
 // a same-etag digest move at the head stays an explicit stop through the continuation
 const dd=world({source:memorySource({pageSize:4})});
 const dk=seed(dd.source,3).sort();
 await Import.listingPass(dd.env,dd.source);await Import.readPass(dd.env,dd.source);
 dd.source.objects.put(dk[0],redo(dk[0],8),{etag:dd.source.objects.etagOf(dk[0])});
 let ds=await Import.applySweep(dd.env,dd.source,{pageSize:1,maxRows:1});
 while(ds.verdict==='continue')ds=await Import.applySweep(dd.env,dd.source,{pageSize:1,maxRows:1,after:ds.next,carry:ds});
 assert.equal(ds.verdict,'stop');assert.deepEqual(ds.skipped.map(item=>item.reason),['digest_moved']);
 // read sweep: the same through maxRows=1
 const gg=world({source:memorySource({pageSize:4})});
 const gk=seed(gg.source,3).sort();
 await Import.listingPass(gg.env,gg.source);
 gg.source.objects.remove(gk[0]);
 let gs=await Import.readSweep(gg.env,gg.source,{pageSize:1,maxRows:1});
 while(gs.verdict==='continue')gs=await Import.readSweep(gg.env,gg.source,{pageSize:1,maxRows:1,after:gs.next,carry:gs});
 assert.equal(gs.verdict,'relist');assert.deepEqual(gs.gone,[gk[0]]);
 // maxRows bounds a call and hands back the cursor
 const m=await Import.readSweep(world({source:memorySource({pageSize:4})}).env,memorySource()).catch(error=>error.code);
 assert.equal(m,'read_needs_complete_pass');
 const q=world({source:memorySource({pageSize:4})});seed(q.source,5);
 await Import.listingPass(q.env,q.source);
 const part=await Import.readSweep(q.env,q.source,{pageSize:2,maxRows:2});
 assert.equal(part.verdict,'continue');assert.ok(part.next);
 assert.equal((await Import.readSweep(q.env,q.source,{pageSize:2,after:part.next})).verdict,'done');
}

// ---- 12. review: the legacy fence covers every manifest write --------------------------------------------------------------------
{
 // A switch that lands after the authority read refuses the listing page batch, the read batch, the exception batch and a disposition: nothing is written.
 const moveAfterRead=async(w,run)=>{
  const read=w.env.DB.prepare.bind(w.env.DB);let flipped=false;
  const batch=w.env.DB.batch.bind(w.env.DB);
  w.env.DB.batch=async statements=>{if(!flipped){flipped=true;switchEventsToD1(w.file);}w.env.DB.batch=batch;return batch(statements);};
  try{return await code(run());}finally{w.env.DB.batch=batch;void read;}
 };
 const l=world({source:memorySource({pageSize:2})});seed(l.source,4);
 assert.equal(await moveAfterRead(l,()=>Import.listingPass(l.env,l.source)),'event_authority_stale','the pass row itself is fenced');
 assert.equal(count(l,'event_import_pass'),0);assert.equal(count(l,'event_import_manifest'),0);
 const r=world({source:memorySource({pageSize:2})});seed(r.source,4);
 await Import.listingPass(r.env,r.source);
 // Fence the SECOND batch of the listing instead: the first page committed, the next is refused.
 const p=world({source:memorySource({pageSize:2})});seed(p.source,6);
 let n=0;const pb=p.env.DB.batch.bind(p.env.DB);
 p.env.DB.batch=async statements=>{if(++n===3)switchEventsToD1(p.file);return pb(statements);};
 assert.equal(await code(Import.listingPass(p.env,p.source)),'event_authority_stale','a page batch after the switch is refused');
 assert.equal(count(p,'event_import_manifest'),2,'only the page committed before the switch stays');
 p.env.DB.batch=pb;
 assert.equal(count(p,'event_import_pass',"state='complete'"),0);
 // read batch
 let m=0;const rb=r.env.DB.batch.bind(r.env.DB);
 r.env.DB.batch=async statements=>{if(++m===1)switchEventsToD1(r.file);return rb(statements);};
 assert.equal(await code(Import.readPass(r.env,r.source)),'event_authority_stale','an observation batch after the switch is refused');
 r.env.DB.batch=rb;
 assert.equal(count(r,'event_import_manifest',"state<>'listed'"),0);
 // dispositions: the exception path and the conflict path both read the authority and are fenced
 const d=world({source:memorySource({pageSize:4})});
 const bad=d.source.objects.put('events/items/'+'1'.repeat(13)+'-x.json','not json');
 await Import.listingPass(d.env,d.source);await Import.readPass(d.env,d.source);
 const dkey='events/items/'+'1'.repeat(13)+'-x.json';
 switchEventsToD1(d.file);
 assert.equal(await code(Import.recordDisposition(d.env,{scope:'exception',legacyKey:dkey,etag:bad,decision:'evidence_only',registerAlias:false,approvalSource:'https://example.test/approval/x'})),'import_authority_not_r2','no disposition after the switch');
 assert.equal(count(d,'event_import_disposition'),0);
 assert.equal(await code(Import.applyExceptionDispositions(d.env)),'import_authority_not_r2');
 // and the batch race itself: a switch between the authority read and the disposition write
 const e=world({source:memorySource({pageSize:4})});
 const ebad=e.source.objects.put('events/items/'+'2'.repeat(13)+'-x.json','not json');
 await Import.listingPass(e.env,e.source);await Import.readPass(e.env,e.source);
 const ekey='events/items/'+'2'.repeat(13)+'-x.json';
 assert.equal(await moveAfterRead(e,()=>Import.recordDisposition(e.env,{scope:'exception',legacyKey:ekey,etag:ebad,decision:'evidence_only',registerAlias:false,approvalSource:'https://example.test/approval/x'})),'event_authority_stale');
 assert.equal(count(e,'event_import_disposition'),0);
}

// ---- 13. review: parity proves one disposition per manifest object, with the applied facts -----------------------------------------
{
 const kinds=report=>report.mismatches.map(item=>item.kind).sort();
 const build=async()=>{
  const w=world({source:memorySource({pageSize:4})});
  const one=putLegacy(w.source,legacy('dup','enrichment',T(1),{details:{n:1}}));
  const two=putLegacy(w.source,legacy('dup','enrichment',T(2),{details:{n:2}}));
  const ev=w.source.objects.put('events/items/'+'3'.repeat(13)+'-bad.json','not json');
  const evKey='events/items/'+'3'.repeat(13)+'-bad.json';
  putLegacy(w.source,legacy('solo','epg',T(5)));
  await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);await Import.applyPass(w.env,w.source);
  await Import.recordDisposition(w.env,{scope:'conflict',legacyKey:two,etag:w.source.objects.etagOf(two),decision:'canonical',registerAlias:true,approvalSource:'https://example.test/approval/c'});
  await Import.recordDisposition(w.env,{scope:'conflict',legacyKey:one,etag:w.source.objects.etagOf(one),decision:'evidence',registerAlias:true,approvalSource:'https://example.test/approval/e'});
  await Import.recordDisposition(w.env,{scope:'exception',legacyKey:evKey,etag:ev,decision:'evidence_only',registerAlias:false,approvalSource:'https://example.test/approval/x'});
  await Import.applyPass(w.env,w.source);await Import.applyExceptionDispositions(w.env);
  return {w,one,two,evKey};
 };
 {
  const {w}=await build();
  const ok=await Import.verifyParity(w.env,w.source);
  assert.equal(ok.ok,true,JSON.stringify(ok.mismatches));assert.equal(ok.checked,4,'every manifest object is checked, evidence-only ones included');
 }
 {
  const {w,evKey}=await build();
  w.source.objects.put(evKey,'changed evidence');
  assert.deepEqual(kinds(await Import.verifyParity(w.env,w.source)),['changed_since_import'],'an evidence-only object is re-read: its etag changed');
  w.source.objects.put(evKey,'not json',{etag:w.source.objects.etagOf(evKey)});
 }
 {
  const {w,evKey}=await build();
  tamper(w,"event_import_disposition_no_delete","DELETE FROM event_import_disposition WHERE legacy_key='"+evKey+"'");
  assert.deepEqual(kinds(await Import.verifyParity(w.env,w.source)),['evidence_undisposed'],'an evidence-only object without its exact disposition is not parity');
 }
 {
  const {w,two}=await build();
  tamper(w,"event_legacy_key_no_delete","DELETE FROM event_legacy_key WHERE legacy_key='"+two+"'");
  assert.ok(kinds(await Import.verifyParity(w.env,w.source)).includes('canonical_unregistered'),'the canonical key must resolve to the Event');
 }
 {
  const {w,one}=await build();
  tamper(w,"event_legacy_key_no_delete","DELETE FROM event_legacy_key WHERE legacy_key='"+one+"'");
  assert.ok(kinds(await Import.verifyParity(w.env,w.source)).includes('alias_unregistered'));
 }
 {
  const {w,two}=await build();
  exec(w.file,"UPDATE event_import_manifest SET applied_digest='"+'0'.repeat(64)+"' WHERE legacy_key='"+two+"'");
  assert.ok(kinds(await Import.verifyParity(w.env,w.source)).includes('applied_digest'),'the manifest digest must match the verified body');
 }
 {
  const {w,two}=await build();
  exec(w.file,"UPDATE event_import_manifest SET applied_gen='"+'0'.repeat(64)+"' WHERE legacy_key='"+two+"'");
  assert.ok(kinds(await Import.verifyParity(w.env,w.source)).includes('applied_gen'),'the manifest generation must match the Event');
 }
 {
  const {w,one}=await build();
  tamper(w,"event_import_disposition_no_delete","DELETE FROM event_import_disposition WHERE legacy_key='"+one+"'");
  assert.ok(kinds(await Import.verifyParity(w.env,w.source)).includes('alias_undisposed'));
 }
 {
  const {w,two}=await build();
  tamper(w,"event_import_disposition_no_delete","DELETE FROM event_import_disposition WHERE legacy_key='"+two+"'");
  assert.ok(kinds(await Import.verifyParity(w.env,w.source)).includes('canonical_undisposed'),'a canonical key of a multi-key id carries its owner disposition');
 }
 {
  const e=world({source:memorySource({pageSize:4})});
  const k1=putLegacy(e.source,legacy('reg','enrichment',T(1),{details:{n:1}}));
  const k2=putLegacy(e.source,legacy('reg','enrichment',T(2),{details:{n:2}}));
  await Import.listingPass(e.env,e.source);await Import.readPass(e.env,e.source);await Import.applyPass(e.env,e.source);
  await Import.recordDisposition(e.env,{scope:'conflict',legacyKey:k1,etag:e.source.objects.etagOf(k1),decision:'canonical',registerAlias:true,approvalSource:'https://example.test/approval/c'});
  await Import.recordDisposition(e.env,{scope:'conflict',legacyKey:k2,etag:e.source.objects.etagOf(k2),decision:'evidence',registerAlias:false,approvalSource:'https://example.test/approval/e'});
  await Import.applyPass(e.env,e.source);
  assert.equal(states(e)[k2],'evidence');assert.equal((await Import.verifyParity(e.env,e.source)).ok,true);
  exec(e.file,"INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES ('"+k2+"','reg','x',NULL)");
  assert.ok(kinds(await Import.verifyParity(e.env,e.source)).includes('evidence_registered'),'a registered key is never accepted as evidence-only');
 }
 {
  const {w}=await build();
  const unaccounted=world({source:memorySource({pageSize:4})});
  seed(unaccounted.source,2);await Import.listingPass(unaccounted.env,unaccounted.source);
  assert.deepEqual(kinds(await Import.verifyParity(unaccounted.env,unaccounted.source)),['unaccounted','unaccounted']);
  void w;
 }
}

console.log('event history import ok');
