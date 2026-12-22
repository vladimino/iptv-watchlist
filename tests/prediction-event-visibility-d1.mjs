import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-786 / ADR 0240 decision 5 + ADR 0194 decisions 6-8: the Predictions outbox visibility adapter (src/prediction-event-visibility-d1.js).
// AIR-803 keep: owed work is state='pending' (attempts, since, last_attempt_at, settled_at stay), not absence of event_record.
// Offline: the REAL migrations on scratch sqlite behind the D1 stand-in, the REAL shared publisher (planEventInsert), the REAL Events authority marker, the REAL aux module (admit / settle / fail / compact).
// AIR-720 wired auxFlushRow on Events marker d1; the leftover r2 writeEvent+settleOutbox loop is retained while the marker is not d1.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Aux from '../src/prediction-aux-d1.js';
import * as V from '../src/prediction-event-visibility-d1.js';
import * as Store from '../src/event-record-store.js';
import * as Import from '../src/event-history-import.js';
import {memorySource,putLegacy,world as importWorld} from './event-history-import-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const STAMP='2026-12-09T10:00:00.000Z';
const GUARD={runId:'r1',epoch:1,token:null};
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT count(*) AS n FROM ${table} WHERE ${where}`)[0].n);

function world({events='d1',journal=false}={}){
 const file=migrated();
 sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 sql(file,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
 sql(file,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='"+STAMP+"' WHERE id=1");
 sql(file,"INSERT OR REPLACE INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','tk0',"+(Date.now()+3600000)+",'"+JSON.stringify({runId:'r1',epoch:1})+"')");
 if(events==='d1')switchEventsToD1(file);
 if(journal){
  const c={main:Number(sql(file,'SELECT generation AS g FROM prediction_domain_authority WHERE id=1')[0].g),aux:Number(sql(file,'SELECT generation AS g FROM prediction_aux_authority WHERE id=1')[0].g),rec:Number(sql(file,'SELECT revision AS g FROM prediction_recovery_revision WHERE id=1')[0].g)};
  sql(file,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=${c.main},aux_gen0=${c.aux},recovery_rev0=${c.rec} WHERE id=1`);
 }
 const hooks={beforeBatch:null,afterBatch:null};
 const real=d1Standin(file);
 const db=new Proxy(real,{get(target,key){
  if(key==='batch')return async list=>{if(list.length===4&&!hooks.snapshotsToo)return target.batch(list);/* the 4-statement Event snapshot read (readEvent) is a read, not the delivery batch */if(hooks.beforeBatch){const fn=hooks.beforeBatch;hooks.beforeBatch=null;await fn();}const out=await target.batch(list);if(hooks.afterBatch){const fn=hooks.afterBatch;hooks.afterBatch=null;await fn();}return out;};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 const env={DB:db,PREDICTION_DB_REQUIRED:'on'};
 return {file,db,env,hooks,auth:()=>Aux.readAuxAuthority(db,env)};
}
const terminal=(runId,over={})=>({id:'enrichment-'+runId,type:'enrichment',runId,at:'2026-12-09T09:30:00.000Z',queueSchemaVersion:6,stage:'complete',title:'Пакет прогнозов завершён',reason:'manifest_spent',trigger:'scheduled',added:2,updated:1,failed:0,checked:3,presentation:'batch_v2_terminal',protocol:'batch_v2',
 details:{processed:3,success:[{filmId:'film:1',title:'Один',year:2001,status:'created',rating:4,source:{kinds:['metadata']}},{filmId:'film:2',title:'Два',year:2002,status:'created',rating:3.5,source:{kinds:['metadata','web_research'],accesses:['full_text']}},{filmId:'film:3',title:'Три',status:'recalculated',source:{}}],failure:[]},...over});
const skipped=(id,over={})=>({id:'enrichment-skipped-'+id,type:'enrichment',at:'2026-12-09T09:31:00.000Z',stage:'skipped',protocol:'batch_v2',presentation:'batch_v2_skipped',reason:'already_running',requestId:id,...over});
const admitStop=async(w,runId,event=terminal(runId))=>(await Aux.admitOutbox(w.db,await w.auth(),{kind:'stop',identity:runId,event,journalKey:V.journalKeyOf(event),runId,guard:GUARD})).row;
const admitSkip=async(w,id,event=skipped(id))=>Aux.admitOutbox(w.db,await w.auth(),{kind:'skipped',identity:id,event,journalKey:V.journalKeyOf(event),fence:'target'});
const outboxRow=(file,key)=>sql(file,`SELECT * FROM prediction_event_outbox WHERE event_key='${key}'`)[0];
// A TEST-LOCAL stand-in for the orchestration in src/enrichment.js (auxDeliverPending/auxFlushRow): the bounded snapshot, up to 3 attempts per row through the primitive, failOutbox and compactSettled.
// AIR-720 wired the Worker; the module still exports ONLY the primitive. This loop is the same contract (a fresh authority per row; settled outcomes count as delivered).
const SETTLED=['published','confirmed','already_delivered','superseded','compacted'];
async function drive(w,{runId=null,limit=Aux.AUX_LIMITS.drainLimit,guard=GUARD,fence=null,now=Date.now}={}){
 const report={checked:0,delivered:0,failed:0,quarantined:0,codes:{}};
 const snapshot=await Aux.drainSnapshot(w.db,{runId,limit,now});
 for(const row of snapshot.pending){
  report.checked++;let done=false,last=null;
  for(let attempt=0;attempt<3&&!done;attempt++){
   try{const out=await V.publishOutboxRow(w.env,await w.auth(),row,{guard:fence?null:guard,fence,now});done=SETTLED.includes(out.outcome);if(done)report.delivered++;}
   catch(error){last=error;}
  }
  if(!done){report.failed++;report.codes[last?.code||'unknown']=(report.codes[last?.code||'unknown']||0)+1;
   const fresh=await Aux.readOutboxRow(w.db,row.eventKey);
   try{if(fresh&&fresh.state==='pending'&&await Aux.failOutbox(w.db,await w.auth(),fresh,{guard:fence?null:guard,fence,now})==='quarantined')report.quarantined++;}catch{}}
 }
 if(snapshot.compactable.length)await Aux.compactSettled(w.db,await w.auth(),{keys:snapshot.compactable,now});
 return report;
}
const eventRows=file=>sql(file,'SELECT seq,id,type,occurred_at,rev,gen,details,child_count,source_count FROM event_record ORDER BY seq');

// ---- the mapping ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const row={eventId:'enrichment-r1',at:'2026-12-09T09:30:00.000Z',journalKey:'events/pub/enrichment-r1.json',compacted:false,event:{...terminal('r1'),pub:2}};
 const input=V.eventInputOf(row);
 assert.deepEqual([input.id,input.type,input.occurredAt,input.phase,input.refs,input.sources],['enrichment-r1','enrichment','2026-12-09T09:30:00.000Z',null,[],[]]);
 assert.equal('pub' in input.details||'id' in input.details||'type' in input.details||'at' in input.details,false,'identity fields and the R2 transport marker are not Event content');
 assert.deepEqual(input.details.details.success.length,3,'every film row stays inside details, nothing is moved or dropped');
 assert.equal(input.details.stage,'complete');
 assert.equal(code(Promise.resolve().then(()=>V.eventInputOf({...row,compacted:true,event:null}))) instanceof Promise,true);
 assert.throws(()=>V.eventInputOf({...row,compacted:true,event:null}),{code:'outbox_compacted'});
 assert.throws(()=>V.eventInputOf({...row,event:{...row.event,type:'taste_profile'}}),{code:'event_unmappable_shape'});
 assert.throws(()=>V.eventInputOf({...row,eventId:'other'}),{code:'event_unmappable_shape'});
 for(const name of ['rev','seq','occurredAt','phase','refs','refsMore','origin'])assert.throws(()=>V.eventInputOf({...row,event:{...row.event,[name]:1}}),{code:'event_unmappable_shape'},name+' is reserved: refused, never renamed');
}

// ---- delivered in ONE batch: Event visible and row delivered together; replay is a no-op ---------------------------------------------------------------------------------------------------
{
 const w=world();
 const admitted=await admitStop(w,'r1');
 assert.equal(admitted.state,'pending');
 const out=await V.publishOutboxRow(w.env,await w.auth(),admitted,{guard:GUARD});
 assert.equal(out.outcome,'published');
 const rows=eventRows(w.file);
 assert.equal(rows.length,1);assert.equal(rows[0].id,'enrichment-r1');assert.equal(rows[0].type,'enrichment');assert.equal(rows[0].occurred_at,'2026-12-09T09:30:00.000Z');
 const details=JSON.parse(rows[0].details);
 assert.equal(details.details.success[1].source.accesses[0],'full_text');
 const row=outboxRow(w.file,'stop:r1');
 assert.equal(row.state,'delivered');assert.ok(row.settled_at);assert.equal(row.payload_digest,admitted.payloadDigest,'the digest of the admitted payload is preserved');assert.equal(row.payload_compacted,0,'not compacted at the flip (decision 8)');assert.ok(row.event_json,'the payload copy stays for 14 days');
 // exact replay: nothing is written, no new seq
 const again=await V.publishOutboxRow(w.env,await w.auth(),admitted,{guard:GUARD});
 assert.equal(again.outcome,'already_delivered');
 assert.equal(count(w.file,'event_record'),1);
 // the shared publisher classifies the same body as a replay too (no second seq, no new published_at)
 const replay=await Store.publishEvent(w.env,V.eventInputOf(await Aux.readOutboxRow(w.db,'stop:r1')));
 assert.equal(replay.outcome,'replayed');assert.equal(Number(replay.seq),Number(rows[0].seq));
 assert.equal(count(w.file,'prediction_event_outbox_state_count','state=\'delivered\' AND n=1'),1);
}

// ---- lost reply: the batch committed, the answer did not arrive ---------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const admitted=await admitStop(w,'r2');
 const auth=await w.auth();// the authority read is itself a batch: read it before arming a hook
 w.hooks.afterBatch=async()=>{throw new Error('D1_ERROR: network connection lost');};
 const out=await V.publishOutboxRow(w.env,auth,admitted,{guard:GUARD});
 assert.equal(out.outcome,'confirmed','the stored row decides: delivered with its Event proven');
 assert.equal(count(w.file,'event_record'),1);assert.equal(outboxRow(w.file,'stop:r2').state,'delivered');
 // a lost reply BEFORE the commit (the batch never ran): nothing is visible and the row is still pending
 const w2=world();const a2=await admitStop(w2,'r2');const auth2=await w2.auth();
 w2.hooks.beforeBatch=async()=>{throw new Error('D1_ERROR: network connection lost');};
 assert.equal(await code(V.publishOutboxRow(w2.env,auth2,a2,{guard:GUARD})),'event_visibility_unavailable');
 assert.equal(count(w2.file,'event_record'),0);assert.equal(outboxRow(w2.file,'stop:r2').state,'pending');
 assert.equal((await V.publishOutboxRow(w2.env,await w2.auth(),a2,{guard:GUARD})).outcome,'published','the retry publishes');
}

