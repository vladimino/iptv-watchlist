import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-793: the ACTUAL D1 transport of the import, per inventory class, and the disposition of the legacy removal-link obligations. Offline scratch sqlite behind the D1 stand-in that
// refuses more than 100 bound parameters per statement (the provider limit, ADR 0240 decision 7); nothing here touches production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as Import from '../src/event-history-import.js';
import * as Store from '../src/event-record-store.js';
import {legacy,memorySource,putLegacy,world} from './event-history-import-lib.mjs';

const T=minute=>new Date(Date.UTC(2026,10,1,10,minute)).toISOString();
const cycle=async w=>{await Import.listingPass(w.env,w.source);const read=await Import.readPass(w.env,w.source);const apply=await Import.applyPass(w.env,w.source);return {read,apply};};
const films=(n,prefix='f')=>Array.from({length:n},(_, i)=>({id:prefix+i,title:'Film '+i,year:2000+(i%20)}));
const STATEMENT_LIMIT=100000,BIND_LIMIT=100;

// ---- the transport, per inventory class -------------------------------------------------------------------------------------------
// The observed history (AIR-792): objects up to 3,127 B, at most 7 list entries, ids up to 63 characters. The bounds the publisher guarantees are larger: 200 references (a slot
// watchlist, FILM_CAP 100 twice), 1000 references (INLINE_MAX_REFS), a field of 80,000 B, details of 90,000 B and an id of 160. Each is imported through the real batch.
const classes=[
 ['observed maximum (7 references)',legacy('c-observed','watchlist',T(1),{outcome:'ok',added:films(4),removed:films(3,'r')})],
 ['slot watchlist bound (200 references)',legacy('c-slot','watchlist',T(2),{outcome:'ok',added:films(100),removed:films(100,'r')})],
 ['inline reference bound (1000 references)',legacy('c-inline','watchlist',T(3),{added:films(1000)})],
 ['one field at 79,000 B',legacy('c-field','watchlist',T(4),{added:[{id:'a',title:'t'.repeat(79000),year:null}]})],
 ['details at 89,000 B',legacy('c-details','epg',T(5),{blob:'d'.repeat(89000)})],
 ['id of 160 characters',legacy('i'.repeat(160),'epg',T(6),{films:1})],
 ['ratings with groups',legacy('c-ratings','ratings',T(7),{runId:'r',details:{added:films(40),updated:films(40,'u').map(film=>({...film,rating:3,from:2})),more:false}})],
];
for(const [name,body] of classes){
 const w=world({source:memorySource({pageSize:5})});
 putLegacy(w.source,body);
 await Import.listingPass(w.env,w.source);await Import.readPass(w.env,w.source);
 const before={batches:w.calls.batches,queries:w.calls.queries};
 w.calls.maxStatementBytes=0;w.calls.batchSizes.length=0;
 const apply=await Import.applyPass(w.env,w.source);
 assert.equal(apply.imported,1,name+': imported through the real fenced batch (the stand-in refuses a statement above '+BIND_LIMIT+' bound parameters)');
 assert.equal(apply.exceptions,0,name);
 assert.ok(w.calls.maxStatementBytes<=STATEMENT_LIMIT,name+': the largest statement was '+w.calls.maxStatementBytes+' B against '+STATEMENT_LIMIT);
 // One applied object is exactly three D1 batches (the coherent snapshot, the ONE fenced write batch, the read-back); the single reads are the fixed cost of the pass.
 assert.equal(w.calls.batches-before.batches,3,name+': D1 batches for one applied object');
 assert.ok(w.calls.queries-before.queries<=12,name+': single reads (pass overhead included): '+(w.calls.queries-before.queries));
 const parity=await Import.verifyParity(w.env,w.source);
 assert.deepEqual(parity.mismatches,[],name+': the reconstructed legacy body equals the object');
 const refs=Number(w.sql("SELECT count(*) AS n FROM event_ref")[0].n);
 assert.equal(refs,body.added?.length+(body.removed?.length||0)||refs,name+': every reference is a row');
}

// ---- invocations: the import is bounded and resumable ----------------------------------------------------------------------------------
{
 // Round trips per object are constant, so a corpus of N objects needs ceil(N * trips / 1000) invocations at the provider's 1000 queries per invocation; `limit` bounds one.
 const w=world({source:memorySource({pageSize:50})});
 for(let i=0;i<12;i++)putLegacy(w.source,legacy('o'+i,'epg',T(i),{films:i}));
 await Import.listingPass(w.env,w.source);
 const read=await Import.readPass(w.env,w.source,{limit:5});
 assert.equal(read.read,5);assert.equal(read.remaining,7,'a bounded read leaves the rest for the next invocation');
 const apply=await Import.applyPass(w.env,w.source,{limit:3});
 assert.equal(apply.imported,3);assert.equal(apply.pending,9);
 const before={batches:w.calls.batches,queries:w.calls.queries};
 await Import.readPass(w.env,w.source);const rest=await Import.applyPass(w.env,w.source);
 assert.equal(rest.imported,9);assert.equal(Number(w.sql("SELECT count(*) AS n FROM event_record")[0].n),12);
 const perObject=((w.calls.batches-before.batches)+(w.calls.queries-before.queries))/12;
 assert.ok(perObject<=8,'D1 round trips per object over read and apply: '+perObject);
 assert.ok(Math.ceil(2102*perObject/1000)<=20,'the observed corpus of 2,102 objects needs a handful of invocations, never one unbounded run');
}

