// AIR-783 / ADR 0240 decision 5, class (a): the Letterboxd slot close publishes its two Events through the shared D1 publisher IN THE SAME BATCH as the frozen
// slot outcome. Offline: the REAL migrations on scratch sqlite, the REAL publisher (src/event-record-store.js) and the REAL closeSlot. AIR-802 keep: the transport
// ack columns stay because leftover pending drain is still owed work; same-D1 close replaces only the drain of a NEW close.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import * as Sync from '../src/letterboxd-sync.js';
import * as Store from '../src/event-record-store.js';
import {makeClock,makeNetwork,makeBucket,loadContext,plain,g} from './ratings-harness.mjs';

const KEY='2026-12-05T1030';
const NOW=Date.parse('2026-12-05T17:30:00.000Z');
const EVENT_IDS=['lbsync-20261205T1030-ratings','lbsync-20261205T1030-watchlist'];
const port={planEventInsert:Store.planEventInsert};
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);

function world({upTo=Infinity,key=KEY,d1=true}={}){
 const file=migrated(upTo);
 if(upTo>=62&&d1)switchEventsToD1(file);
 sql(file,"INSERT INTO letterboxd_sync_mode (id,mode,epoch,changed_at,revision,write_id) VALUES (1,'cloudflare',1,'2026-12-05T00:00:00.000Z',1,'m0')");
 sql(file,`INSERT INTO letterboxd_slot (slot_key,due_at,series,epoch,status,phase,budget_consecutive,budget_total,updated_at,revision,write_id,started_at) VALUES ('${key}','2026-12-05T18:00:00.000Z',0,1,'running','closing',0,0,'2026-12-05T17:00:00.000Z',1,'w0','2026-12-05T17:00:00.000Z')`);
 return {file,env:{DB:d1Standin(file)}};
}
const film=(n,extra={})=>({id:'f'+n,title:'Фильм '+n,year:2000+(n%20),...extra});
const WATCHLIST=(over={})=>({outcome:'committed',at:'2026-12-05T17:20:00.000Z',snapshotVersion:7,lastSuccessAt:'2026-12-05T17:20:00.000Z',total:300,
 added:[film(1,{tmdb:'11'}),film(2)],removed:[film(3,{rating:4.5,ratingObservedAt:'2026-12-01T10:00:00.000Z',explainedBy:['watched']}),film(4)],addedCount:2,removedCount:2,...over});
const RATINGS=(over={})=>({outcome:'finished',at:'2026-12-05T17:10:00.000Z',counts:{diaryPages:1},
 event:{runId:'run-1',trigger:'letterboxd_sync',state:'finished',cause:null,coverage:{films:10},diary:{pages:1,rows:2,added:0,updated:0,written:0,unchanged:2,skipped:0,conflicts:0},removal:{pending:0,checked:0,rated:0,resolved:0},details:{note:'ok'}},...over});
const close=(env,slot,extra={})=>Sync.closeSlot(env,slot,{status:'finished',ratings:RATINGS(),watchlist:WATCHLIST(),reconciliation:'done',epoch:1,now:NOW,...extra});
const slotOf=async env=>Sync.readSlot(env,KEY);