// ---- wrong witness / wrong fence / concurrent replay: nothing is half-written ---------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const admitted=await admitStop(w,'r3');
 // 1. a fence that is not ours: another run's lease
 assert.equal(await code(V.publishOutboxRow(w.env,await w.auth(),admitted,{guard:{runId:'r9',epoch:1,token:null}})),'prediction_aux_cas');
 assert.equal(count(w.file,'event_record'),0,'a refused fence writes no Event');assert.equal(outboxRow(w.file,'stop:r3').state,'pending');
 // 2. an unfenced call has no default
 assert.equal(await code(V.publishOutboxRow(w.env,await w.auth(),admitted,{})),'prediction_aux_guard');
 // 3. a stale aux generation (a cutover moved the marker)
 const stale=await w.auth();
 sql(w.file,"UPDATE prediction_aux_authority SET generation=generation+1 WHERE id=1");
 assert.equal(await code(V.publishOutboxRow(w.env,stale,admitted,{guard:GUARD})),'prediction_aux_cas');
 assert.equal(count(w.file,'event_record'),0);
 // 4. the Events authority is not d1: the shared gate refuses before any write
 const legacy=world({events:'r2'});
 const a4=await admitStop(legacy,'r3');
 assert.equal(await code(V.publishOutboxRow(legacy.env,await legacy.auth(),a4,{guard:GUARD})),'event_authority_legacy');
 assert.equal(count(legacy.file,'event_record'),0);assert.equal(outboxRow(legacy.file,'stop:r3').state,'pending');
 // 5. a row flipped to `delivered` by another path (the legacy R2 delivery, or any settle) between our read and our batch has NO D1 Event: it is never acknowledged, the call fails closed
 const c=world();const a5=await admitStop(c,'r5');const auth5=await c.auth();
 c.hooks.beforeBatch=async()=>{sql(c.file,"UPDATE prediction_event_outbox SET state='delivered', settled_at='"+STAMP+"' WHERE event_key='stop:r5'");};
 assert.equal(await code(V.publishOutboxRow(c.env,auth5,a5,{guard:GUARD})),'event_visibility_unproven');
 assert.equal(count(c.file,'event_record'),0,'the losing batch rolled back and no Event is claimed');
 // 5b. a row stored as `delivered` with no Event (legacy-delivered) is not acknowledged either
 const c2=world();await admitStop(c2,'r5b');sql(c2.file,"UPDATE prediction_event_outbox SET state='delivered', settled_at='"+STAMP+"' WHERE event_key='stop:r5b'");
 assert.equal(await code(V.publishOutboxRow(c2.env,await c2.auth(),'stop:r5b',{guard:GUARD})),'event_visibility_unproven');
 // 5c. a twin that delivered the SAME identity through this primitive between our read and our batch is confirmed with its Event proven
 const c3=world();const a5c=await admitStop(c3,'r5c');const auth5c=await c3.auth();
 c3.hooks.beforeBatch=async()=>{await V.publishOutboxRow(c3.env,await c3.auth(),a5c,{guard:GUARD});};
 const twin=await V.publishOutboxRow(c3.env,auth5c,a5c,{guard:GUARD});
 assert.equal(twin.outcome,'confirmed');assert.equal(count(c3.file,'event_record'),1);
 // 5d. delivered row whose Event body differs (conflicting Event of the same id): a conflict, never acknowledged
 const c4=world();const a5d=await admitStop(c4,'r5d');
 await Store.publishEvent(c4.env,{...V.eventInputOf(a5d),details:{stage:'other'}});
 sql(c4.file,"UPDATE prediction_event_outbox SET state='delivered', settled_at='"+STAMP+"' WHERE event_key='stop:r5d'");
 assert.equal(await code(V.publishOutboxRow(c4.env,await c4.auth(),'stop:r5d',{guard:GUARD})),'event_identity_conflict');
 // 6. two concurrent callers of one identity: exactly one Event, one delivered row
 const d=world();const a6=await admitStop(d,'r6');
 const both=await Promise.all([V.publishOutboxRow(d.env,await d.auth(),a6,{guard:GUARD}).catch(e=>({outcome:e.code})),V.publishOutboxRow(d.env,await d.auth(),a6,{guard:GUARD}).catch(e=>({outcome:e.code}))]);
 assert.equal(count(d.file,'event_record'),1);assert.equal(outboxRow(d.file,'stop:r6').state,'delivered');
 assert.ok(both.some(item=>item.outcome==='published'),'one caller published: '+JSON.stringify(both.map(i=>i.outcome)));
 // 7. an existing Event of the same id with another body is a conflict: nothing commits, the row stays pending
 const e=world();const a7=await admitStop(e,'r7');
 await Store.publishEvent(e.env,{...V.eventInputOf(a7),details:{stage:'other'}});
 assert.equal(await code(V.publishOutboxRow(e.env,await e.auth(),a7,{guard:GUARD})),'event_identity_conflict');
 assert.equal(outboxRow(e.file,'stop:r7').state,'pending','a conflicting identity never flips the row');
}

