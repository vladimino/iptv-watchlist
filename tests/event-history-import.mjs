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
 const ready=await Import.switchReadiness(w.env,{legacyLink:{match:0}});
 assert.equal(ready.ready,true,JSON.stringify(ready));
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
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).ready,true,'the first pass alone cannot tell it is incomplete: that is what the next complete pass is for');
 const second=await Import.listingPass(w.env,w.source,{kind:'verification'});
 assert.equal(second.new,1,'the next complete pass finds the object written behind the cursor');
 assert.equal(count(w,'event_import_manifest',"state='listed'"),1);
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).ready,false,'a newly found object is unread work: the switch is not ready');
 await Import.readPass(w.env,w.source);await Import.applyPass(w.env,w.source);
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).ready,true);
 const third=await Import.listingPass(w.env,w.source,{kind:'final'});
 assert.equal(third.new+third.changed+third.absent,0,'a pass that finds nothing changed is the only evidence of stability');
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
 assert.deepEqual(parity.mismatches,[],'equal-time Events follow the legacy order');assert.equal(parity.order.matches,true);assert.equal(parity.order.tieOrder,0);
 // The documented edge: an id that is another id plus a character below `.` (here `a-1` against `a`) sorts differently as a legacy key (`a-1.json` before `a.json`) than as an
 // archive tie (`a` before `a-1`). It is reported as informational, never repaired and never a silent difference.
 const edge=world({source:memorySource({pageSize:3})});
 for(const id of ['a','a-1','b'])putLegacy(edge.source,legacy(id,'epg',at,{films:1}));
 await cycle(edge);
 const report=await Import.verifyParity(edge.env,edge.source);
 assert.equal(report.ok,true,JSON.stringify(report.mismatches));assert.equal(report.order.matches,false);assert.ok(report.order.tieOrder>0,'the tie edge is named');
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
 exec(w.file,"UPDATE event_import_manifest SET state='held' WHERE state='exception' AND legacy_key IN ('"+one+"','"+two+"')");
 const half=await Import.applyPass(w.env,w.source);
 assert.equal(half.imported,0,'a decision for one key of the group is not a decision for the group');assert.equal(half.exceptions,2);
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
 assert.equal((await Import.verifyParity(w.env,w.source)).ok,true);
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
 assert.equal(count(w,'event_record',"origin='live'"),0,'a revision announces nothing: no live row exists');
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
 l.env.DB.batch=async statements=>{const result=await lbatch(statements);if(++page===2)throw new Error('listing answer lost');return result;};
 assert.equal(await code(Import.listingPass(l.env,l.source)),'listing answer lost');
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
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:0}})).ready,true,'a disposition bound to the exact version clears it');
 assert.equal(count(w,'event_record'),2,'an exception key never becomes an Event');
 // The key changes: the old disposition does not cover the new version, and the old exception is superseded.
 w.source.objects.put(key,'still not json');
 await Import.listingPass(w.env,w.source,{kind:'verification'});await Import.readPass(w.env,w.source);
 assert.equal(count(w,'event_import_exception',"state='open'"),1,'a new version is a new exception');
}

console.log('event history import ok');