// ---- AIR-1195 / ADR 0311: a removed Film gets no new Event; the counts follow the names ------------------------------------------
{
 const {file,env}=world();
 sql(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:gone',1,'Gone','2026-01-01T00:00:00.000Z');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:gone','letterboxd','f2',1,0),('film:gone','letterboxd','f4',1,0);
INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('r1','film:gone','remove',NULL,'site','2026-01-02T00:00:00.000Z')`);
 const ratings=RATINGS();ratings.event.details={added:[{id:'f2',rating:4}],updated:[{id:'f1',rating:3}]};
 await close(env,await slotOf(env),{d1Events:port,ratings});
 const stored=sql(file,'SELECT id,details FROM event_record ORDER BY id'),refs=JSON.stringify(sql(file,'SELECT * FROM event_ref'))+JSON.stringify(stored);
 assert.ok(!/"f2"|"f4"|Фильм 2|Фильм 4/.test(refs),refs);
 assert.ok(/"f1"/.test(refs));
 const watchlist=JSON.parse(stored.find(row=>row.id===EVENT_IDS[1]).details);
 assert.deepEqual([watchlist.addedCount,watchlist.removedCount],[1,1]);
}

// ---- the legacy path is unchanged without the port ------------------------------------------------------------------------
let legacyPayloads;
{
 const {file,env}=world({d1:false});
 const result=await close(env,await slotOf(env));
 assert.equal(result.closed,true);
 const rows=sql(file,'SELECT type,status,attempts,delivered_at,payload_json FROM letterboxd_slot_event ORDER BY type');
 assert.deepEqual(rows.map(row=>[row.type,row.status,row.attempts,row.delivered_at]),[['ratings','pending',0,null],['watchlist','pending',0,null]],'legacy: two pending carrier rows');
 assert.equal(count(file,'event_record'),0,'legacy: no D1 Event');
 legacyPayloads=Object.fromEntries(rows.map(row=>[row.type,row.payload_json]));
}

// ---- keep: owed work is the pending marker, not absence of event_record (ADR 0240 decision 2) --------------------------------------
{
 const source=fs.readFileSync('src/letterboxd-sync.js','utf8');
 const drain=source.split('export async function deliverEvents')[1].split('export async function slotEventRef')[0];
 assert.ok(drain.includes("WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)"),'the drain reads the pending index');
 assert.ok(!/FROM\s+event_record/i.test(drain),'the drain never anti-joins event_record');
 assert.ok(drain.includes("UPDATE letterboxd_slot_event SET attempts = ?, next_retry_at = ?"),'a failed row still backs off on attempts and next_retry_at');
 assert.ok(source.includes("SELECT COUNT(*) AS n FROM letterboxd_slot_event WHERE status = 'pending'"),'the Monitor counts pending rows, not missing Events');
}
{
 const {file,env}=world({d1:false});
 await close(env,await slotOf(env));
 assert.equal(count(file,'letterboxd_slot_event',"status='pending'"),2);
 assert.equal(count(file,'event_record'),0);
 switchEventsToD1(file);
 const leftover=await Sync.deliverEvents(env,{now:NOW});
 assert.equal(leftover.delivered,2,'a leftover pending row without an Event is owed');
 assert.equal(count(file,'event_record'),2);
 assert.equal(count(file,'letterboxd_slot_event',"status='pending'"),0);
}
{
 const {file,env}=world({d1:false});
 await close(env,await slotOf(env));
 sql(file,`UPDATE letterboxd_slot_event SET status='delivered',delivered_at='2026-12-05T17:30:00.000Z',attempts=1 WHERE slot_key='${KEY}'`);
 switchEventsToD1(file);
 assert.equal(count(file,'event_record'),0);
 const stats=await Sync.deliverEvents(env,{now:NOW});
 assert.deepEqual(stats,{delivered:0,failed:0,pending:0},'a delivered carrier with no Event is not owed');
 assert.equal(count(file,'event_record'),0);
}

// ---- one batch: frozen outcome, both Events, delivered carriers --------------------------------------------------------------
{
 const {file,env}=world();
 const batches=[];
 const real=env.DB.batch.bind(env.DB);
 env.DB.batch=async statements=>{batches.push(statements.length);return real(statements);};
 const before=await slotOf(env);
 const result=await close(env,before,{d1Events:port});
 assert.equal(result.closed,true);
 assert.equal(batches.length,1,'the slot close is ONE db.batch (the planner reads in its own earlier call, never writes)');
 assert.equal(result.slot.status,'finished');
 assert.equal(count(file,'event_record'),2);
 const events=sql(file,'SELECT id,type,origin,occurred_at,child_count,source_count,seq FROM event_record ORDER BY id');
 assert.deepEqual(events.map(row=>row.id),EVENT_IDS);
 assert.deepEqual(events.map(row=>[row.type,row.origin,row.occurred_at]),[['ratings','live','2026-12-05T17:10:00.000Z'],['watchlist','live','2026-12-05T17:20:00.000Z']],'the frozen phase time is the occurrence; published_at is the database clock');
 // the carrier keeps the byte-identical frozen payload of the legacy path and is born delivered, so the legacy drainer never publishes a second copy
 const carriers=sql(file,'SELECT type,status,attempts,delivered_at,payload_json FROM letterboxd_slot_event ORDER BY type');
 assert.deepEqual(carriers.map(row=>[row.type,row.status,row.attempts]),[['ratings','delivered',0],['watchlist','delivered',0]]);
 assert.ok(carriers.every(row=>row.delivered_at==='2026-12-05T17:30:00.000Z'));
 for(const row of carriers)assert.equal(row.payload_json,legacyPayloads[row.type],'the frozen payload is identical to the legacy one: '+row.type);
 // watchlist: films are typed references in the frozen order; counts and everything else stay in details
 const stored=await Store.readEvent(env,EVENT_IDS[1]);
 assert.deepEqual(stored.refs.map(ref=>[ref.role,ref.ord,ref.source_ref,ref.title]),[['added',0,'f1','Фильм 1'],['added',1,'f2','Фильм 2'],['removed',0,'f3','Фильм 3'],['removed',1,'f4','Фильм 4']]);
 const removed=stored.refs.find(ref=>ref.role==='removed'&&ref.ord===0);
 assert.equal(removed.rating,4.5);assert.equal(removed.rating_observed_at,'2026-12-01T10:00:00.000Z');assert.equal(removed.explained_by,'["watched"]');
 assert.equal(stored.refs.find(ref=>ref.source_ref==='f1').tmdb,'11');
 const details=JSON.parse(stored.row.details);
 assert.deepEqual([details.outcome,details.status,details.snapshotVersion,details.total,details.addedCount,details.removedCount,details.baseline,details.slot],['committed','success',7,300,2,2,false,KEY]);
 for(const key of ['type','added','removed','pub'])assert.ok(!(key in details),key+' is a column or a reference, not details');
 assert.deepEqual(stored.sources.map(source=>[source.kind,source.ord,source.ref]),[['slot',0,KEY]]);
 // ratings: the AIR-361 contract is the bounded details, the slot and the run are typed sources, no film relation
 const ratings=await Store.readEvent(env,EVENT_IDS[0]);
 assert.equal(ratings.refs.length,0);
 const rd=JSON.parse(ratings.row.details);
 assert.deepEqual([rd.state,rd.slot,rd.runId,rd.diary.rows,rd.details.note],['finished',KEY,'run-1',2,'ok']);
 assert.deepEqual(ratings.sources.map(source=>[source.kind,source.ref]),[['run','run-1'],['slot',KEY]]);
 // the derived legacy key is a registered alias (the removal queue's reference to the not-yet-existing object resolves to this Event)
 assert.deepEqual(sql(file,'SELECT legacy_key,event_id FROM event_legacy_key ORDER BY event_id').map(row=>row.event_id),EVENT_IDS);
 assert.equal(sql(file,"SELECT legacy_key FROM event_legacy_key WHERE event_id=?".replace('?',"'"+EVENT_IDS[1]+"'"))[0].legacy_key,Sync.eventObjectKey('2026-12-05T17:20:00.000Z',EVENT_IDS[1]));
 // no extra announcement: the legacy drainer has nothing pending and writes no object; the visibility is the one D1 row per type
 const puts=[];
 const delivered=await Sync.deliverEvents({...env,BUCKET:{put:async(...args)=>{puts.push(args);return {};}}},{now:NOW});
 assert.deepEqual(delivered,{delivered:0,failed:0,pending:0});assert.equal(puts.length,0);
 assert.equal(count(file,'event_record'),2);
 // the same close again (stale revision, a retry after a lost reply) changes nothing: zero CAS, no second Event, no second carrier
 const again=await close(env,before,{d1Events:port});
 assert.equal(again.closed,false);
 assert.equal(count(file,'event_record'),2);assert.equal(count(file,'letterboxd_slot_event'),2);
 assert.equal(count(file,'event_ref'),4);
}

// ---- zero CAS, fence, conflict, absent schema, lost reply: nothing partial ----------------------------------------------------
{
 // zero CAS: the slot moved under the writer (a concurrent update, not a close). Nothing of the batch commits.
 const {file,env}=world();
 const stale=await slotOf(env);
 sql(file,`UPDATE letterboxd_slot SET revision=revision+1,write_id='w1' WHERE slot_key='${KEY}'`);
 const result=await close(env,stale,{d1Events:port});
 assert.equal(result.closed,false);
 assert.equal(count(file,'event_record'),0,'no Event for a slot this call did not close');
 assert.equal(count(file,'event_ref'),0);assert.equal(count(file,'event_legacy_key'),0);assert.equal(count(file,'letterboxd_slot_event'),0);
 assert.equal((await slotOf(env)).closedAt,null);
}
{
 // epoch fence: a stale epoch refuses the whole batch with the existing code
 const {file,env}=world();
 const slot=await slotOf(env);
 assert.equal(await code(close(env,slot,{d1Events:port,epoch:2})),'epoch_mismatch');
 assert.equal(count(file,'event_record'),0);assert.equal(count(file,'letterboxd_slot_event'),0);assert.equal((await slotOf(env)).closedAt,null);
}
{
 // a different Event already holds one id: the whole batch aborts, the slot stays open (closable by the existing recovery), nothing is acknowledged
 const {file,env}=world();
 await Store.publishEvent(env,{id:EVENT_IDS[1],type:'watchlist',occurredAt:'2026-12-05T17:20:00.000Z',details:{outcome:'other'},refs:[],sources:[]});
 assert.equal(await code(close(env,await slotOf(env),{d1Events:port})),'event_identity_conflict');
 assert.equal(count(file,'event_record'),1,'only the foreign Event; the ratings Event rolled back with the batch');
 assert.equal(count(file,'letterboxd_slot_event'),0);assert.equal((await slotOf(env)).closedAt,null);
}
{
 // a schema below 59 refuses before anything is planned or written (fail-closed, never a silent fall back to the carrier)
 const {file,env}=world({upTo:58});
 assert.equal(await code(close(env,await slotOf(env),{d1Events:port})),'event_record_schema_absent');
 assert.equal(count(file,'letterboxd_slot_event'),0);assert.equal((await slotOf(env)).closedAt,null);
 // and the legacy path on the same database is unaffected
 assert.equal((await close(env,await slotOf(env))).closed,true);
 assert.equal(count(file,'letterboxd_slot_event','status=\'pending\''),2);
}
{
 // lost reply: the batch committed, the answer did not arrive. The retry (stale slot object) is a zero CAS: no duplicate Event, no second announcement
 const {file,env}=world();
 const real=env.DB.batch.bind(env.DB);
 env.DB.batch=async statements=>{await real(statements);throw new Error('network lost');};
 const slot=await slotOf(env);
 assert.equal(await code(close(env,slot,{d1Events:port})),'d1_unavailable');
 env.DB.batch=real;
 assert.equal(count(file,'event_record'),2,'the first attempt did commit');
 const retry=await close(env,slot,{d1Events:port});
 assert.equal(retry.closed,false);
 assert.equal(count(file,'event_record'),2);assert.equal(count(file,'letterboxd_slot_event'),2);
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM event_legacy_key')[0].n,2);
}
{
 // a publisher refusal before any write (an invalid frozen time) leaves the slot open and writes nothing
 const {file,env}=world();
 assert.equal(await code(close(env,await slotOf(env),{d1Events:port,ratings:RATINGS({at:'not a time'})})),'event_invalid_occurred_at');
 assert.equal(count(file,'event_record'),0);assert.equal((await slotOf(env)).closedAt,null);
}

// ---- real shapes: caps, fitPayload, interrupted, skipped, the all-null contract ----------------------------------------------
{
 // FILM_CAP stays: 150 added and 120 removed keep 100 + 100 references and the real counts; no product cap is added or removed
 const {file,env}=world();
 const added=Array.from({length:150},(_,n)=>film(n+1)),removed=Array.from({length:120},(_,n)=>film(n+500));
 await close(env,await slotOf(env),{d1Events:port,watchlist:WATCHLIST({added,removed,addedCount:150,removedCount:120})});
 const stored=await Store.readEvent(env,EVENT_IDS[1]);
 assert.equal(stored.refs.filter(ref=>ref.role==='added').length,100);assert.equal(stored.refs.filter(ref=>ref.role==='removed').length,100);
 const details=JSON.parse(stored.row.details);
 assert.deepEqual([details.addedCount,details.removedCount],[150,120],'the frozen counts survive the cap');
 const carrier=JSON.parse(sql(file,"SELECT payload_json FROM letterboxd_slot_event WHERE type='watchlist'")[0].payload_json);
 assert.equal(carrier.added.length,100,'the carrier keeps the identical capped payload');
}
{
 // fitPayload: an oversized ratings contract is dropped exactly as before, with its markers, and the Event carries the same fitted body
 const {file,env}=world();
 const huge=RATINGS();huge.event.details={blob:'я'.repeat(19000)};
 await close(env,await slotOf(env),{d1Events:port,ratings:huge});
 const legacy=JSON.parse(sql(file,"SELECT payload_json FROM letterboxd_slot_event WHERE type='ratings'")[0].payload_json);
 assert.equal(legacy.detailsDropped,true);
 const rd=JSON.parse((await Store.readEvent(env,EVENT_IDS[0])).row.details);
 assert.equal(rd.detailsDropped,true);assert.equal(rd.details,null);
 assert.deepEqual(rd,Object.fromEntries(Object.entries(legacy).filter(([key])=>key!=='type')),'the Event details are the fitted payload minus the type column');
}
{
 // interrupted ratings without the pipeline contract: the honest unknown (null groups, no zero), no run source when none is named
 const {env}=world();
 await close(env,await slotOf(env),{d1Events:port,status:'interrupted',ratings:{outcome:'interrupted',reason:'lease_lost',phase:'diary',counts:{diaryPages:0}},watchlist:{outcome:'interrupted',reason:'lease_lost'}});
 const ratings=await Store.readEvent(env,EVENT_IDS[0]);
 const rd=JSON.parse(ratings.row.details);
 assert.deepEqual([rd.state,rd.cause,rd.interruptedPhase,rd.diary,rd.removal,rd.reason],['unknown','interrupted','diary',null,null,'lease_lost']);
 assert.deepEqual(ratings.sources.map(source=>source.kind),['slot']);
 const watchlist=await Store.readEvent(env,EVENT_IDS[1]);
 assert.equal(watchlist.refs.length,0);
 assert.equal(JSON.parse(watchlist.row.details).status,'error');
}
{
 // a missed slot (ensure's path): both Events, neutral, no films
 const {file,env}=world();
 await close(env,await slotOf(env),{d1Events:port,status:'skipped_missed',ratings:{outcome:'skipped_missed',at:'2026-12-05T17:30:00.000Z'},watchlist:{outcome:'skipped_missed',at:'2026-12-05T17:30:00.000Z'},reconciliation:'skipped'});
 assert.equal(count(file,'event_record'),2);
 assert.equal(JSON.parse((await Store.readEvent(env,EVENT_IDS[1])).row.details).status,'warning');
 assert.equal(count(file,'letterboxd_slot_event',"status='delivered'"),2);
}

// ---- review P1: the REAL slot-owned Ratings contract (the pipeline's own ratingsEventOf with slotOwned) -----------------------------
{
 const {clock,FakeDate,crypto}=makeClock(Date.parse('2026-12-05T17:00:00.000Z'));
 const R=g(loadContext({net:makeNetwork(),clock,FakeDate,crypto}),'LetterboxdRatings');
 const run=({pageMore={added:3},incomplete=true,updated=[{id:'lidU',title:'Фильм У',year:1990,tmdb:'222',rating:3,from:4.5},{id:'lidN',title:'Фильм Н',year:2012,rating:2,from:null}]}={})=>({
  runId:'run-9',state:'finished',trigger:'scheduled',slotKey:KEY,finishedAt:'2026-12-05T17:10:00.000Z',
  diary:{counts:{pages:1,rows:5,added:2,updated:2},facts:{written:4,unchanged:1,skipped:0,conflicts:0},
   pageChanges:{'1':{state:'applied',news:2,...(incomplete?{incomplete:true}:{}),added:[{id:'lidA',title:'Фильм А',year:2001,tmdb:'111',rating:4},{id:'lidB',title:'Фильм Б',year:2010}],updated,rated:[],resolved:[],more:pageMore}}},
  removal:{lookup:{checked:1,rated:1},settled:{resolved:0},changes:{added:[],updated:[],rated:[{id:'lidR',title:'Удалённый',year:1999,rating:3.5}],resolved:[],more:{}}}});
 const contract=input=>plain(R.ratingsEventOf(input,{slotOwned:true}));
 const event=contract(run());
 assert.ok(event.details.added.length===2&&event.details.updated.length===2&&event.details.rated.length===1,'the real builder emits the three film lists');
 assert.equal(event.details.more.added,3);assert.equal(event.details.incomplete,true);
 const legacy=world({d1:false}),d1=world();
 await close(legacy.env,await slotOf(legacy.env),{ratings:{outcome:'finished',at:event.at,event}});
 await close(d1.env,await slotOf(d1.env),{d1Events:port,ratings:{outcome:'finished',at:event.at,event}});
 const pay=(file)=>sql(file,"SELECT payload_json FROM letterboxd_slot_event WHERE type='ratings'")[0].payload_json;
 assert.equal(pay(d1.file),pay(legacy.file),'the frozen carrier is byte-identical to the legacy one');
 const stored=await Store.readEvent(d1.env,EVENT_IDS[0]);
 assert.deepEqual(stored.refs.map(ref=>[ref.role,ref.ord,ref.source_kind,ref.source_ref,ref.title,ref.year,ref.tmdb,ref.rating,ref.previous_rating]),[
  ['added',0,'letterboxd','lidA','Фильм А',2001,'111',4,null],['added',1,'letterboxd','lidB','Фильм Б',2010,null,null,null],
  ['rated',0,'letterboxd','lidR','Удалённый',1999,null,3.5,null],
  ['updated',0,'letterboxd','lidU','Фильм У',1990,'222',3,4.5],['updated',1,'letterboxd','lidN','Фильм Н',2012,null,2,null]],'typed rows in group and original order, `from` as previous_rating, no guessed film_id');
 assert.ok(stored.refs.every(ref=>ref.film_id===null));
 const rd=JSON.parse(stored.row.details);
 assert.deepEqual(Object.keys(rd.details).sort(),['incomplete','more'],'no competing JSON copy of the film lists; the non-list facts stay');
 assert.deepEqual(rd.details.more,{added:3});assert.equal(rd.diary.rows,5);assert.equal(rd.removal.rated,1);assert.equal(rd.runId,'run-9');
 assert.equal(count(d1.file,'event_ref',"event_id='"+EVENT_IDS[0]+"'"),5);
 // empty and unknown cases: no change at all (no `details` key), and an unknown run (null groups, no details): nothing to move, nothing invented
 for(const [name,input] of [['empty',{...run(),diary:{counts:{pages:1,rows:1},facts:{written:0,unchanged:1,skipped:0,conflicts:0},pageChanges:{}},removal:{lookup:{checked:0,rated:0},settled:{resolved:0}}}],['unknown',{...run(),state:'unknown',interruptedPhase:'diary',diary:null,removal:null}]]){
  const w=world(),e=contract(input);
  await close(w.env,await slotOf(w.env),{d1Events:port,ratings:{outcome:'finished',at:e.at,event:e}});
  const stored=await Store.readEvent(w.env,EVENT_IDS[0]);
  if(name==='empty'){assert.equal(stored,null,'AIR-1108: a clean run with no change is not news');assert.equal(count(w.file,'letterboxd_slot_event',"status='delivered'"),2,'the carrier is born delivered');continue;}
  assert.equal(stored.refs.length,0,name+': no references');
  assert.equal('details' in JSON.parse(stored.row.details),'details' in e,name+': the presence of `details` is the contract\'s own');
 }
 // `from` absent vs a non-stored earlier rating: the column cannot tell them apart (null); a list with no `from` key yields no previous rating
 // an over-cap list keeps the builder's own cap (25 shown) and its `more` count; nothing is re-capped
 const many=Array.from({length:40},(_,n)=>({id:'m'+n,title:'М'+n,year:2000,rating:3}));
 const big=contract({...run({pageMore:{},incomplete:false,updated:[]}),diary:{...run().diary,pageChanges:{'1':{state:'applied',news:2,added:many,updated:[],rated:[],resolved:[],more:{}}}}});
 const w=world();
 await close(w.env,await slotOf(w.env),{d1Events:port,ratings:{outcome:'finished',at:big.at,event:big}});
 const bigStored=await Store.readEvent(w.env,EVENT_IDS[0]);
 assert.equal(bigStored.refs.filter(ref=>ref.role==='added').length,25);assert.deepEqual(JSON.parse(bigStored.row.details).details.more,{added:15});
 // a malformed list entry is refused before any write, never silently dropped
 const bad=world();
 const broken={...event,details:{...event.details,added:[{title:'без id'}]}};
 assert.equal(await code(close(bad.env,await slotOf(bad.env),{d1Events:port,ratings:{outcome:'finished',at:event.at,event:broken}})),'event_invalid_ref');
 assert.equal(count(bad.file,'event_record'),0);assert.equal((await slotOf(bad.env)).closedAt,null);
}
{
 // a PARTIAL 0059 schema (a table without its triggers) is refused, not treated as absent and not written through
 const w=world({upTo:58});
 sql(w.file,'CREATE TABLE event_ref (x INTEGER)');
 assert.equal(await code(close(w.env,await slotOf(w.env),{d1Events:port})),'event_record_schema_invalid');
 assert.equal(count(w.file,'letterboxd_slot_event'),0);assert.equal((await slotOf(w.env)).closedAt,null);
}

// ---- the planner alone writes nothing; the Event has no visibility outside the caller's batch ----------------------------------
{
 const {file,env}=world();
 const plan=await Store.planEventInsert(env,{id:'x-1',type:'watchlist',occurredAt:'2026-12-05T10:00:00Z',details:{},refs:[],sources:[]});
 assert.equal(count(file,'event_record'),0,'planning is not publishing');
 assert.match(plan.gen,/^[0-9a-f]{64}$/);
 const old=world({upTo:58});
 assert.equal(await code(Store.planEventInsert(old.env,{id:'x-1',type:'watchlist',occurredAt:'2026-12-05T10:00:00Z',details:{},refs:[],sources:[]})),'event_record_schema_absent');
}
console.log('letterboxd slot close D1 events: ok');

// ---- AIR-1108: a phase that succeeded and changed nothing writes no Event, on both routes; its carrier is born delivered and nothing is owed ----------------------
{
 const quietRatings=()=>{const r=RATINGS();delete r.event.details;return r;};
 const quietWatchlist=()=>WATCHLIST({outcome:'no_change',added:[],removed:[],addedCount:0,removedCount:0});
 for(const d1 of [true,false]){
  const {file,env}=world({d1});
  const result=await close(env,await slotOf(env),{...(d1?{d1Events:port}:{}),ratings:quietRatings(),watchlist:quietWatchlist()});
  assert.equal(result.closed,true);assert.equal(result.slot.status,'finished');assert.equal(result.slot.ratings.outcome,'finished');assert.equal(result.slot.watchlist.outcome,'no_change');
  assert.equal(count(file,'letterboxd_slot_event',"status='delivered'"),2,'both carriers, born delivered');assert.equal(count(file,'letterboxd_slot_event',"status='pending'"),0,'nothing owed');
  assert.equal(count(file,'event_record'),0);
  if(!d1)switchEventsToD1(file);
  assert.deepEqual(await Sync.deliverEvents(env,{now:NOW}),{delivered:0,failed:0,pending:0},'never retried');
  // a replay of the closed slot changes nothing
  assert.equal((await close(env,result.slot,{...(d1?{d1Events:port}:{}),ratings:quietRatings(),watchlist:quietWatchlist()}).catch(()=>({closed:false}))).closed,false);
  assert.equal(count(file,'event_record'),0);
 }
 // Anything that is not a clean no-change stays news, per part
 for(const [name,over,expected] of [
  ['a failed reconciliation',{reconciliation:'error'},[EVENT_IDS[0]]],
  ['a slot failure',{failureCode:'config_invalid'},EVENT_IDS],
  ['a warning watchlist',{watchlist:WATCHLIST({outcome:'incomplete',added:[],removed:[],addedCount:0,removedCount:0})},[EVENT_IDS[1]]],
  ['a first baseline',{watchlist:WATCHLIST({baseline:true,added:[],removed:[],addedCount:0,removedCount:0})},[EVENT_IDS[1]]],
  ['a rated removal',{ratings:(()=>{const r=quietRatings();r.event.removal={...r.event.removal,rated:1};return r;})()},[EVENT_IDS[0]]],
 ['a new unmatched item',{ratings:(()=>{const r=quietRatings();r.event.diary={...r.event.diary,unresolved:1,unresolvedNew:1};return r;})()},[EVENT_IDS[0]]],
  ['an unmatched item already announced',{ratings:(()=>{const r=quietRatings();r.event.diary={...r.event.diary,unresolved:1,unresolvedNew:0};return r;})()},[]],
  ['an unmatched count with no comparison',{ratings:(()=>{const r=quietRatings();r.event.diary={...r.event.diary,unresolved:1};return r;})()},[EVENT_IDS[0]]],
  ['a feed gap',{ratings:(()=>{const r=quietRatings();r.event.feed_gap={lastStoredDate:'2026-11-01'};return r;})()},[EVENT_IDS[0]]],
 ]){
  const {file,env}=world();
  await close(env,await slotOf(env),{d1Events:port,ratings:quietRatings(),watchlist:quietWatchlist(),...over});
  assert.deepEqual(sql(file,'SELECT id FROM event_record ORDER BY id').map(row=>row.id),expected,name);
 }
}