// ---- superseded: terminal and never visible -------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const admitted=await admitStop(w,'r8');
 // the run was recovered by a successor: the PRIMITIVE settles the row superseded itself (no Event, no attempt counted)
 sql(w.file,"INSERT INTO prediction_run (run_id,latest,updated_at,document_json) VALUES ('r8',0,'"+STAMP+"','"+JSON.stringify({recoveredByRunId:'r9'})+"')");
 const out=await V.publishOutboxRow(w.env,await w.auth(),admitted,{guard:GUARD});
 assert.equal(out.outcome,'superseded');assert.equal(count(w.file,'event_record'),0);
 assert.equal(outboxRow(w.file,'stop:r8').state,'superseded');assert.equal(outboxRow(w.file,'stop:r8').attempts,0,'a supersession is not a failure');
 assert.equal((await V.publishOutboxRow(w.env,await w.auth(),admitted,{guard:GUARD})).outcome,'superseded','idempotent');
 // recovery wins the race AFTER our read: the guard aborts the batch, the primitive re-checks and settles superseded
 const r=world();const ar=await admitStop(r,'r8b');const authr=await r.auth();
 r.hooks.beforeBatch=async()=>{sql(r.file,"INSERT INTO prediction_run (run_id,latest,updated_at,document_json) VALUES ('r8b',0,'"+STAMP+"','"+JSON.stringify({recoveredByRunId:'r9'})+"')");};
 const raced=await V.publishOutboxRow(r.env,authr,ar,{guard:GUARD});
 assert.equal(raced.outcome,'superseded');assert.equal(count(r.file,'event_record'),0);assert.equal(outboxRow(r.file,'stop:r8b').state,'superseded');
}

// ---- quarantined: a hold, not visible until an explicit replay ---------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 let row=await admitStop(w,'r10');
 for(let i=0;i<8;i++){row=await Aux.readOutboxRow(w.db,'stop:r10');await Aux.failOutbox(w.db,await w.auth(),row,{guard:GUARD});}
 row=await Aux.readOutboxRow(w.db,'stop:r10');assert.equal(row.state,'quarantined');
 const held=await V.publishOutboxRow(w.env,await w.auth(),row,{guard:GUARD});
 assert.equal(held.outcome,'held');assert.equal(count(w.file,'event_record'),0,'a quarantined row is not visible');
 const swept=await drive(w);
 assert.equal(swept.checked,0,'quarantined rows never take a drain slot');
 const replayed=await V.publishOutboxRow(w.env,await w.auth(),row,{guard:GUARD,replay:true});
 assert.equal(replayed.outcome,'published');assert.equal(outboxRow(w.file,'stop:r10').state,'delivered');assert.equal(count(w.file,'event_record'),1);
}

// ---- admitted skipped (lease-free) and the 256 cap: refusal is a diagnostic, never an Event ------------------------------------------------------------------------------------------------------
{
 const w=world();
 const noLease=sql(w.file,"DELETE FROM prediction_lease WHERE name='runner'");
 const first=await admitSkip(w,'q0');
 assert.equal(first.admitted,true);assert.equal(first.row.runId,null,'no run is attached to a skipped request');
 const out=await V.publishOutboxRow(w.env,await w.auth(),first.row,{fence:'target'});
 assert.equal(out.outcome,'published','a skipped Event is published with no lease');
 assert.equal(count(w.file,'prediction_lease'),0,'and creates no lease');
 assert.equal(count(w.file,'prediction_run'),0,'and no run');
 // fill the cap with pending skipped rows
 for(let i=1;i<=256;i++){const a=await admitSkip(w,'q'+i);assert.equal(a.admitted,true,'row '+i);}
 assert.equal(Number(sql(w.file,"SELECT active_pending AS n FROM prediction_event_outbox_counter WHERE kind='skipped'")[0].n),256);
 const refused=await admitSkip(w,'q-over');
 assert.deepEqual([refused.admitted,refused.refused,refused.row],[false,'cap',null],'refused admission: no row');
 assert.equal(outboxRow(w.file,'skipped:q-over'),undefined);
 assert.equal(Number(sql(w.file,'SELECT cap_refusals AS n FROM prediction_event_outbox_diag WHERE id=1')[0].n),1,'a diagnostic count, never an Event');
 const eventsBefore=count(w.file,'event_record');
 // a replay of an EXISTING identity is a no-op at capacity
 const replay=await admitSkip(w,'q5');
 assert.equal(replay.admitted,false);assert.equal(replay.row.eventKey,'skipped:q5');assert.equal(count(w.file,'event_record'),eventsBefore);
 // delivering one frees one slot and never exceeds the cap
 const pendingRow=await Aux.readOutboxRow(w.db,'skipped:q5');
 assert.equal((await V.publishOutboxRow(w.env,await w.auth(),pendingRow,{fence:'target'})).outcome,'published');
 assert.equal(Number(sql(w.file,"SELECT active_pending AS n FROM prediction_event_outbox_counter WHERE kind='skipped'")[0].n),255);
 assert.equal((await admitSkip(w,'q-after')).admitted,true,'capacity returned by a delivery');
 void noLease;
}

