import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 (review P1.4, ADR 0240 decision 7): the exceptional sealed-generation staging of an Event above the inline bound, over the REAL migrations plus the staged
// migration 0074_event_generation_staging.sql (prepared, not applied), applied here on top of the chain through 0073, offline scratch sqlite. Normal Events keep the inline path (no stage row is ever written).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migratedD1,switchEventsToD1} from './event-authority-lib.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';
import * as Reader from '../src/event-record-reader.js';

const CARRIER=fs.readFileSync(new URL('../migrations/0074_event_generation_staging.sql',import.meta.url),'utf8');
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});return r.status===0?null:r.stderr.trim().split('\n').pop();};
const world=({staging=true}={})=>{const file=migratedD1(73);if(staging)assert.equal(exec(file,CARRIER),null);switchEventsToD1(file);return {file,env:{DB:d1Standin(file)}};};
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const AT='2026-12-05T10:00:00.000Z';
const refs=(n,tag='a')=>Array.from({length:n},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:`${tag}-${i}`,title:`Фильм ${i}`,year:2000+(i%25),tmdb:String(100000+i)}));
const big=(n,{id='slot-2026-12-05T1800-watchlist',tag='a'}={})=>({id,type:'watchlist',occurredAt:AT,details:{outcome:'ok',added:n,removed:0},refs:refs(n,tag),sources:[]});
const G=c=>c.repeat(64);
// Test-only: backdating `touched_at` is not a legal transition (the update guard refuses it), so the fixture drops and restores the guard around the raw UPDATE.
const GUARD=CARRIER.match(/CREATE TRIGGER event_stage_update_guard[\s\S]*?\nEND;/)[0];
const backdate=(file,where,at)=>exec(file,`DROP TRIGGER event_stage_update_guard; UPDATE event_stage SET touched_at='${at}' WHERE ${where}; ${GUARD}`);
const TOKEN='0123456789abcdef0123456789abcdef';

// ---- 1. the staging schema is probed; without it an oversize Event is refused whole and nothing is written -----------------------------------------------------
{
 const w=world({staging:false});
 assert.equal(await Store.stagingSchemaInstalled(w.env),false);
 assert.equal(await code(Store.publishEvent(w.env,big(1001))),'event_inline_bound_exceeded');
 assert.equal(count(w.file,'event_record'),0);assert.equal(count(w.file,'event_ref'),0);
}
{
 const w=world();
 assert.equal(await Store.stagingSchemaInstalled(w.env),true);
 // ---- 2. a normal Event keeps the inline path: no stage row, same behaviour as before ---------------------------------------------------------------------------
 const small=await Store.publishEvent(w.env,big(3,{id:'slot-small'}));
 assert.equal(small.outcome,'published');assert.equal(count(w.file,'event_stage'),0);
 // ---- 3. above the inline bound: staged, sealed, read back COMPLETE, nothing truncated -------------------------------------------------------------------------
 const N=2500;
 const first=await Store.publishEvent(w.env,big(N));
 assert.equal(first.outcome,'published');
 assert.equal(count(w.file,'event_ref',"event_id='slot-2026-12-05T1800-watchlist'"),N);
 assert.equal(Number(sql(w.file,"SELECT child_count AS n FROM event_record WHERE id='slot-2026-12-05T1800-watchlist'")[0].n),N);
 assert.deepEqual(sql(w.file,"SELECT state,refs_appended,expected_refs FROM event_stage").map(r=>[r.state,Number(r.refs_appended),Number(r.expected_refs)]),[['sealed',N,N]]);
 const read=await Store.readEvent(w.env,'slot-2026-12-05T1800-watchlist');
 assert.equal(read.refs.length,N);assert.equal(read.refs[N-1].source_ref,`a-${N-1}`);
 // the D1 reader serves it complete through its continuation (CHILD_PAGE is a transport bound, not a cap)
 const feed=await Reader.readEventFeed(w.env,{});
 const served=feed.events.find(e=>e.id==='slot-2026-12-05T1800-watchlist');
 let all=served.refs,more=served.refsMore;
 while(more){const next=await Reader.readEventRefs(w.env,{id:served.id,role:more.role,ord:more.ord,expectRev:served.rev});all=all.concat(next.refs);more=next.more;}
 assert.equal(all.length,N,'the reader serves every staged reference');
 // the revision-fenced continuation refuses a revision other than the page's (never mixes two revisions)
 assert.equal(await code(Reader.readEventRefs(w.env,{id:served.id,expectRev:served.rev+1})),'event_record_moved');
 // ---- 4. replay after sealing is read-only: no new seq, no new row ---------------------------------------------------------------------------------------
 const seqBefore=sql(w.file,"SELECT seq FROM event_record WHERE id='slot-2026-12-05T1800-watchlist'")[0].seq;
 const again=await Store.publishEvent(w.env,big(N));
 assert.equal(again.outcome,'replayed');assert.equal(again.seq,first.seq);
 assert.equal(count(w.file,'event_ref'),N+3);assert.equal(count(w.file,'event_stage'),1);
 // ---- 5. a different body under the same id is a conflict and stages nothing ------------------------------------------------------------------------------------
 assert.equal(await code(Store.publishEvent(w.env,big(N,{tag:'b'}))),'event_identity_conflict');
 assert.equal(count(w.file,'event_stage'),1);assert.equal(count(w.file,'event_ref'),N+3);
}