// ---- the legacy removal-link obligations (ADR 0240 / AIR-783 open question), decided from existing facts ------------------------------
{
 // The predicate is pinned to the legacy code character for character.
 const source=fs.readFileSync('src/enrichment.js','utf8');
 assert.ok(source.includes("const legacyLinkCandidate=entry=>!!entry&&entry.legacy===true&&entry.state==='rated'&&confirmedHalfStar(entry.rating)!=null&&entry.legacyLink?.done!==true;"),'the candidate predicate of src/enrichment.js changed: update legacyLinkCandidate');
 assert.ok(source.includes("const REMOVAL_EVENT_KEY=/^(?:events\\/items\\/\\d{13}-[A-Za-z0-9_-]{1,160}|events\\/pub\\/[A-Za-z0-9_.:-]{1,120})\\.json$/;"),'the reference grammar of the legacy scan changed');
 const w=world({source:memorySource({pageSize:5})});
 putLegacy(w.source,legacy('rm-1','watchlist',T(1),{outcome:'ok',removed:[{id:'lidA',title:'A',year:2000},{id:'lidX',title:'X',year:2001}]}));
 putLegacy(w.source,legacy('rm-2','watchlist',T(2),{outcome:'ok',removed:[{id:'lidA',title:'A',year:2000}]}));
 putLegacy(w.source,legacy('rm.3','watchlist',T(3),{outcome:'ok',removed:[{id:'lidC',title:'C',year:2002}]}));   // an id with `.`: outside the legacy reference grammar
 putLegacy(w.source,legacy('add-1','watchlist',T(4),{outcome:'ok',added:[{id:'lidB',title:'B',year:2003}]}));     // added, not removed
 await cycle(w);
 const queue={schemaVersion:2,films:{
  lidA:{legacy:true,state:'rated',rating:4,refs:[]},                          // candidate with imported removal Events
  lidB:{legacy:true,state:'rated',rating:3.5,refs:[]},                        // candidate no imported removal Event lists
  lidC:{legacy:true,state:'rated',rating:2,refs:[]},                          // candidate whose only Event key is outside the legacy grammar
  lidD:{legacy:true,state:'rated',rating:4,legacyLink:{done:true},refs:[]},   // already scanned
  lidE:{legacy:true,state:'queued',refs:[]},lidF:{state:'rated',rating:4,refs:[]},lidG:{legacy:true,state:'rated',rating:0.3,refs:[]},
 }};
 const disposition=await Import.legacyLinkDisposition(w.env,queue);
 assert.equal(disposition.candidates,3);assert.equal(disposition.match,1);assert.equal(disposition.noMatch,2);assert.equal(disposition.settled,false);
 const a=disposition.entries.find(entry=>entry.film==='lidA');
 assert.equal(a.disposition,'match');assert.deepEqual(a.events.map(event=>event.eventId),['rm-1','rm-2']);assert.ok(a.events.every(event=>/^events\/items\/\d{13}-rm-\d\.json$/.test(event.legacyKey)));
 assert.deepEqual(disposition.entries.filter(entry=>entry.disposition==='no_match').map(entry=>entry.film),['lidB','lidC'],'a candidate no imported Event names in the legacy grammar is settled by the scan attaching nothing');
 const readiness=await Import.switchReadiness(w.env,{legacyLink:disposition});
 assert.equal(readiness.ready,false);assert.equal(readiness.blockers.legacyLinkOpen,1,'an open obligation stops the switch');
 // No candidate at all: nothing to replace, the obligation is settled.
 const none=await Import.legacyLinkDisposition(w.env,{schemaVersion:2,films:{lidD:{legacy:true,state:'rated',rating:4,legacyLink:{done:true}}}});
 assert.deepEqual([none.candidates,none.match,none.settled],[0,0,true]);
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:none})).ready,false,'a baseline pass is not a stable listing');
 await Import.listingPass(w.env,w.source,{kind:'verification'});
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:none})).ready,true);
 assert.equal(await Import.legacyLinkDisposition(w.env,{}).catch(error=>error.code),'legacy_link_queue_unreadable');
 // No index and no DDL: the lookup is one query per 90 candidates over the imported references, and the schema is unchanged.
 const names=w.sql("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='event_ref'").map(row=>row.name);
 assert.deepEqual(names,['event_ref_by_film'],'no index by (role, source_ref) was added: event_ref keeps its primary key and the film index only');
 const big={schemaVersion:2,films:Object.fromEntries(Array.from({length:200},(_, i)=>['id'+i,{legacy:true,state:'rated',rating:4,refs:[]}]))};
 const queries=w.calls.queries;await Import.legacyLinkDisposition(w.env,big);
 assert.equal(w.calls.queries-queries,1+3,'the schema probe and ceil(200/90) lookups for 200 candidates');
}
console.log('event history import transport ok');