// ---- the drain: bounded, ordered, failure accounting unchanged, compaction after 14 days ---------------------------------------------------------------------------------------------------------
{
 const w=world();
 for(const id of ['a','b','c'])await admitStop(w,'run-'+id);
 const report=await drive(w,{runId:'run-b'});
 assert.deepEqual([report.checked,report.delivered,report.failed],[3,3,0]);
 assert.equal(count(w.file,'event_record'),3);
 // settled for less than 14 days: the payload stays
 assert.equal(count(w.file,'prediction_event_outbox','payload_compacted=0'),3);
 const later=()=>Date.now()+15*86400000; // settled_at is the real delivery clock: a fixed calendar date expired once 14 days passed it
 const swept=await drive(w,{now:later});
 assert.equal(swept.checked,0);
 assert.equal(count(w.file,'prediction_event_outbox','payload_compacted=1 AND event_json IS NULL'),3,'compacted only after 14 days from settled_at');
 const kept=outboxRow(w.file,'stop:run-a');
 assert.ok(kept.payload_digest&&kept.at&&kept.journal_key&&kept.attempts===0&&kept.state==='delivered','identity, original at, journal key, digest, attempts and terminal state stay');
 // a compacted identity replays as a no-op; its Event stays; nothing is rebuilt
 const stored=await Aux.readOutboxRow(w.db,'stop:run-a');
 assert.equal((await V.publishOutboxRow(w.env,await w.auth(),stored,{guard:GUARD})).outcome,'compacted');
 const replayAdmit=await Aux.admitOutbox(w.db,await w.auth(),{kind:'stop',identity:'run-a',event:terminal('run-a'),journalKey:V.journalKeyOf(terminal('run-a')),runId:'run-a',guard:GUARD});
 assert.equal(replayAdmit.row.compacted,true);assert.equal(count(w.file,'event_record'),3);
 // a tampered payload is corruption: never published
 const t=world();const row=await admitStop(t,'tampered');
 sql(t.file,"UPDATE prediction_event_outbox SET event_json=replace(event_json,'Один','Дин') WHERE event_key='stop:tampered'");
 assert.equal(await code(V.publishOutboxRow(t.env,await t.auth(),row,{guard:GUARD})),'prediction_aux_corrupt');
 assert.equal(count(t.file,'event_record'),0);
}