// ---- 6. SQL-level negative fixtures of decision 7 (the probe's list) ------------------------------------------------------------------------------------------------
{
 const w=world();const f=w.file;
 const ref=(id,gen,ord,src='x')=>`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) VALUES ('${id}','${gen}','added',${ord},'letterboxd','${src}');`;
 const open=(id,gen,n)=>`INSERT INTO event_stage (event_id,gen,expected_refs,expected_sources,attempt) VALUES ('${id}','${gen}',${n},0,'${TOKEN}');`;
 // a chunk on a MISSING set is refused (orphan)
 assert.match(exec(f,ref('e1',G('a'),0)),/event_ref_orphan/);
 // two same-count different-body attempts are two different sets that never merge
 assert.equal(exec(f,open('e1',G('a'),2)+open('e1',G('b'),2)),null);
 assert.equal(exec(f,ref('e1',G('a'),0,'x')+ref('e1',G('b'),0,'y')),null);
 assert.equal(count(f,'event_ref',"event_id='e1'"),2);
 // a conflicting child row under the same key aborts the chunk
 assert.match(exec(f,ref('e1',G('a'),0,'DIFFERENT')),/event_ref_conflict/);
 // an exact replay is read-only (the counter does not move)
 assert.equal(exec(f,ref('e1',G('a'),0,'x')),null);
 assert.equal(Number(sql(f,`SELECT refs_appended AS n FROM event_stage WHERE event_id='e1' AND gen='${G('a')}'`)[0].n),1);
 // a failure on a LATER row of a chunk rolls the whole statement back (an extra ordinal beyond expected)
 assert.match(exec(f,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) VALUES ('e1','${G('a')}','added',1,'letterboxd','y1'),('e1','${G('a')}','added',2,'letterboxd','y2'),('e1','${G('a')}','added',3,'letterboxd','y3');`),/event_ref_sealed/);
 assert.equal(Number(sql(f,`SELECT refs_appended AS n FROM event_stage WHERE event_id='e1' AND gen='${G('a')}'`)[0].n),1,'the failed chunk left nothing behind');
 // an incomplete set cannot be finalized: the parent insert is refused
 // the publisher's own parent statement, with literals (its sort_key CHECK admits no hand-written row)
 const lit=v=>v===null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
 const parent=(id,gen,n)=>{const vals=[id,'watchlist',AT,gen,gen,null,'{}',n,0];let i=0;return Store.RECORD_INSERT.replace(/\?/g,()=>lit(vals[i++]))+';';};
 assert.match(exec(f,parent('e1',G('a'),2)),/event_stage_incomplete/);
 // a parent with counts other than the set's expectations is refused too
 assert.equal(exec(f,ref('e1',G('a'),1,'y1')),null);
 assert.match(exec(f,parent('e1',G('a'),5)),/event_stage_incomplete/);
 // the complete set finalizes: the parent's insertion seals the set in the same statement, and a new ordinal after sealing is refused
 assert.equal(exec(f,parent('e1',G('a'),2)),null);
 assert.equal(sql(f,`SELECT state FROM event_stage WHERE event_id='e1' AND gen='${G('a')}'`)[0].state,'sealed');
 assert.match(exec(f,ref('e1',G('a'),2,'late')),/event_ref_sealed/);
 // an exact replay after sealing is read-only
 assert.equal(exec(f,ref('e1',G('a'),1,'y1')),null);
 // the other (never finalized) set of the same id is now superseded dead data that no writer can progress: it goes stale and the reaper claims it
 assert.match(exec(f,`UPDATE event_stage SET state='sealed' WHERE event_id='e1' AND gen='${G('b')}'`),/event_stage_counter/);
 const superseded=await Store.reapAbandonedStage(w.env,{olderThan:'2999-01-01T00:00:00.000Z'});
 assert.equal(superseded.claimed,1);
 let k=0,st=superseded;while(!st.done&&k++<5)st=await Store.reapAbandonedStage(w.env,{});
 assert.equal(st.done,true);assert.equal(count(f,'event_stage'),1,'only the sealed, published set remains');
 // a published child is never deleted
 assert.match(exec(f,`DELETE FROM event_ref WHERE event_id='e1' AND gen='${G('a')}'`),/event_ref_no_delete/);
}
// the sort_key CHECK of event_record needs the publisher's own statement: sealing, late chunks and the reaper are driven through it below
{
 const w=world();const f=w.file;
 // an abandoned set: opened and partially appended, never finalized
 const gen=G('c');
 assert.equal(exec(f,`INSERT INTO event_stage (event_id,gen,expected_refs,expected_sources,attempt,created_at,touched_at) VALUES ('ab','${gen}',450,0,'${TOKEN}','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z');`),null);
 const rows=Array.from({length:450},(_,i)=>`('ab','${gen}','added',${i},'letterboxd','s${i}')`);
 assert.equal(exec(f,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) VALUES ${rows.slice(0,449).join(',')};`),null);
 // a LIVE slow attempt (recent progress) is not abandoned even when it was opened long ago
 assert.deepEqual(await Store.reapAbandonedStage(w.env,{olderThan:'2021-01-01T00:00:00.000Z'}),{claimed:0,deleted:0,done:true});
 assert.equal(backdate(f,"event_id='ab'",'2020-01-01T00:00:00.000Z'),null);
 // a visible Event is never reaped, a young set is not abandoned
 const noop=await Store.reapAbandonedStage(w.env,{olderThan:'2019-01-01T00:00:00.000Z'});assert.deepEqual(noop,{claimed:0,deleted:0,done:true});
 // claim: fences a late chunk and a late finalization
 let step=await Store.reapAbandonedStage(w.env,{olderThan:'2021-01-01T00:00:00.000Z'});
 assert.equal(step.claimed,1);assert.equal(step.done,false);assert.ok(step.deleted>0&&step.deleted<=Store.REAP_RANGE,'a bounded range, never the whole set');
 assert.match(exec(f,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) VALUES ('ab','${gen}','added',449,'letterboxd','late');`),/event_ref_orphan/);
 // bounded ranges until the set row is gone, then a fresh attempt reopens the same generation
 let guard=0;while(!step.done&&guard++<10)step=await Store.reapAbandonedStage(w.env,{});
 assert.equal(step.done,true);assert.ok(guard>=1,'more than one bounded call was needed');
 assert.equal(count(f,'event_stage'),0);assert.equal(count(f,'event_ref'),0);
 assert.equal(exec(f,`INSERT INTO event_stage (event_id,gen,expected_refs,expected_sources,attempt) VALUES ('ab','${gen}',450,0,'ffffffffffffffffffffffffffffffff');`),null);
}

// ---- 7. (review P1.4b) lifecycle of a WIDE Event is the inline lifecycle: witness on first visibility, rollback, replay, fill-once mutation, exact open-set replay -----
{
 const w=world();const f=w.file;
 assert.equal(exec(f,"CREATE TABLE witness (id TEXT PRIMARY KEY, state TEXT NOT NULL); INSERT INTO witness VALUES ('w1','pending'),('w2','pending'),('w3','pending');"),null);
 const flip=id=>w.env.DB.prepare("UPDATE witness SET state='delivered' WHERE id=?").bind(id);
 const N=1200,ID='slot-wide-watchlist';
 const wide=(over={})=>({id:ID,type:'watchlist',occurredAt:AT,details:{outcome:'ok',added:N-1,removed:1},refs:[...refs(N-1),{role:'removed',ord:0,sourceKind:'letterboxd',sourceRef:'gone',title:'Ушёл',year:1999,...over}],sources:[]});
 // a failing finalization (a witness that cannot prove its change) rolls the parent AND the seal back: nothing is visible, nothing is acknowledged, the set stays open
 const failed=await code(Store.publishEvent(w.env,wide(),{witness:[{statement:w.env.DB.prepare("UPDATE witness SET state='delivered' WHERE id='nope'").bind()}]}));
 assert.equal(failed,'event_witness_unmatched');
 assert.equal(count(f,'event_record'),0);assert.equal(sql(f,"SELECT state FROM event_stage")[0].state,'open');
 // the retry resumes the open set (identical rows are replays) and publishes with the witness acknowledged in the SAME batch
 const first=await Store.publishEvent(w.env,wide(),{witness:[flip('w1')]});
 assert.equal(first.outcome,'published');assert.equal(sql(f,"SELECT state FROM witness WHERE id='w1'")[0].state,'delivered');
 // a replay with a still-owed witness SETTLES it (a lost reply after visibility), it is not skipped
 const replay=await Store.publishEvent(w.env,wide(),{witness:[{statement:flip('w2'),settled:{sql:"SELECT 0"}}]});
 assert.equal(replay.outcome,'replayed');assert.equal(sql(f,"SELECT state FROM witness WHERE id='w2'")[0].state,'delivered','the owed witness is acknowledged on replay');
 // the permitted fill-once removal rating of a wide Watchlist: same seq, rev 1, original generation kept, witness acknowledged
 const m=await Store.publishEvent(w.env,wide({rating:4.5,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']}),{witness:[flip('w3')]});
 assert.equal(m.outcome,'mutated');assert.equal(m.seq,first.seq);assert.equal(m.rev,1);assert.equal(sql(f,"SELECT state FROM witness WHERE id='w3'")[0].state,'delivered');
 assert.equal((await Store.publishEvent(w.env,wide())).outcome,'replayed','the ORIGINAL admission replays after a revision');
 assert.equal(await code(Store.publishEvent(w.env,wide({rating:3,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']}))),'event_identity_conflict');
 // an OPEN set accepts only an EXACT replay: the same admission columns with another rating column is a conflict before sealing
 const g=G('d');
 assert.equal(exec(f,`INSERT INTO event_stage (event_id,gen,expected_refs,expected_sources,attempt) VALUES ('op','${g}',2,0,'${TOKEN}');INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,rating) VALUES ('op','${g}','removed',0,'letterboxd','x',4);`),null);
 assert.match(exec(f,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,rating) VALUES ('op','${g}','removed',0,'letterboxd','x',3);`),/event_ref_conflict/);
 assert.equal(exec(f,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,rating) VALUES ('op','${g}','removed',0,'letterboxd','x',4);`),null);
}

// ---- 8. (review P1.4c) bounded durable resume, counter-based finalization, the composition seam ------------------------------------------------------------------
const CHUNK=Store.STAGE_BATCH_STATEMENTS*Store.REFS_PER_STATEMENT;
const spyOf=(env,{onBatch=null,sqls=null}={})=>{const log={batches:0,statements:0,sqls:[]};
 const DB=new Proxy(env.DB,{get(t,k){
  if(k==='batch')return async list=>{log.batches++;log.statements+=list.length;if(onBatch){const r=await onBatch(list,log);if(r)return r.value;}return t.batch(list);};
  if(k==='prepare')return text=>{log.sqls.push(text);return t.prepare(text);};
  const v=t[k];return typeof v==='function'?v.bind(t):v;}});
 return {env:{DB},log};};
{
 const w=world();const f=w.file;
 const N=2000,ID='slot-resume';
 const ev=()=>({id:ID,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(N,'r'),sources:[]});
 // the budget counts D1 CALLS (schema probe, head read, set read/open, every append batch, finalization, read-back): a spent budget is the typed, owed, retryable fault and progress is durable
 const e0=await Store.publishEvent(w.env,ev(),{stageBudget:2}).then(()=>null,error=>error);
 assert.equal(e0.code,'event_stage_in_progress');assert.equal(e0.owed,true);assert.equal(count(f,'event_stage'),0,'the budget stopped the call before any write');
 const e1=await Store.publishEvent(w.env,ev(),{stageBudget:8}).then(()=>null,error=>error);
 assert.equal(e1.code,'event_stage_in_progress');assert.equal(e1.progress.refs,2*CHUNK);assert.equal(e1.progress.expectedRefs,N);
 assert.equal(count(f,'event_record'),0,'an unsealed set is invisible');
 const e2=await Store.publishEvent(w.env,ev(),{stageBudget:6}).then(()=>null,error=>error);
 assert.equal(e2.progress.refs,e1.progress.refs+2*CHUNK,'the retry resumed from the durable position: four read calls (authority, schema, head, set), then two more appends');
 // the resumed call sends ONLY the remainder
 const sp=spyOf(w.env);
 const done=await Store.publishEvent(sp.env,ev());
 assert.equal(done.outcome,'published');
 const remaining=Math.ceil((N-e2.progress.refs)/Store.REFS_PER_STATEMENT);
 assert.ok(sp.log.statements<=remaining+3*Math.ceil(remaining/Store.STAGE_BATCH_STATEMENTS)+12&&sp.log.statements<Math.ceil(N/Store.REFS_PER_STATEMENT),`resume sent ${sp.log.statements} statements for ${remaining} remaining child statements`);
 assert.equal(count(f,'event_ref',`event_id='${ID}'`),N);
 // a visible wide Event replays through ONE counter-based batch: no stored-child read, no stored-child statement (the input is still hashed: that is CPU in the producer, not D1 work)
 const sp2=spyOf(w.env);
 assert.equal((await Store.publishEvent(sp2.env,ev())).outcome,'replayed');
 assert.ok(sp2.log.statements<=6,`a replay ran ${sp2.log.statements} statements, independent of the ${N} children`);
 assert.ok(!sp2.log.sqls.some(text=>/FROM event_ref/.test(text)),'a replay reads no stored child');
}
{
 // the ONE composition contract: the producer passes its witness; first visibility, a lost reply after commit, and a wrong witness
 const w=world();const f=w.file;
 const N=1500;
 const mk=id=>({id,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(N,id),sources:[]});
 exec(f,"CREATE TABLE owner (id TEXT PRIMARY KEY, state TEXT NOT NULL); INSERT INTO owner VALUES ('o','pending'),('p','delivered');");
 const mark=(id)=>({statement:w.env.DB.prepare("UPDATE owner SET state='done' WHERE id=? AND state='pending'").bind(id),changes:1,settled:{sql:"SELECT state='done' FROM owner WHERE id=?",binds:[id]}});
 const ev=mk('slot-seam');
 const set=await Store.stageEvent(w.env,ev);
 assert.equal(set.complete,true);assert.match(set.attempt,/^[0-9a-f]{32}$/);
 const plan=await Store.planStagedFinalization(w.env,ev,{witness:[mark('o')],attempt:set.attempt});
 // a lost reply AFTER the commit: the batch commits, the caller sees an error; the retry replays and the witness is acknowledged by its settled proof, not applied twice
 await w.env.DB.batch(plan.statements);
 assert.equal(sql(f,"SELECT state FROM owner WHERE id='o'")[0].state,'done');assert.equal(sql(f,"SELECT state FROM event_stage")[0].state,'sealed');
 const lost=await Store.publishEvent(w.env,ev,{witness:[mark('o')]});
 assert.equal(lost.outcome,'replayed');
 // a witness that matches nothing and carries no settled proof aborts the WHOLE composition: nothing visible, the set stays open for the retry
 const ev3=mk('slot-seam-fail');
 const set3=await Store.stageEvent(w.env,ev3);
 assert.equal(set3.complete,true);
 const bad={statement:w.env.DB.prepare("UPDATE owner SET state='done' WHERE id='p' AND state='pending'").bind(),changes:1};
 const plan3=await Store.planStagedFinalization(w.env,ev3,{witness:[bad],attempt:set3.attempt});
 const failed=await w.env.DB.batch(plan3.statements).then(()=>null,error=>String(error.message));
 assert.match(failed,/event_witness_unmatched/);assert.equal(count(f,'event_record',"id='slot-seam-fail'"),0);
 assert.equal(sql(f,"SELECT state FROM event_stage WHERE event_id='slot-seam-fail'")[0].state,'open');
 // an INCOMPLETE set is refused before the witness settles
 const ev4=mk('slot-seam-incomplete');
 await Store.stageEvent(w.env,ev4,{budget:6}).then(()=>null,()=>null);
 const plan4=await Store.planStagedFinalization(w.env,ev4,{witness:[mark('o')],attempt:sql(f,"SELECT attempt FROM event_stage WHERE event_id='slot-seam-incomplete'")[0].attempt});
 assert.match(await w.env.DB.batch(plan4.statements).then(()=>'committed',error=>String(error.message)),/event_incomplete/);
}

// ---- 10. (review 2, P1.4c.1) a fenced incarnation: no ABA, contiguous progress, convergence, bounded reaper -----------------------------------------------------------
{
 const w=world();const f=w.file;
 const N=2000,ID='slot-aba';
 const ev=()=>({id:ID,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(N,'z'),sources:[]});
 const OLD='2020-01-01T00:00:00.000Z';
 // A appends its first chunk and pauses with the next chunk prepared; the reaper claims, deletes and the SAME generation is reopened by B, who appends ITS first chunk; A then resumes
 let hits=0,B=null;
 const sp=spyOf(w.env,{onBatch:async list=>{
  hits++;
  if(hits!==3)return null;                       // batches: 1 open, 2 first chunk, 3 = A's SECOND chunk (the paused one)
  assert.equal(backdate(f,"event_id='slot-aba'",OLD),null);
  let step=await Store.reapAbandonedStage(w.env,{olderThan:'2021-01-01T00:00:00.000Z'});let guard=0;
  while(!step.done&&guard++<40)step=await Store.reapAbandonedStage(w.env,{});
  assert.equal(count(f,'event_stage'),0);assert.equal(count(f,'event_ref'),0);
  B=await Store.stageEvent(w.env,ev(),{budget:6}).then(()=>null,error=>error);   // B reopens the same generation and appends ITS first chunk
  return null;
 }});
 const a=await Store.stageEvent(sp.env,ev(),{budget:30}).then(()=>null,error=>error);
 assert.equal(B.code,'event_stage_in_progress');assert.equal(B.progress.refs,CHUNK);
 assert.equal(a.code,'event_record_contended','A\'s delayed append was refused as a whole (the incarnation premise), typed retryable');
 // B's incarnation is untouched: exactly its first chunk, in order, with B's token
 assert.equal(count(f,'event_ref'),CHUNK);
 assert.equal(Number(sql(f,"SELECT refs_appended AS n FROM event_stage")[0].n),CHUNK);
 assert.equal(sql(f,"SELECT last_ref_ord AS n FROM event_stage")[0].n,CHUNK-1);
 // A's recovery and B's continuation converge on ONE complete Event, with no duplicate and no gap
 const twins=await Promise.allSettled([Store.publishEvent(w.env,ev()),Store.publishEvent(w.env,ev())]);
 assert.ok(twins.every(item=>item.status==='fulfilled'),JSON.stringify(twins.map(i=>i.reason?.code)));
 assert.deepEqual(twins.map(item=>item.value.outcome).sort(),['published','replayed']);
 assert.equal(count(f,'event_record',`id='${ID}'`),1);assert.equal(count(f,'event_ref',`event_id='${ID}'`),N);
 assert.equal(Number(sql(f,"SELECT max(ord) AS n FROM event_ref")[0].n),N-1);
}
{
 // a delayed FINALIZATION of a claimed incarnation is refused; a delayed range delete of a claimed incarnation cannot touch a reopened set
 const w=world();const f=w.file;
 const ev=id=>({id,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(1100,id),sources:[]});
 const e=ev('late-final');
 const setE=await Store.stageEvent(w.env,e);
 const plan=await Store.planStagedFinalization(w.env,e,{attempt:setE.attempt});
 assert.equal(backdate(f,"event_id='late-final'",'2020-01-01T00:00:00.000Z'),null);
 const claim=await Store.reapAbandonedStage(w.env,{olderThan:'2021-01-01T00:00:00.000Z'});assert.equal(claim.claimed,1);
 assert.match(await w.env.DB.batch(plan.statements).then(()=>'committed',error=>String(error.message)),/event_incomplete|event_stage_closed/);
 assert.equal(count(f,'event_record'),0);
 let step=claim,guard=0;while(!step.done&&guard++<30)step=await Store.reapAbandonedStage(w.env,{});
 assert.equal(count(f,'event_stage'),0);
}
{
 // the reaper's own range delete carries the incarnation premise: a DELAYED delete of a claimed incarnation, issued after that incarnation was removed and the generation reopened, is refused whole
 const w=world();const f=w.file;
 const e={id:'late-delete',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(1100,'ld'),sources:[]};
 await Store.stageEvent(w.env,e,{budget:7}).then(()=>null,()=>null);
 assert.equal(backdate(f,"event_id='late-delete'",'2020-01-01T00:00:00.000Z'),null);
 let hits=0,B=null;
 const sp=spyOf(w.env,{onBatch:async()=>{
  hits++;
  if(hits!==2)return null;                       // 1 = the claim, 2 = the first range delete of the claimed incarnation
  // meanwhile: the claimed incarnation is fully removed by another reaper and the same generation is reopened by a new incarnation
  const gen=sql(f,"SELECT gen FROM event_stage")[0].gen;
  assert.equal(exec(f,`DELETE FROM event_ref WHERE event_id='late-delete' AND gen='${gen}'; DELETE FROM event_stage WHERE event_id='late-delete';`),null);
  B=await Store.stageEvent(w.env,e,{budget:6}).then(()=>null,error=>error);
  return null;}});
 const stale=await Store.reapAbandonedStage(sp.env,{olderThan:'2021-01-01T00:00:00.000Z'}).then(()=>null,error=>error);
 assert.ok(stale&&stale.code,'the delayed delete was refused');
 assert.equal(B.code,'event_stage_in_progress');
 assert.equal(count(f,'event_ref'),CHUNK,'the reopened incarnation kept every row it appended');
 assert.equal(sql(f,"SELECT state FROM event_stage")[0].state,'open');
}

// ---- 11. (review 2, P1.4c.2) the counters are a progress witness only an ordered child append can move; a false seal is refused ---------------------------------------
{
 const w=world();const f=w.file;
 const open=`INSERT INTO event_stage (event_id,gen,expected_refs,expected_sources,attempt) VALUES ('c1','${G('d')}',3,0,'${TOKEN}');`;
 assert.equal(exec(f,open),null);
 const child=(ord)=>`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) VALUES ('c1','${G('d')}','added',${ord},'letterboxd','s${ord}');`;
 assert.match(exec(f,`UPDATE event_stage SET refs_appended=3 WHERE event_id='c1'`),/event_stage_counter/,'a direct bump to the expectation');
 assert.match(exec(f,`UPDATE event_stage SET refs_appended=1 WHERE event_id='c1'`),/event_stage_counter/,'a direct +1 naming no child');
 assert.match(exec(f,`UPDATE event_stage SET state='sealed' WHERE event_id='c1'`),/event_stage_counter/,'a seal without its parent');
 assert.match(exec(f,`UPDATE event_stage SET attempt='${'1'.repeat(32)}' WHERE event_id='c1'`),/event_stage_immutable/,'the incarnation never changes');
 assert.equal(exec(f,child(0)+child(1)),null);
 assert.match(exec(f,`UPDATE event_stage SET refs_appended=3, last_ref_role='added', last_ref_ord=1 WHERE event_id='c1'`),/event_stage_counter/,'a jump of more than one');
 assert.match(exec(f,`UPDATE event_stage SET refs_appended=3, last_ref_role='added', last_ref_ord=0 WHERE event_id='c1'`),/event_stage_counter/,'a key that does not advance');
 assert.match(exec(f,`UPDATE event_stage SET refs_appended=refs_appended+1, last_ref_role='added', last_ref_ord=2 WHERE event_id='c1'`),/event_stage_counter/,'a key that names no stored child');
 // a late key in the ORDER: a child below the last appended key is a gap-filling out of order append, refused as non-advancing
 assert.equal(exec(f,child(2)),null);
 assert.equal(Number(sql(f,"SELECT refs_appended AS n FROM event_stage")[0].n),3);
 // the seal is bound to the exact parent: a parent with other counts is refused by the parent guard, the exact one seals
 const lit=v=>v===null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
 const parent=(n)=>{const vals=['c1','watchlist',AT,G('d'),G('d'),null,'{}',n,0];let i=0;return Store.RECORD_INSERT.replace(/\?/g,()=>lit(vals[i++]))+';';};
 assert.match(exec(f,parent(2)),/event_stage_incomplete/);
 assert.equal(exec(f,parent(3)),null);
 assert.equal(sql(f,"SELECT state FROM event_stage")[0].state,'sealed');
}

// ---- 12. (review 2, P1.4c.2) the composition contract covers original/current replay after a revision, a legal wide mutation and a wrong witness ------------------------
{
 const w=world();const f=w.file;
 const N=1200;
 const body=(fill)=>({id:'slot-wide',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:[...refs(N-2,'w'),
  {role:'removed',ord:0,sourceKind:'letterboxd',sourceRef:'gone-0',title:'Ушёл 0',year:1999,...(fill>=1?{rating:4,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']}:{})},
  {role:'removed',ord:1,sourceKind:'letterboxd',sourceRef:'gone-1',title:'Ушёл 1',year:1998,...(fill>=2?{rating:3.5,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']}:{})}],sources:[]});
 const first=await Store.publishEvent(w.env,body(0));assert.equal(first.outcome,'published');
 // a fill through the standalone publisher: the revision moves, the visible head now has rev_digest H != gen G
 const second=await Store.publishEvent(w.env,body(1));assert.equal(second.outcome,'mutated');assert.equal(second.rev,1);
 exec(f,"CREATE TABLE owner (id TEXT PRIMARY KEY, state TEXT NOT NULL); INSERT INTO owner VALUES ('r1','pending'),('r2','pending'),('r3','pending');");
 const mark=id=>({statement:w.env.DB.prepare("UPDATE owner SET state='done' WHERE id=? AND state='pending'").bind(id),changes:1});
 const compose=async(event,witness)=>{
  const set=await Store.stageEvent(w.env,event);
  const plan=await Store.planStagedFinalization(w.env,event,{witness,head:set.visible?set.head:null,attempt:set.attempt});
  const results=await w.env.DB.batch(plan.statements);return plan.outcomeOf(results);
 };
 // replay of the CURRENT revision (H) and of the ORIGINAL (G), each with its checked acknowledgement, through the composed plan
 assert.equal(await compose(body(1),[mark('r1')]),'replayed');
 assert.equal(await compose(body(0),[mark('r2')]),'replayed');
 // the next legal fill-once body is a permitted MUTATION of the wide Event, composed (the lifecycle of the one implementation), acknowledged in the same batch
 assert.equal(await compose(body(2),[mark('r3')]),'mutated');
 assert.equal(sql(f,"SELECT rev FROM event_record WHERE id='slot-wide'")[0].rev,2);
 assert.deepEqual(sql(f,"SELECT id,state FROM owner ORDER BY id").map(r=>r.state),['done','done','done']);
 // a wrong witness (it changes nothing and proves nothing) aborts the composed mutation whole: the revision does not move
 exec(f,"INSERT INTO owner VALUES ('r4','delivered');");
 const refused=await compose(body(2),[{statement:w.env.DB.prepare("UPDATE owner SET state='done' WHERE id='r4' AND state='pending'").bind(),changes:1}]).then(()=>null,error=>String(error.message));
 assert.match(refused,/event_witness_unmatched/);assert.equal(sql(f,"SELECT rev FROM event_record WHERE id='slot-wide'")[0].rev,2);
 // the envelope of a wide mutation: statements grow with the FILLS (two per fill), never with the untouched references; no cap is invented here
 const plan=await Store.planStagedFinalization(w.env,body(2),{attempt:null});
 assert.ok(plan.statements.length<=10,`a replay of a wide Event composes ${plan.statements.length} statements`);
}

// ---- 13. (review 2, P1.4c.3) a finite default budget shared by every retry, deadline, owed (never failed) delivery ----------------------------------------------------------
{
 const w=world();
 const N=21000,ID='slot-huge';
 const ev=()=>({id:ID,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(N,'h'),sources:[]});
 // the default budget is FINITE: a very wide Event needs more than one invocation and says so with the owed, typed fault
 const first=await Store.publishEvent(w.env,ev()).then(()=>null,error=>error);
 assert.equal(first.code,'event_stage_in_progress');assert.equal(first.owed,true);assert.ok(first.calls<=Store.STAGE_DEFAULT_CALLS);
 assert.ok(first.progress.refs>0&&first.progress.refs<N);
 const next=await Store.publishEvent(w.env,ev());
 assert.equal(next.outcome,'published');assert.equal(count(w.file,'event_ref'),N);
 // a deadline is a budget too
 const w2=world();
 const late=await Store.publishEvent(w2.env,{id:'slot-deadline',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(1100,'d'),sources:[]},{stageBudget:Store.makeStageBudget(60,{deadline:Date.now()-1})}).then(()=>null,error=>error);
 assert.equal(late.code,'event_stage_in_progress');assert.equal(count(w2.file,'event_stage'),0);
 // ONE budget across the internal retries: a contended finalization retries and the spent calls are NOT reset
 const w3=world();let fail=true;
 const budget=Store.makeStageBudget(60);
 const sp=spyOf(w3.env,{onBatch:async list=>{
  if(fail&&list.length>2&&list.some(item=>/INSERT INTO event_record/.test(item?.sql??item?.query??item?.statement??''))){fail=false;throw new Error('event_stage_closed');}
  return null;}});
 const ok=await Store.publishEvent(sp.env,{id:'slot-retry',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(1100,'k'),sources:[]},{stageBudget:budget}).then(item=>item,error=>error);
 assert.ok(ok.outcome==='published'||ok.outcome==='replayed',JSON.stringify(ok.code??ok));
 assert.ok(budget.used>=7,`the shared budget accumulated across the retry (${budget.used})`);
}

// ---- 14. (review 2) the reaper selects through its partial indexes and is bounded ----------------------------------------------------------------------------------------------
{
 const w=world();
 const plan=query=>sqliteSync([w.file],{input:'EXPLAIN QUERY PLAN '+query.replace('?',"'2999-01-01T00:00:00.000Z'")+';',encoding:'utf8'}).stdout;
 assert.match(plan(Store.REAP_CLAIMED),/USING (COVERING )?INDEX event_stage_claimed_by_age/);
 assert.match(plan(Store.REAP_CANDIDATE),/USING (COVERING )?INDEX event_stage_open_by_age/);
 assert.doesNotMatch(plan(Store.REAP_CANDIDATE)+plan(Store.REAP_CLAIMED),/SCAN event_stage(?! USING)/,'no full scan of the staging table');
}

// ---- 9. (review P1.1a primitive) the child read is fenced by the pinned revision IN the child batch: a real interleaved fill-once mutation never mixes revisions ---------
{
 const w=world();
 const N=1100,ID='slot-race';
 const wide=(over={})=>({id:ID,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:[...refs(N-1,'q'),{role:'removed',ord:0,sourceKind:'letterboxd',sourceRef:'gone',title:'Ушёл',year:1999,...over}],sources:[]});
 await Store.publishEvent(w.env,wide());
 const feed=await Reader.readEventFeed(w.env,{});
 const served=feed.events.find(e=>e.id===ID);
 let calls=0,fired=false;
 const racing={DB:new Proxy(w.env.DB,{get(t,k){
  if(k==='batch')return async list=>{calls++;if(calls===2&&!fired){fired=true;await Store.publishEvent(w.env,wide({rating:4.5,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']}));}return t.batch(list);};
  const v=t[k];return typeof v==='function'?v.bind(t):v;}})};
 // the mutation lands between the parent batch and the child batch of the continuation: the pinned revision refuses, nothing is mixed
 assert.equal(await code(Reader.readEventRefs(racing,{id:ID,role:'',ord:-1,expectRev:served.rev})),'event_record_moved');
 assert.equal(fired,true,'the interleaved mutation really ran');
 // after the mutation a fresh page carries the new revision and its continuation reads clean
 const fresh=(await Reader.readEventFeed(w.env,{})).events.find(e=>e.id===ID);
 assert.equal(fresh.rev,served.rev+1);
 assert.ok((await Reader.readEventRefs(w.env,{id:ID,role:'',ord:-1,expectRev:fresh.rev})).refs.length>0);
}
// ---- 15. (review 2) reader: the FIRST child page and an omitted expectRev are fenced too; staged pagination is bounded by the sealed counters, not the prefix --------------
{
 const w=world();
 const N=2500,ID='slot-read';
 const FILL={rating:4.5,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']};
 const wide=(fills)=>({id:ID,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:[...refs(N-2,'q'),
  {role:'removed',ord:0,sourceKind:'letterboxd',sourceRef:'gone-0',title:'Ушёл 0',year:1999,...(fills>=1?FILL:{})},
  {role:'removed',ord:1,sourceKind:'letterboxd',sourceRef:'gone-1',title:'Ушёл 1',year:1998,...(fills>=2?FILL:{})}],sources:[]});
 await Store.publishEvent(w.env,wide(0));
 // the first page: a fill-once mutation between the parent batch and the child batch of the FEED is refused (no small Event with children of another revision)
 let hits=0,fired=false;
 const racingFeed=spyOf(w.env,{onBatch:async()=>{hits++;if(hits===2&&!fired){fired=true;await Store.publishEvent(w.env,wide(1));}return null;}});
 assert.equal(await code(Reader.readEventFeed(racingFeed.env,{})),'event_record_moved');assert.equal(fired,true,'the interleaved mutation really ran');
 // a continuation WITHOUT expectRev pins the revision of its own parent read
 const served=(await Reader.readEventFeed(w.env,{})).events.find(e=>e.id===ID);
 assert.equal(served.rev,1);
 hits=0;fired=false;
 const racingRefs=spyOf(w.env,{onBatch:async()=>{hits++;if(hits===2&&!fired){fired=true;await Store.publishEvent(w.env,wide(2));}return null;}});
 assert.equal(await code(Reader.readEventRefs(racingRefs.env,{id:ID,role:served.refsMore.role,ord:served.refsMore.ord})),'event_record_moved');assert.equal(fired,true);
 // staged pagination: a deep page never counts the prefix (no count(*) over the preceding range) and is verified by the sealed set's counters
 const fresh=(await Reader.readEventFeed(w.env,{})).events.find(e=>e.id===ID);
 assert.equal(fresh.rev,2);
 const deep=spyOf(w.env);
 const page=await Reader.readEventRefs(deep.env,{id:ID,role:'added',ord:2000,expectRev:fresh.rev});
 assert.ok(page.refs.length>0);
 assert.ok(!deep.log.sqls.some(text=>/count\(\*\)\s+AS\s+n\s+FROM\s+event_ref/i.test(text)),'a staged page reads no prefix count');
 assert.ok(deep.log.sqls.some(text=>/FROM event_stage/.test(text)),'completeness is evidenced by the sealed counters');
 // every reference is still served through the continuation, none cut and none repeated
 let all=fresh.refs,more=fresh.refsMore;
 while(more){const next=await Reader.readEventRefs(w.env,{id:ID,role:more.role,ord:more.ord,expectRev:fresh.rev});all=all.concat(next.refs);more=next.more;}
 assert.equal(all.length,N);assert.equal(new Set(all.map(r=>r.role+':'+r.ord)).size,N);
}

// ---- 16. (review 2) apply compatibility fixtures: the inline path is identical on the carrier schema; a partial apply (a guard dropped) fails closed ---------------------------------
{
 const small=n=>({id:`slot-compat-${n}`,type:'watchlist',occurredAt:AT,details:{outcome:'ok',added:2},refs:refs(2,`c${n}`),sources:[{kind:'run',ref:`run-${n}`}]});
 const dump=file=>JSON.stringify(['event_record','event_ref','event_source','event_legacy_key'].map(table=>sql(file,`SELECT * FROM ${table} ORDER BY 1,2,3,4`).map(row=>{const copy={...row};delete copy.published_at;delete copy.sort_key;return copy;})));
 const plain=world({staging:false}),carrier=world({staging:true});
 for(const w of [plain,carrier]){
  const a=await Store.publishEvent(w.env,small(1));assert.equal(a.outcome,'published');
  assert.equal((await Store.publishEvent(w.env,small(1))).outcome,'replayed');
  assert.equal(await code(Store.publishEvent(w.env,{...small(1),details:{outcome:'ok',added:99}})),'event_identity_conflict');
  const b=await Store.publishEvent(w.env,small(2));assert.equal(b.outcome,'published');
  assert.equal((await Store.readEvent(w.env,'slot-compat-2')).refs.length,2);
 }
 assert.equal(dump(plain.file),dump(carrier.file),'the inline path stores byte-identical rows with and without the carrier');
 assert.equal(count(carrier.file,'event_stage'),0,'the inline path never writes a stage row');
 // a partial apply (the file stopped between a DROP and its CREATE) is NOT active: every writer and reader fails closed, nothing is admitted unguarded
 const half=world({staging:true});
 assert.equal(exec(half.file,'DROP TRIGGER event_ref_insert_guard;'),null);
 assert.equal(await Store.stagingSchemaInstalled(half.env),false);
 assert.ok(await code(Store.publishEvent(half.env,small(3))),'a publication on a half-applied schema is refused');
 assert.equal(count(half.file,'event_record'),0);
 assert.ok(await code(Reader.readEventFeed(half.env,{})),'a read on a half-applied schema is refused');
}

// ---- 17. (review 3) finalization carries the incarnation; the budget never expires after a commit; a wide mutation is a sequence of complete revisions ------------------------------
{
 const w=world();const f=w.file;
 exec(f,"CREATE TABLE owner (id TEXT PRIMARY KEY, state TEXT NOT NULL); INSERT INTO owner VALUES ('a','pending'),('b','pending'),('c','pending');");
 const mark=id=>({statement:w.env.DB.prepare("UPDATE owner SET state='done' WHERE id=? AND state='pending'").bind(id),changes:1,settled:{sql:"SELECT state='done' FROM owner WHERE id=?",binds:[id]}});
 const ev={id:'slot-aba-final',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(1100,'af'),sources:[]};
 // the token is required for a not-yet-visible Event
 const setA=await Store.stageEvent(w.env,ev);
 assert.equal(await code(Store.planStagedFinalization(w.env,ev,{witness:[mark('a')]})),'event_stage_attempt_required');
 // A prepares its finalization; the reaper claims and removes A COMPLETELY; B reopens the same digest and completes ITS OWN set (open, complete, not visible)
 const planA=await Store.planStagedFinalization(w.env,ev,{witness:[mark('a')],attempt:setA.attempt});
 assert.equal(backdate(f,"event_id='slot-aba-final'",'2020-01-01T00:00:00.000Z'),null);
 let step=await Store.reapAbandonedStage(w.env,{olderThan:'2021-01-01T00:00:00.000Z'});let guard=0;while(!step.done&&guard++<40)step=await Store.reapAbandonedStage(w.env,{});
 assert.equal(count(f,'event_stage'),0);
 const setB=await Store.stageEvent(w.env,ev);
 assert.equal(setB.complete,true);assert.notEqual(setB.attempt,setA.attempt);
 // A's old finalization now fails the incarnation premise: nothing visible, A's witness NOT acknowledged, B's set untouched
 assert.match(await w.env.DB.batch(planA.statements).then(()=>'committed',error=>String(error.message)),/event_incomplete/);
 assert.equal(count(f,'event_record'),0);assert.equal(sql(f,"SELECT state FROM owner WHERE id='a'")[0].state,'pending');
 assert.deepEqual(sql(f,"SELECT state,attempt,refs_appended FROM event_stage").map(r=>[r.state,r.attempt,Number(r.refs_appended)]),[['open',setB.attempt,1100]]);
 // the ordinary retry, through the composition and through the publisher
 const planB=await Store.planStagedFinalization(w.env,ev,{witness:[mark('b')],attempt:setB.attempt});
 assert.equal(planB.outcomeOf(await w.env.DB.batch(planB.statements)),'published');
 assert.equal(sql(f,"SELECT state FROM owner WHERE id='b'")[0].state,'done');
 // an INDEPENDENTLY proven visible Event acknowledges a stale plan (the legitimate lost-reply case): no token is needed once the Event is visible
 assert.equal(planA.outcomeOf(await w.env.DB.batch(planA.statements)),'replayed');
 assert.equal(sql(f,"SELECT state FROM owner WHERE id='a'")[0].state,'done');
 const again=await Store.publishEvent(w.env,ev);assert.equal(again.outcome,'replayed');
}
{
 // the budget is reserved BEFORE the commit: at every limit the publication is either owed with NOTHING visible, or committed and confirmed, never owed after a commit
 const w=world();
 let owed=0,done=0;
 for(let limit=1;limit<=16;limit++){
  const e={id:`slot-reserve-${limit}`,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(1100,`r${limit}`),sources:[]};
  let result,fault=null;
  for(let pass=0;pass<40;pass++){
   try{result=await Store.publishEvent(w.env,e,{stageBudget:limit});fault=null;break;}catch(error){fault=error;if(error.code!=='event_stage_in_progress')throw error;
    assert.equal(count(w.file,'event_record',`id='${e.id}'`),0,`limit ${limit}: an owed publication has nothing visible`);}
  }
  if(fault){owed++;continue;}
  done++;assert.ok(result.outcome==='published'||result.outcome==='replayed');assert.equal(count(w.file,'event_record',`id='${e.id}'`),1);assert.ok(result.seq>0||result.readbackUnconfirmed);
 }
 assert.ok(owed>0&&done>0,`some limits are too small to ever finish (${owed}), some finish (${done})`);
 // a committed operation whose read-back cannot be confirmed is reported as such and replays cleanly
 const e={id:'slot-readback',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(1100,'rb'),sources:[]};
 let committed=false,failed=0;
 const flaky={DB:new Proxy(w.env.DB,{get(t,k){
  if(k==='batch')return async list=>{const r=await t.batch(list);committed=true;return r;};
  if(k==='prepare')return text=>{
   const stmt=t.prepare(text);
   if(committed&&/FROM event_record WHERE id=\?$/.test(text)&&/sort_key/.test(text)){failed++;return {bind:()=>({first:async()=>{throw new Error('read lost');}})};}
   return stmt;};
  const v=t[k];return typeof v==='function'?v.bind(t):v;}})};
 const unconfirmed=await Store.publishEvent(flaky,e);
 assert.equal(failed,1,'the read-back really failed once');
 assert.deepEqual([unconfirmed.outcome,unconfirmed.committed,unconfirmed.readbackUnconfirmed],['published',true,true]);
 assert.equal(count(w.file,'event_record',`id='${e.id}'`),1);
 assert.equal((await Store.publishEvent(w.env,e)).outcome,'replayed','the next call replays what was committed, nothing is duplicated');
}
{
 // a wide mutation beyond one revision's fills: a sequence of complete, digest-consistent revisions; the witness is acknowledged only by the last
 const w=world();const f=w.file;
 const FILL=i=>({rating:3+(i%3)*0.5,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']});
 const REMOVED=450;
 const body=fills=>({id:'slot-seq',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:[...refs(1100,'s'),...Array.from({length:REMOVED},(_,i)=>({role:'removed',ord:i,sourceKind:'letterboxd',sourceRef:`gone-${i}`,title:`Ушёл ${i}`,year:1990,...(i<fills?FILL(i):{})}))],sources:[]});
 exec(f,"CREATE TABLE owner (id TEXT PRIMARY KEY, state TEXT NOT NULL); INSERT INTO owner VALUES ('m','pending');");
 const mark=()=>({statement:w.env.DB.prepare("UPDATE owner SET state='done' WHERE id='m' AND state='pending'").bind(),changes:1,settled:{sql:"SELECT state='done' FROM owner WHERE id='m'"}});
 assert.equal((await Store.publishEvent(w.env,body(0))).outcome,'published');
 // AIR-720 (fourth review, P1.4c.3b): a mutation is ONE atomic revision carrying the witness, never a sequence of visible partial revisions
 const set=await Store.stageEvent(w.env,body(REMOVED));
 const plan=await Store.planStagedFinalization(w.env,body(REMOVED),{witness:[mark()],head:set.head,attempt:set.attempt});
 assert.equal(plan.more,undefined,'no partial plan exists');
 assert.ok(plan.statements.length<=2*Math.ceil(REMOVED/Store.FILLS_PER_STATEMENT)+14,`grouped fills: ${plan.statements.length} statements for ${REMOVED} fills`);
 // a wrong witness aborts the WHOLE batch: no ratings change, no revision moves, the pending mark stays
 const wrong={statement:w.env.DB.prepare("UPDATE owner SET state='done' WHERE id='nope'").bind(),changes:1};
 const planBad=await Store.planStagedFinalization(w.env,body(REMOVED),{witness:[wrong],head:set.head,attempt:set.attempt});
 await assert.rejects(()=>w.env.DB.batch(planBad.statements),/event_witness_unmatched/);
 assert.equal(count(f,'event_ref',"event_id='slot-seq' AND role='removed' AND rating IS NOT NULL"),0);
 assert.equal(Number(sql(f,"SELECT rev FROM event_record WHERE id='slot-seq'")[0].rev),0);
 assert.equal(sql(f,"SELECT state FROM owner")[0].state,'pending');
 await w.env.DB.batch(plan.statements);
 assert.equal(Number(sql(f,"SELECT rev FROM event_record WHERE id='slot-seq'")[0].rev),1,'one revision');
 assert.equal(sql(f,"SELECT state FROM owner")[0].state,'done');
 assert.equal(count(f,'event_ref',"event_id='slot-seq' AND role='removed' AND rating IS NOT NULL"),REMOVED);
 // inline and archive parity: 300 fills are ONE revision through the publisher and through planEventPublication
 const inline=fills=>({id:'slot-inline-seq',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:[...refs(300,'i'),...Array.from({length:300},(_,i)=>({role:'removed',ord:i,sourceKind:'letterboxd',sourceRef:`g-${i}`,title:`У ${i}`,year:1990,...(i<fills?FILL(i):{})}))],sources:[]});
 const w2=world();
 assert.equal((await Store.publishEvent(w2.env,inline(0))).outcome,'published');
 const big=await Store.publishEvent(w2.env,inline(300));
 assert.equal(big.outcome,'mutated');assert.equal(big.rev,1,'300 inline fills are ONE atomic revision');
 const w3=world();
 await Store.publishEvent(w3.env,inline(0));
 const direct=await Store.planEventPublication(w3.env,inline(300));
 assert.equal(direct.more,undefined);assert.equal(direct.outcome,'mutated');
}

// ---- 18. (review 5/6) a mutation of a 21000-reference Event makes PROGRESS with the DEFAULT budget (no MAX_SAFE_INTEGER, no cap); a smaller grant is a typed budget statement that names the calls it needs -------------------
{
 const w=world();const f=w.file;
 const WIDE=21000,REMOVED=300;
 const FILL=i=>({rating:3+(i%3)*0.5,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']});
 const body=fills=>({id:'slot-21k',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:[...refs(WIDE-REMOVED,'w'),...Array.from({length:REMOVED},(_,i)=>({role:'removed',ord:i,sourceKind:'letterboxd',sourceRef:`gone-${i}`,title:`Ушёл ${i}`,year:1990,...(i<fills?FILL(i):{})}))],sources:[]});
 const first=await Store.publishEvent(w.env,body(0),{stageBudget:Number.MAX_SAFE_INTEGER});
 assert.equal(first.outcome,'published');
 assert.equal(Store.snapshotCalls(WIDE),12);
 // the documented allocation policy: the default budget minus the authority, schema and head reads and the 2-call reserve covers 100000 references
 assert.ok(Store.snapshotCalls(100000)+3+2<=Store.STAGE_DEFAULT_CALLS);
 // too small a grant: the typed, owed statement carries the exact requirement, nothing was written
 const small=await code(Store.publishEvent(w.env,body(100),{stageBudget:8}));
 assert.equal(small,'event_stage_in_progress');
 let owed=null;try{await Store.publishEvent(w.env,body(100),{stageBudget:8});}catch(error){owed=error;}
 assert.equal(owed.progress.required,Store.snapshotCalls(WIDE));
 assert.equal(Number(sql(f,"SELECT rev FROM event_record WHERE id='slot-21k'")[0].rev),0);
 // the DEFAULT budget (no stageBudget) completes the real wide mutation: one atomic revision, every fill written
 const done=await Store.publishEvent(w.env,body(100));
 assert.equal(done.outcome,'mutated');assert.equal(done.rev,1);
 assert.equal(count(f,'event_ref',"event_id='slot-21k' AND role='removed' AND rating IS NOT NULL"),100);
 // a stale body carrying a SUBSET of the stored fills is settled with grouped exact-count assertions (150 checks = 5 statements per column, not 150)
 const settled=await Store.publishEvent(w.env,body(50));
 assert.equal(settled.outcome,'settled');assert.equal(settled.rev,1);
 const vis=await Store.stageEvent(w.env,body(50));
 const planS=await Store.planStagedFinalization(w.env,body(50),{head:vis.head,budget:Store.makeStageBudget(60)});
 assert.equal(planS.outcomeOf(),'settled');assert.ok(planS.statements.length<=2+3*Math.ceil(50/Store.CHECKS_PER_STATEMENT)+4,`settled plan of ${planS.statements.length} statements`);
 // an identical retry is a replay of the current revision (no snapshot read)
 assert.equal((await Store.publishEvent(w.env,body(100))).outcome,'replayed');
}

console.log('event-generation-staging: ok');
