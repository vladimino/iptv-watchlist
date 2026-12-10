// AIR-720 (review P1.4, ADR 0240 decision 7): the exceptional sealed-generation staging of an Event above the inline bound, over the REAL migrations plus the staged
// candidate migrations/staged/event-generation-staging.sql (numbered 0074 only at admission), offline scratch sqlite. Normal Events keep the inline path (no stage row is ever written).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migratedD1,switchEventsToD1} from './event-authority-lib.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';
import * as Reader from '../src/event-record-reader.js';

const CARRIER=fs.readFileSync(new URL('../migrations/staged/event-generation-staging.sql',import.meta.url),'utf8');
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});return r.status===0?null:r.stderr.trim().split('\n').pop();};
const world=({staging=true}={})=>{const file=migratedD1();if(staging)assert.equal(exec(file,CARRIER),null);switchEventsToD1(file);return {file,env:{DB:d1Standin(file)}};};
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const AT='2026-12-05T10:00:00.000Z';
const refs=(n,tag='a')=>Array.from({length:n},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:`${tag}-${i}`,title:`Фильм ${i}`,year:2000+(i%25),tmdb:String(100000+i)}));
const big=(n,{id='slot-2026-12-05T1800-watchlist',tag='a'}={})=>({id,type:'watchlist',occurredAt:AT,details:{outcome:'ok',added:n,removed:0},refs:refs(n,tag),sources:[]});
const G=c=>c.repeat(64);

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
 const open=(id,gen,n)=>`INSERT INTO event_stage (event_id,gen,expected_refs,expected_sources) VALUES ('${id}','${gen}',${n},0);`;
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
 // the other (never finalized) set of the same id is now superseded dead data: the reaper claims it as a superseded generation
 assert.match(exec(f,`UPDATE event_stage SET state='sealed' WHERE event_id='e1' AND gen='${G('b')}'`),/event_stage_incomplete/);
 const superseded=await Store.reapAbandonedStage(w.env,{olderThan:'2000-01-01T00:00:00.000Z'});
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
 assert.equal(exec(f,`INSERT INTO event_stage (event_id,gen,expected_refs,expected_sources,created_at,touched_at) VALUES ('ab','${gen}',450,0,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z');`),null);
 const rows=Array.from({length:450},(_,i)=>`('ab','${gen}','added',${i},'letterboxd','s${i}')`);
 assert.equal(exec(f,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) VALUES ${rows.slice(0,449).join(',')};`),null);
 // a LIVE slow attempt (recent progress) is not abandoned even when it was opened long ago
 assert.deepEqual(await Store.reapAbandonedStage(w.env,{olderThan:'2021-01-01T00:00:00.000Z'}),{claimed:0,deleted:0,done:true});
 assert.equal(exec(f,`UPDATE event_stage SET touched_at='2020-01-01T00:00:00.000Z' WHERE event_id='ab'`),null);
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
 assert.equal(exec(f,`INSERT INTO event_stage (event_id,gen,expected_refs,expected_sources) VALUES ('ab','${gen}',450,0);`),null);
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
 assert.equal(exec(f,`INSERT INTO event_stage (event_id,gen,expected_refs,expected_sources) VALUES ('op','${g}',2,0);INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,rating) VALUES ('op','${g}','removed',0,'letterboxd','x',4);`),null);
 assert.match(exec(f,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,rating) VALUES ('op','${g}','removed',0,'letterboxd','x',3);`),/event_ref_conflict/);
 assert.equal(exec(f,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,rating) VALUES ('op','${g}','removed',0,'letterboxd','x',4);`),null);
}

// ---- 8. (review P1.4c) bounded durable resume, counter-based finalization, the composition seam ------------------------------------------------------------------
{
 const w=world();const f=w.file;
 const N=2000,ID='slot-resume';
 const ev=()=>({id:ID,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(N,'r'),sources:[]});
 // a per-call budget: the call stops with a typed, retryable fault, progress is durable, the prefix is never replayed
 const e1=await Store.publishEvent(w.env,ev(),{stageBudget:1}).then(()=>null,error=>error);
 assert.equal(e1.code,'event_stage_in_progress');
 assert.equal(e1.progress.refs,Store.STAGE_BATCH_STATEMENTS*Store.REFS_PER_STATEMENT);assert.equal(e1.progress.expectedRefs,N);
 assert.equal(count(f,'event_record'),0,'an unsealed set is invisible');
 const e2=await Store.publishEvent(w.env,ev(),{stageBudget:1}).then(()=>null,error=>error);
 assert.equal(e2.progress.refs,2*Store.STAGE_BATCH_STATEMENTS*Store.REFS_PER_STATEMENT,'the retry resumed from the durable counter');
 // a statement counting spy: the resumed call sends ONLY the remainder
 let sent=0;const spy={DB:new Proxy(w.env.DB,{get(t,k){if(k==='batch')return async list=>{sent+=list.length;return t.batch(list);};const v=t[k];return typeof v==='function'?v.bind(t):v;}})};
 const done=await Store.publishEvent(spy,ev());
 assert.equal(done.outcome,'published');
 const remaining=Math.ceil((N-2*Store.STAGE_BATCH_STATEMENTS*Store.REFS_PER_STATEMENT)/Store.REFS_PER_STATEMENT);
 assert.ok(sent<=remaining+20&&sent<Math.ceil(N/Store.REFS_PER_STATEMENT),`resume sent ${sent} statements for ${remaining} remaining child statements`);
 assert.equal(count(f,'event_ref',`event_id='${ID}'`),N);
 // a visible wide Event replays through ONE counter-based batch: no child read, no re-hash
 let reads=0;
 const spy2={DB:new Proxy(w.env.DB,{get(t,k){if(k==='batch')return async list=>{reads+=list.length;return t.batch(list);};const v=t[k];return typeof v==='function'?v.bind(t):v;}})};
 assert.equal((await Store.publishEvent(spy2,ev())).outcome,'replayed');
 assert.ok(reads<=6,`a replay ran ${reads} statements, independent of the ${N} children`);
 // the composition seam: a producer joins the finalization batch with its OWN durable write
 const w2=world();
 exec(w2.file,"CREATE TABLE owner (id TEXT PRIMARY KEY, state TEXT NOT NULL); INSERT INTO owner VALUES ('o','pending');");
 const ev2={...ev(),id:'slot-seam'};
 await Store.stageEvent(w2.env,ev2);
 const plan=await Store.planStagedFinalization(w2.env,ev2);
 const results=await w2.env.DB.batch([...plan.statements,w2.env.DB.prepare("UPDATE owner SET state='done' WHERE id='o' AND state='pending'").bind(),w2.env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1,'witness'").bind()]);
 assert.equal(Number(results[plan.insertedIndex].results[0].inserted),1);
 assert.equal(sql(w2.file,"SELECT state FROM owner")[0].state,'done');assert.equal(sql(w2.file,"SELECT state FROM event_stage")[0].state,'sealed');
 // a failing producer write rolls the Event back with it: nothing visible, the set stays open for the retry
 const w3=world();exec(w3.file,"CREATE TABLE owner (id TEXT PRIMARY KEY, state TEXT NOT NULL); INSERT INTO owner VALUES ('o','delivered');");
 const ev3={...ev(),id:'slot-seam-fail'};
 await Store.stageEvent(w3.env,ev3);
 const plan3=await Store.planStagedFinalization(w3.env,ev3);
 const failed=await w3.env.DB.batch([...plan3.statements,w3.env.DB.prepare("UPDATE owner SET state='done' WHERE id='o' AND state='pending'").bind(),w3.env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1,'witness'").bind()]).then(()=>null,error=>String(error.message));
 assert.match(failed,/event_witness_unmatched/);assert.equal(count(w3.file,'event_record'),0);assert.equal(sql(w3.file,"SELECT state FROM event_stage")[0].state,'open');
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
console.log('event-generation-staging: ok');