// ---- sizing gate: the column bounds characters, the publisher bounds bytes --------------------------------------------------------------------------------------------------------------------------
// Realistic: the largest supported manifest (100 films), Cyrillic titles of a usual length. Contract bound: the film-row caps of the terminal builder (title 200, three authors of 80), 100 films, in
// Cyrillic and in four-byte characters. The measured fact is `fits`; nothing is assumed from the 65,536-character column CHECK.
{
 const row=(i,title,authors=[])=>({filmId:'film:'+('0'.repeat(10)+i).slice(-10),title,year:1990+(i%30),status:'created',rating:3.5,source:{kinds:['metadata','model_knowledge','web_research'],accesses:['full_text','partial_text','search_snippet'],...(authors.length?{authors}:{})}});
 const build=(titleOf,authorsOf)=>terminal('size',{details:{processed:100,success:Array.from({length:100},(_,i)=>row(i,titleOf(i),authorsOf(i))),failure:[]}});
 const realistic=await V.measureOutboxEvent(build(i=>'Фильм номер '+i+' и его длинное русское название',()=>[]));
 assert.equal(realistic.fits,true,'100 films with realistic Cyrillic titles fit the inline path: '+realistic.detailsBytes+' bytes of '+realistic.inlineBoundBytes);
 // The contract-bound maximum itself (100 films x title 200 x three authors of 80) is over the outbox's admission bounds (65,536 characters, one 100 KB statement): the outbox refuses it before this adapter is ever asked.
 const full=await V.measureOutboxEvent(build(()=>'ж'.repeat(200),()=>['ж'.repeat(80),'ж'.repeat(80),'ж'.repeat(80)]));
 assert.deepEqual([full.admissible,full.fits],[false,false],'the cap maximum is not admissible ('+full.eventChars+' characters, '+full.detailsBytes+' bytes)');
 // The criterion of this adapter is the EXACT fit of the mapped parent statement (SQL text + every bound value) within the documented 100,000-byte D1 statement, not the conservative 90,000-byte inline bound of the
 // shared publisher (AIR-720 P1.4a): payloads the outbox ADMITS under 65,536 characters and one 100 KB statement are mostly above 90,000 bytes of details in Cyrillic or four-byte text, and still fit one statement.
 const cyr=await V.measureOutboxEvent(build(()=>'ж'.repeat(200),()=>['ж'.repeat(50),'ж'.repeat(50),'ж'.repeat(50)]));
 const four=await V.measureOutboxEvent(build(()=>'😀'.repeat(150),()=>['😀'.repeat(10),'😀'.repeat(10),'😀'.repeat(10)]));
 for(const item of [cyr,four]){assert.equal(item.admissible,true,'admissible: '+item.eventChars+' characters');assert.ok(item.detailsBytes>item.inlineBoundBytes,'above the global inline bound ('+item.detailsBytes+')');assert.equal(item.fits,true,'and within the exact parent statement fit: '+item.parentStatementBytes+' of '+item.statementLimitBytes);}
 // Both admitted oversize fixtures are PUBLISHED atomically, read back with their digest, and the Event equals the legacy shape (reader parity).
 for(const [name,shape] of [['cyr',build(()=>'ж'.repeat(200),()=>['ж'.repeat(50),'ж'.repeat(50),'ж'.repeat(50)])],['four',build(()=>'😀'.repeat(150),()=>['😀'.repeat(10),'😀'.repeat(10),'😀'.repeat(10)])]]){
  const w=world();
  const admitted=await admitStop(w,'wide-'+name,shape);
  assert.ok(admitted,name+': admitted');
  const out=await V.publishOutboxRow(w.env,await w.auth(),admitted,{guard:GUARD});
  assert.equal(out.outcome,'published',name);
  assert.equal(count(w.file,'event_record'),1);assert.equal(outboxRow(w.file,'stop:wide-'+name).state,'delivered');
  const read=await Store.readEvent(w.env,shape.id);
  assert.equal(read.row.gen,out.gen,'the stored details reproduce the admission digest');
  const stored=JSON.parse(read.row.details);
  const expected={};for(const key of Object.keys(shape))if(!V.TRANSPORT_FIELDS.includes(key))expected[key]=shape[key];
  assert.deepEqual(stored,expected,'semantic equality with the admitted payload (no truncation, no lossy conversion)');
  assert.ok(Buffer.byteLength(read.row.details)>Store.INLINE_MAX_DETAILS_BYTES);
  // the replay of the delivered row is a no-op
  const again=await V.publishOutboxRow(w.env,await w.auth(),await Aux.readOutboxRow(w.db,'stop:wide-'+name),{guard:GUARD});
  assert.equal(again.outcome,'already_delivered');assert.equal(count(w.file,'event_record'),1);
 }
 // REAL producer-shaped residual shapes, WITHIN the actual caps (title 200 characters, three authors of at most 80, 100 films; `eventFilmIdentity`/`compactEventSource`): admitted by the outbox (65,536 characters and its
 // statement budget) yet above the exact parent-statement fit. Found by scanning the author length, never by padding beyond a cap. Cyrillic and apostrophe-heavy text (an apostrophe is doubled in the rendered statement).
 const residual=async(unit,authorUnit=unit)=>{
  for(let k=0;k<=80;k++){
   const event=build(()=>unit.repeat(200),()=>[authorUnit.repeat(k),authorUnit.repeat(k),authorUnit.repeat(k)]);
   const m=await V.measureOutboxEvent(event);
   if(m.admissible&&!m.fits)return {event,k,m};
  }
  return null;
 };
 const found={cyr:await residual('ж'),apostrophe:await residual("'"),mixed:await residual('é')};
 assert.ok(found.cyr,'a real Cyrillic shape within the caps is admitted but above the exact parent fit');
 for(const [name,hit] of Object.entries(found)){
  if(!hit)continue;
  const w=world();
  const admitted=await admitStop(w,'frozen-'+name,hit.event);
  assert.ok(admitted,name+': admitted');
  const out=await V.publishOutboxRow(w.env,await w.auth(),admitted,{guard:GUARD});
  assert.equal(out.outcome,'published',name+': delivered from the frozen row ('+hit.m.parentStatementBytes+' parent bytes)');
  assert.equal(count(w.file,'event_record'),1);assert.equal(outboxRow(w.file,'stop:frozen-'+name).state,'delivered');
  const read=await Store.readEvent(w.env,hit.event.id);
  assert.equal(read.row.gen,out.gen,name+': the stored details reproduce the admission digest');
  const expected={};for(const key of Object.keys(hit.event))if(!V.TRANSPORT_FIELDS.includes(key))expected[key]=hit.event[key];
  assert.equal(read.row.details,JSON.stringify(expected),name+': byte-identical details text (semantic and digest equality)');
  assert.equal((await V.publishOutboxRow(w.env,await w.auth(),await Aux.readOutboxRow(w.db,'stop:frozen-'+name),{guard:GUARD})).outcome,'already_delivered');
 }
 {
  const hit=found.cyr;
  // a body that changes between the JS check and the commit (SAME digest column, SAME length) aborts the whole batch: nothing visible, the row stays pending
  const t=world();
  const admitted=await admitStop(t,'tamper',hit.event);
  t.hooks.beforeBatch=async()=>{sql(t.file,"UPDATE prediction_event_outbox SET event_json=replace(event_json,'film:0000000001','film:0000000002') WHERE event_key='stop:tamper'");};
  const tauth=await t.auth();
  const refusal=await code(V.publishOutboxRow(t.env,tauth,admitted,{guard:GUARD}));
  assert.ok(refusal,'a same-digest changed body is refused: '+refusal);
  assert.equal(count(t.file,'event_record'),0);assert.equal(outboxRow(t.file,'stop:tamper').state,'pending');
  // a lost reply after the commit: the row is delivered and the Event proven visible; a rollback (before the batch) leaves nothing
  const l=world();
  const row=await admitStop(l,'lost',hit.event);
  const lauth=await l.auth();// the authority read is itself a batch: read it before arming a hook
  l.hooks.afterBatch=async()=>{throw new Error('D1_ERROR: network connection lost');};
  const confirmed=await V.publishOutboxRow(l.env,lauth,row,{guard:GUARD});
  assert.equal(confirmed.outcome,'confirmed');assert.equal(count(l.file,'event_record'),1);assert.equal(outboxRow(l.file,'stop:lost').state,'delivered');
  const r=world();
  const rrow=await admitStop(r,'rolled',hit.event);
  const rauth=await r.auth();
  r.hooks.beforeBatch=async()=>{throw new Error('D1_ERROR: network connection lost');};
  assert.ok(await code(V.publishOutboxRow(r.env,rauth,rrow,{guard:GUARD})));
  assert.equal(count(r.file,'event_record'),0);assert.equal(outboxRow(r.file,'stop:rolled').state,'pending');
 }
 // The ONLY refusal left is an event above the 2,000,000-byte column, which the outbox's own admission can never produce.
 console.log('prediction details: frozen-row delivery covers shapes up to the outbox admission bound; residual shapes found:',Object.entries(found).filter(([,h])=>h).map(([n,h])=>n+'@k='+h.k).join(', '));
}

// ---- P18 journal: active journaling composes with the visibility batch -----------------------------------------------------------------------------------------------------------------------------
{
 const w=world({journal:true});
 const admitted=await admitStop(w,'j1');
 const before=count(w.file,'prediction_change_journal');
 const out=await V.publishOutboxRow(w.env,await w.auth(),admitted,{guard:GUARD});
 assert.equal(out.outcome,'published');
 const added=sql(w.file,"SELECT evidence_json FROM prediction_change_journal WHERE family='outbox_event' AND kind='changed'");
 assert.equal(added.length,1,'the settle is journaled once, with its row');
 assert.equal(JSON.parse(added[0].evidence_json).state,'delivered');
 assert.ok(count(w.file,'prediction_change_journal')>before);
 assert.equal(count(w.file,'event_record'),1);
 // a stale journal observation fails the WHOLE batch: no Event, row still pending
 const w2=world({journal:true});const a2=await admitStop(w2,'j2');
 const stale=await w2.auth();
 sql(w2.file,"UPDATE prediction_aux_authority SET generation=generation+1 WHERE id=1");
 assert.equal(await code(V.publishOutboxRow(w2.env,stale,a2,{guard:GUARD})),'prediction_aux_cas');
 assert.equal(count(w2.file,'event_record'),0);assert.equal(outboxRow(w2.file,'stop:j2').state,'pending');
}

// ---- identity: the stored journal key and the original `at` must name the event ------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const good=terminal('idk');
 const row=await admitStop(w,'idk',good);
 assert.equal(V.journalKeyOf(good),'events/items/'+String(9999999999999-Date.parse(good.at)).padStart(13,'0')+'-'+good.id+'.json');
 assert.throws(()=>V.eventInputOf({...row,journalKey:'events/items/0000000000000-other.json'}),{code:'event_publication_identity'},'a journal key that does not name the event is refused');
 assert.throws(()=>V.eventInputOf({...row,at:'2026-12-09T09:59:59.000Z'}),{code:'event_publication_identity'},'the original at is the event at');
 const pub2={...terminal('idp'),pub:2};
 assert.equal(V.journalKeyOf(pub2),'events/pub/enrichment-idp.json');
}

// ---- equivalence with the history import: the same payload maps to the same Event body --------------------------------------------------------------------------------------------------------------
{
 const {mapLegacyObject}=await import('../src/event-history-import.js');
 const event=terminal('eq');
 const key=V.journalKeyOf(event);
 const imported=mapLegacyObject(key,new TextEncoder().encode(JSON.stringify(event)));
 assert.equal(imported.ok,true,JSON.stringify(imported));
 const mine=V.eventInputOf({eventId:event.id,at:event.at,event,compacted:false});
 const theirs=imported.input||imported.event||imported.mapped;
 assert.ok(theirs,'the import returns its mapped input: '+Object.keys(imported));
 assert.equal(await Store.admissionDigest(mine),await Store.admissionDigest(theirs),'the live adapter and the history import agree on the Event body');
}

// ---- P18 journal with several rows: a fresh authority per row ------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world({journal:true});
 await admitStop(w,'m1');await admitStop(w,'m2');await admitStop(w,'m3');
 const first=await w.auth();
 const r1=await V.publishOutboxRow(w.env,first,'stop:m1',{guard:GUARD});assert.equal(r1.outcome,'published');
 // the aux generation moved with the journaled settle: the SAME authority is now stale for the next row
 assert.equal(await code(V.publishOutboxRow(w.env,first,'stop:m2',{guard:GUARD})),'prediction_aux_cas');
 assert.equal(count(w.file,'event_record'),1);
 for(const key of ['stop:m2','stop:m3'])assert.equal((await V.publishOutboxRow(w.env,await w.auth(),key,{guard:GUARD})).outcome,'published');
 assert.equal(count(w.file,'event_record'),3);
 const rep=await drive(w);assert.equal(rep.checked,0);
}

// ---- re-review P1.2: a recovered run is superseded whatever its payload (no Event plan, no inline bound, zero attempts) --------------------------------------------------------------------------------
{
 const w=world();
 let huge=null;
 for(let k=0;k<=80&&!huge;k++){
  const candidate=terminal('rbig',{details:{processed:100,success:Array.from({length:100},(_,i)=>({filmId:'film:'+i,title:'ж'.repeat(200),year:2000,status:'created',rating:3.5,source:{kinds:['metadata','model_knowledge','web_research'],accesses:['full_text','partial_text','search_snippet'],authors:['ж'.repeat(k),'ж'.repeat(k),'ж'.repeat(k)]}})),failure:[]}});
  const m=await V.measureOutboxEvent(candidate);if(m.admissible&&!m.fits)huge=candidate;
 }
 assert.ok(huge,'a within-cap admitted payload above the exact parent fit');
 const row=await admitStop(w,'rbig',huge);
 assert.equal((await V.measureOutboxEvent(row.event)).fits,false,'the fixture is an admitted, uninlinable payload');
 sql(w.file,"INSERT INTO prediction_run (run_id,latest,updated_at,document_json) VALUES ('rbig',0,'"+STAMP+"','"+JSON.stringify({recoveredByRunId:'r9'})+"')");
 const out=await V.publishOutboxRow(w.env,await w.auth(),row,{guard:GUARD});
 assert.equal(out.outcome,'superseded');assert.equal(count(w.file,'event_record'),0);
 assert.equal(outboxRow(w.file,'stop:rbig').state,'superseded');assert.equal(outboxRow(w.file,'stop:rbig').attempts,0);
 // a second already-recovered oversized stop (the recovery row exists before the call; this is NOT a race at the refused-plan boundary, that coverage stays with the AIR-720 wiring gate)
 const r=world();const rr=await admitStop(r,'rbig2',{...huge,id:'enrichment-rbig2',runId:'rbig2'});const authr=await r.auth();
 const real=Store.planEventInsert;
 sql(r.file,"INSERT INTO prediction_run (run_id,latest,updated_at,document_json) VALUES ('rbig2',0,'"+STAMP+"','"+JSON.stringify({recoveredByRunId:'r9'})+"')");
 assert.equal((await V.publishOutboxRow(r.env,authr,rr,{guard:GUARD})).outcome,'superseded');
 void real;
}

// ---- re-review P1.3: the existing aux statement budget applies to the composed batch, before dispatch ------------------------------------------------------------------------------------------------
{
 // apostrophes count twice in an SQL literal: ~50.7k of them still fit the 102,400-byte admission statement (2n+667); with the P18 journal ACTIVE the settle tail embeds the full row again (plus its own fields) and does not.
 const big=n=>terminal('bud',{details:{processed:1,success:[{filmId:'film:1',title:"'".repeat(n),status:'created'}],failure:[]}});
 const results={};
 for(const n of [30000,50700]){
  const w=world();                             // journal inactive at admission
  const row=await admitStop(w,'bud',big(n));
  const c={main:Number(sql(w.file,'SELECT generation AS g FROM prediction_domain_authority WHERE id=1')[0].g),aux:Number(sql(w.file,'SELECT generation AS g FROM prediction_aux_authority WHERE id=1')[0].g),rec:Number(sql(w.file,'SELECT revision AS g FROM prediction_recovery_revision WHERE id=1')[0].g)};
  sql(w.file,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=${c.main},aux_gen0=${c.aux},recovery_rev0=${c.rec} WHERE id=1`);
  const auth=await w.auth();
  results[n]=await code(V.publishOutboxRow(w.env,auth,row,{guard:GUARD}));
  results[n+'_state']=[count(w.file,'event_record'),outboxRow(w.file,'stop:bud').state,outboxRow(w.file,'stop:bud').attempts];
 }
 assert.equal(results[30000],null,'a payload well inside the budget publishes with the journal active');
 assert.equal(results[50700],'prediction_aux_budget','near the boundary the composed aux part is refused by the existing validator');
 assert.deepEqual(results['50700_state'],[0,'pending',0],'refused before dispatch: no Event, row still pending, no half-commit');
}

// ---- re-review P1.1: the pending witness of an event that already exists as an ARCHIVE row (frozen payload imported at r2, marker flipped, then delivered at d1) --------------------------------------
{
 const iw=importWorld({source:memorySource({pageSize:5})});
 const event=terminal('arch');
 putLegacy(iw.source,event);
 const pass=await Import.listingPass(iw.env,iw.source);assert.equal(pass.state,'complete');
 await Import.readPass(iw.env,iw.source);
 const applied=await Import.applyPass(iw.env,iw.source);assert.equal(applied.imported,1);
 const before=sql(iw.file,"SELECT seq,id,origin,sort_key,gen,rev,rev_digest,published_at FROM event_record WHERE id='enrichment-arch'")[0];
 assert.equal(before.origin,'archive');
 // the SAME frozen payload is the pending witness of the prediction outbox (aux d1, lease held), still pending
 sql(iw.file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 sql(iw.file,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
 sql(iw.file,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='"+STAMP+"' WHERE id=1");
 sql(iw.file,"INSERT OR REPLACE INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','tk0',"+(Date.now()+3600000)+",'"+JSON.stringify({runId:'r1',epoch:1})+"')");
 const env={DB:iw.env.DB,PREDICTION_DB_REQUIRED:'on'};
 const auth=()=>Aux.readAuxAuthority(env.DB,env);
 const admitted=(await Aux.admitOutbox(env.DB,await auth(),{kind:'stop',identity:'arch',event,journalKey:V.journalKeyOf(event),runId:'arch',guard:{runId:'r1',epoch:1,token:null}})).row;
 assert.equal(admitted.state,'pending');
 switchEventsToD1(iw.file);                      // only the scratch marker flips
 const out=await V.publishOutboxRow(env,await auth(),admitted,{guard:{runId:'r1',epoch:1,token:null}});
 assert.ok(['published','confirmed'].includes(out.outcome),out.outcome);
 const after=sql(iw.file,"SELECT seq,id,origin,sort_key,gen,rev,rev_digest,published_at FROM event_record WHERE id='enrichment-arch'");
 assert.equal(after.length,1,'no new Event');assert.deepEqual(after[0],before,'archive origin, original sort key, gen and seq are untouched');
 assert.equal(sql(iw.file,"SELECT state FROM prediction_event_outbox WHERE event_key='stop:arch'")[0].state,'delivered','exactly one settlement');
 assert.equal(Number(sql(iw.file,"SELECT count(*) AS n FROM event_record")[0].n),1);
 // a second delivery is a proven no-op
 assert.equal((await V.publishOutboxRow(env,await auth(),admitted,{guard:{runId:'r1',epoch:1,token:null}})).outcome,'already_delivered');
}

// ---- AIR-720 P1.4a: the SAME legal historical wide shape through the ARCHIVE import (the real import statement envelope: archive insert, sort key, legacy key) -------------------------------------------------
{
 const wide=terminal('archwide',{details:{processed:100,success:Array.from({length:100},(_,i)=>({filmId:'film:'+i,title:'ж'.repeat(200),year:2000,status:'created',rating:3.5,source:{kinds:['metadata','model_knowledge','web_research'],accesses:['full_text','partial_text','search_snippet'],authors:['ж'.repeat(50),'ж'.repeat(50),'ж'.repeat(50)]}})),failure:[]}});
 const iw=importWorld({source:memorySource({pageSize:5})});
 putLegacy(iw.source,wide);
 assert.equal((await Import.listingPass(iw.env,iw.source)).state,'complete');
 await Import.readPass(iw.env,iw.source);
 const applied=await Import.applyPass(iw.env,iw.source);
 assert.equal(applied.imported,1,'the admitted oversize historical shape imports whole: '+JSON.stringify(applied));
 const row=sql(iw.file,"SELECT origin,length(CAST(details AS BLOB)) AS bytes,gen,rev_digest FROM event_record WHERE id='"+wide.id+"'")[0];
 assert.equal(row.origin,'archive');assert.ok(Number(row.bytes)>Store.INLINE_MAX_DETAILS_BYTES,'above the global inline bound, stored whole: '+row.bytes);
 const read=await Store.readEvent(iw.env,wide.id);
 assert.equal(read.row.gen,row.gen);
 const expected={};for(const key of Object.keys(wide))if(!V.TRANSPORT_FIELDS.includes(key))expected[key]=wide[key];
 assert.deepEqual(JSON.parse(read.row.details),expected,'semantic equality with the frozen legacy payload');
 // The former ARCHIVE residual: a legal historical shape whose rendered ARCHIVE statement does not fit one operator literal statement (100,000 bytes) is NOT an exception any more: the archive bound is the
 // 2,000,000-byte column and the operator transports the oversized parent INSERT with bound parameters inside the same atomic batch (tests/events-history-import-bound-transport.mjs proves that transport).
 {
  const mk=k=>terminal('archres',{details:{processed:100,success:Array.from({length:100},(_,i)=>({filmId:'film:'+('0'.repeat(10)+i).slice(-10),title:'ж'.repeat(200),year:2000,status:'created',rating:3.5,source:{kinds:['metadata','model_knowledge','web_research'],accesses:['full_text','partial_text','search_snippet'],authors:['ж'.repeat(k),'ж'.repeat(k),'ж'.repeat(k)]}})),failure:[]}});
  const ev=mk(61);
  const probe=await V.measureOutboxEvent(ev);assert.equal(probe.admissible,true);assert.equal(probe.fits,false,'a live-admitted residual shape');
  const rw=importWorld({source:memorySource({pageSize:5})});
  putLegacy(rw.source,ev);
  await Import.listingPass(rw.env,rw.source);
  await Import.readPass(rw.env,rw.source);
  const done=await Import.applyPass(rw.env,rw.source);
  assert.equal(done.imported,1,JSON.stringify(done));
  assert.equal(count(rw.file,'event_import_exception'),0,'no exception: nothing is parked');
  assert.equal(Number(sql(rw.file,"SELECT length(CAST(details AS BLOB)) AS b FROM event_record WHERE id='"+ev.id+"'")[0].b),probe.detailsBytes,'stored whole, byte for byte');
 }
}

// ---- re-review P1.1: an incomplete stored generation is never acknowledged (the real schema intact) -------------------------------------------------------------------------------------------------
{
 const w=world();
 const row=await admitStop(w,'torn');
 const input=V.eventInputOf(row);
 const gen=await Store.admissionDigest(input);
 const at=input.occurredAt,key=String(9999999999999-Date.parse(at)).padStart(13,'0')+'1'+input.id;
 const exec=text=>{const r=sqliteSync(['-bail',w.file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
 exec(`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count) VALUES (50,'${input.id}','enrichment','archive',0,'${at}','${at}','${key}','${gen}',0,'${gen}','{}',3)`);
 const code1=await code(V.publishOutboxRow(w.env,await w.auth(),row,{guard:GUARD}));
 assert.ok(['event_record_incomplete','event_record_inconsistent'].includes(code1),'refused: '+code1);
 assert.equal(outboxRow(w.file,'stop:torn').state,'pending','the row is not flipped');
 // and a row ALREADY delivered next to the same torn parent is not acknowledged either
 sql(w.file,"UPDATE prediction_event_outbox SET state='delivered', settled_at='"+STAMP+"' WHERE event_key='stop:torn'");
 const code2=await code(V.publishOutboxRow(w.env,await w.auth(),'stop:torn',{guard:GUARD}));
 assert.ok(['event_record_incomplete','event_record_inconsistent'].includes(code2),'refused: '+code2);
}

// ---- re-review P1.1: a count-complete parent whose stored body does not reproduce its digest is refused BEFORE the settlement batch -------------------------------------------------------------------------------
{
 const w=world({journal:true});
 const row=await admitStop(w,'badbody');
 const input=V.eventInputOf(row);
 const gen=await Store.admissionDigest(input);
 const at=input.occurredAt,key=String(9999999999999-Date.parse(at)).padStart(13,'0')+'1'+input.id;
 const exec=text=>{const r=sqliteSync(['-bail',w.file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
 // the intended gen and rev_digest, child_count=source_count=0 (no refs, no sources, as for enrichment) and a DIFFERENT stored details
 exec(`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count,source_count) VALUES (60,'${input.id}','enrichment','archive',0,'${at}','${at}','${key}','${gen}',0,'${gen}','{"stage":"other"}',0,0)`);
 const journalBefore=count(w.file,'prediction_change_journal');
 const failure=await code(V.publishOutboxRow(w.env,await w.auth(),row,{guard:GUARD}));
 assert.equal(failure,'event_record_inconsistent','refused on the unverifiable existing parent');
 assert.equal(outboxRow(w.file,'stop:badbody').state,'pending','the witness is NOT settled');
 assert.equal(count(w.file,'prediction_change_journal'),journalBefore,'no delivered transition is journaled');
 assert.equal(count(w.file,'event_record'),1,'the parent is neither rewritten nor duplicated');
 // the genuine twin and the actual archive replay (above) still pass
}

// ---- AIR-803 keep: owed work is the outbox pending marker, not absence of event_record (ADR 0240 decision 2) ----------------------
{
 const fs=await import('node:fs');
 const aux=fs.readFileSync('src/prediction-aux-d1.js','utf8');
 const drain=aux.split('export async function drainSnapshot')[1].split('export async function outboxStatus')[0];
 const pending=aux.split('export async function pendingOutbox')[1].split('export async function drainSnapshot')[0];
 const fail=aux.split('export async function failOutbox')[1].split('export async function pendingOutbox')[0];
 const compact=aux.split('export async function compactSettled')[1];
 const status=aux.split('export async function outboxStatus')[1].split('export async function compactSettled')[0];
 for(const [name,src] of [['drainSnapshot',drain],['pendingOutbox',pending],['failOutbox',fail],['compactSettled',compact],['outboxStatus',status]]){
  assert.ok(!/FROM\s+event_record/i.test(src),name+' never anti-joins event_record');
 }
 assert.ok(drain.includes("WHERE state='pending'"),'drainSnapshot reads the pending index');
 assert.ok(pending.includes("WHERE state='pending'"),'pendingOutbox reads the pending index');
 assert.ok(fail.includes('SET attempts=?, state=?, last_attempt_at=?'),'a failed row still backs off on attempts and last_attempt_at');
 assert.ok(fail.includes("AND attempts=?"),'failOutbox is a compare-and-swap on the attempts read');
 assert.ok(compact.includes('settled_at')&&compact.includes('payload_compacted'),'compactSettled clocks off settled_at');
 assert.ok(status.includes("WHERE state='pending'"),'outboxStatus oldest-pending is the pending marker, not a missing Event');
}
{
 const w=world();
 await admitStop(w,'keep-delivered');
 sql(w.file,"UPDATE prediction_event_outbox SET state='delivered', settled_at='"+STAMP+"' WHERE event_key='stop:keep-delivered'");
 await admitStop(w,'keep-superseded');
 sql(w.file,"UPDATE prediction_event_outbox SET state='superseded', settled_at='"+STAMP+"' WHERE event_key='stop:keep-superseded'");
 let quarantined=await admitStop(w,'keep-quarantined');
 for(let i=0;i<8;i++){quarantined=await Aux.readOutboxRow(w.db,'stop:keep-quarantined');await Aux.failOutbox(w.db,await w.auth(),quarantined,{guard:GUARD});}
 await admitStop(w,'keep-pending');
 assert.equal(count(w.file,'event_record'),0,'none of the four rows has an Event');
 assert.deepEqual(['stop:keep-delivered','stop:keep-superseded','stop:keep-quarantined','stop:keep-pending'].map(key=>outboxRow(w.file,key).state),['delivered','superseded','quarantined','pending']);
 const snapshot=await Aux.drainSnapshot(w.db,{now:()=>Date.parse(STAMP)});
 assert.deepEqual(snapshot.pending.map(row=>row.eventKey),['stop:keep-pending'],'only the pending marker is owed; delivered, superseded and quarantined without an Event are not');
 assert.equal(snapshot.compactable.length,0,'settled rows younger than 14 days are not compactable');
 const status=await Aux.outboxStatus(w.db);
 assert.equal(status.oldestPendingSince,outboxRow(w.file,'stop:keep-pending').since);
 assert.equal(status.states.pending,1);
 assert.equal(status.states.delivered,1);
 assert.equal(status.states.superseded,1);
 assert.equal(status.states.quarantined,1);
 const report=await drive(w);
 assert.equal(report.checked,1,'drive spends a slot only on the pending row');
}

// ---- AIR-720: the Worker reaches the adapter only through the bundle scope and only on the d1 route of the marker ---------------------------------------------------------------------------------
{
 const fs=await import('node:fs');
 const enrichment=fs.readFileSync('src/enrichment.js','utf8');
 assert.equal(/from\s+'[^']*prediction-event-visibility-d1/.test(enrichment),false,'no ES import: the bundle scopes it');
 const at=enrichment.indexOf('PredictionEventVisibilityD1.publishOutboxRow');
 assert.ok(at>0&&enrichment.lastIndexOf("route==='d1'",at)>enrichment.lastIndexOf('async function auxFlushRow',at),'auxFlushRow uses it only on the d1 route');
 assert.ok(fs.readFileSync('build.mjs','utf8').includes('src/prediction-event-visibility-d1.js'));
}
console.log('prediction event visibility d1: one-batch visibility and delivered, lost reply, fences, concurrent replay, superseded, quarantine, skipped cap, compaction, sizing gate, journal, AIR-803 keep');
