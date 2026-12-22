import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 (second E2.2 attempt, 15 Dec 2026): the Event lifecycle statements must run under the REAL D1 statement limits, not the sqlite3 CLI's laxer ones. D1 allows at most 5 SELECT terms in one compound
// statement and 100 bound parameters per statement (https://developers.cloudflare.com/d1/platform/limits/). The grouped fill UPDATE and the settled-check count used `SELECT ? UNION ALL SELECT ? ...` rowsets of up to
// 18 and 30 terms: the provider refused the 50-fill mutation (HTTP 400, code 7500). This file runs the whole fill / settled / conflict lifecycle through a stand-in that enforces both limits, at the widths around every
// grouping boundary, and checks the generated statements themselves.
import assert from 'node:assert/strict';
import {migratedD1,switchEventsToD1} from './event-authority-lib.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';

const AT='2026-12-05T10:00:00.000Z';
const FILL=i=>({rating:3+(i%3)*0.5,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']});
const body=(removed,fills,{id='slot-limits',conflict=-1}={})=>({id,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:[
 ...Array.from({length:20},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:`add-${i}`,title:`Новый ${i}`,year:2001,tmdb:String(500000+i)})),
 ...Array.from({length:removed},(_,i)=>({role:'removed',ord:i,sourceKind:'letterboxd',sourceRef:`gone-${i}`,title:`Ушёл ${i}`,year:1990,...(i<fills?(i===conflict?{...FILL(i),rating:1}:FILL(i)):{})}))],sources:[]});
const world=()=>{const file=migratedD1();switchEventsToD1(file);const options={maxBinds:100,compoundSelect:5};const seen=[];return {file,seen,env:{DB:d1Standin(file,{...options,onBatch:async items=>{for(const item of items)seen.push(item.text);}})}};};
const filled=(file,id)=>Number(sql(file,`SELECT COUNT(*) AS n FROM event_ref WHERE event_id='${id}' AND role='removed' AND rating IS NOT NULL`)[0].n);
const rev=(file,id)=>Number(sql(file,`SELECT rev FROM event_record WHERE id='${id}'`)[0].rev);

// the rowset builder: one multi-row VALUES list, never a compound SELECT, exact variable count
{
 for(const n of [1,5,6,18,19,30,31,50]){
  const text=Store.valuesRowset(['a','b','c'],n);
  assert.equal((text.match(/\?/g)||[]).length,3*n);
  assert.ok(!/UNION/i.test(text),'no compound SELECT');
  assert.ok(/^\(SELECT column1 AS a, column2 AS b, column3 AS c FROM \(VALUES /.test(text));
 }
}
// every width around the grouping boundaries (1/5/6/18/19/30/31) and the widths the E2.2 measurement uses (50/200/450)
for(const n of [1,5,6,17,18,19,30,31,36,50,200,450]){
 const w=world();
 assert.equal((await Store.publishEvent(w.env,body(450,0))).outcome,'published',`seed ${n}`);
 w.seen.length=0;
 const mutated=await Store.publishEvent(w.env,body(450,n));
 assert.equal(mutated.outcome,'mutated',`${n} fills`);
 assert.equal(rev(w.file,'slot-limits'),1,'one atomic revision');
 assert.equal(filled(w.file,'slot-limits'),n,`${n} fills written`);
 for(const text of w.seen)assert.ok(!/UNION/i.test(text),'no compound SELECT is generated');
 // a stale body carrying a subset of the stored fills is settled with grouped exact-count assertions
 if(n>=2){
  w.seen.length=0;
  const settled=await Store.publishEvent(w.env,body(450,Math.ceil(n/2)));
  assert.equal(settled.outcome,'settled',`${n}: subset settled`);
  assert.equal(rev(w.file,'slot-limits'),1);
  for(const text of w.seen)assert.ok(!/UNION/i.test(text));
 }
 assert.equal((await Store.publishEvent(w.env,body(450,n))).outcome,'replayed');
}
// the exact failing shape of the second attempt: a STAGED Event (1001 references, above INLINE_MAX_REFS) mutated by 50 fills, then a multi-group rollback proof, all under the 5-term / 100-parameter limits
{
 const REMOVED=450,ADDED=551;
 const wide=(fills,id='slot-staged')=>({id,type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:[
  ...Array.from({length:ADDED},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:`add-${i}`,title:`Новый ${i}`,year:2001,tmdb:String(600000+i)})),
  ...Array.from({length:REMOVED},(_,i)=>({role:'removed',ord:i,sourceKind:'letterboxd',sourceRef:`gone-${i}`,title:`Ушёл ${i}`,year:1990,...(i<fills?FILL(i):{})}))],sources:[]});
 const digest=(file,id)=>sql(file,`SELECT rev_digest AS d FROM event_record WHERE id='${id}'`)[0].d;
 const stageRows=(file,id)=>Number(sql(file,`SELECT COUNT(*) AS n FROM event_stage WHERE event_id='${id}'`)[0].n);
 assert.equal(wide(0).refs.length,1001,'the fixture is a genuine 1001-reference Event');
 const w=world();
 assert.equal((await Store.publishEvent(w.env,wide(0))).outcome,'published');
 assert.ok(stageRows(w.file,'slot-staged')>=1,'the Event went through the exceptional sealed-generation staging');
 const d0=digest(w.file,'slot-staged');
 const mutated=await Store.publishEvent(w.env,wide(50));
 assert.equal(mutated.outcome,'mutated');assert.equal(mutated.rev,1);
 assert.equal(filled(w.file,'slot-staged'),50);
 assert.notEqual(digest(w.file,'slot-staged'),d0,'the revision digest moved with the mutation');
 const d1=digest(w.file,'slot-staged');
 assert.equal((await Store.publishEvent(w.env,wide(50))).outcome,'replayed');
 assert.equal(digest(w.file,'slot-staged'),d1,'a replay moves nothing');
 assert.equal(rev(w.file,'slot-staged'),1);
}
// multi-group rollback under the same limits: 50 fills are three statements of 18/18/14; a deliberately failing checked witness aborts the WHOLE batch (no fill, no revision, no digest, no owner mark), and a retry succeeds
{
 const REMOVED=450,ADDED=551;
 const wide=fills=>({id:'slot-rollback',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:[
  ...Array.from({length:ADDED},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:`add-${i}`,title:`Новый ${i}`,year:2001,tmdb:String(700000+i)})),
  ...Array.from({length:REMOVED},(_,i)=>({role:'removed',ord:i,sourceKind:'letterboxd',sourceRef:`gone-${i}`,title:`Ушёл ${i}`,year:1990,...(i<fills?FILL(i):{})}))],sources:[]});
 const w=world();
 sqliteSync(['-bail',w.file],{input:"CREATE TABLE owner (id TEXT PRIMARY KEY, state TEXT NOT NULL); INSERT INTO owner VALUES ('m','pending');",encoding:'utf8'});
 const mark=()=>({statement:w.env.DB.prepare("UPDATE owner SET state='done' WHERE id='m' AND state='pending'").bind(),changes:1});
 const wrong=()=>({statement:w.env.DB.prepare("UPDATE owner SET state='done' WHERE id='nope'").bind(),changes:1});
 const state=()=>sql(w.file,"SELECT state FROM owner")[0].state;
 assert.equal((await Store.publishEvent(w.env,wide(0))).outcome,'published');
 const digest0=sql(w.file,"SELECT rev_digest AS d FROM event_record WHERE id='slot-rollback'")[0].d;
 const set=await Store.stageEvent(w.env,wide(50));
 const bad=await Store.planStagedFinalization(w.env,wide(50),{witness:[wrong()],head:set.head,attempt:set.attempt});
 const fillStatements=bad.statements.filter(item=>/^UPDATE event_ref SET rating=/.test(item.text));
 assert.equal(fillStatements.length,3,'50 fills are three grouped statements');
 await assert.rejects(()=>w.env.DB.batch(bad.statements),error=>{assert.match(String(error.message),/event_witness_unmatched/);return true;});
 assert.equal(filled(w.file,'slot-rollback'),0,'no earlier fill survived');
 assert.equal(rev(w.file,'slot-rollback'),0);
 assert.equal(sql(w.file,"SELECT rev_digest AS d FROM event_record WHERE id='slot-rollback'")[0].d,digest0,'the digest did not move');
 assert.equal(state(),'pending','the witness mark did not apply');
 // offline retry with the correct witness: the same plan shape succeeds
 const retry=await Store.planStagedFinalization(w.env,wide(50),{witness:[mark()],head:set.head,attempt:set.attempt});
 await w.env.DB.batch(retry.statements);
 assert.equal(filled(w.file,'slot-rollback'),50);assert.equal(rev(w.file,'slot-rollback'),1);assert.equal(state(),'done','the retry applied the fills, the revision and the witness together');
}
// a conflicting partial fill is refused by the plan (watchlistPlan, typed `event_identity_conflict`) before any batch runs, so it proves no rollback; the rollback proof is the block above: nothing changes
{
 const w=world();
 assert.equal((await Store.publishEvent(w.env,body(450,0))).outcome,'published');
 assert.equal((await Store.publishEvent(w.env,body(450,20))).outcome,'mutated');
 const before=rev(w.file,'slot-limits');
 const error=await Store.publishEvent(w.env,body(450,50,{conflict:10})).then(()=>null,e=>e);
 assert.equal(error&&error.code,'event_identity_conflict','a conflicting fill is refused by the plan with its typed code');
 assert.equal(rev(w.file,'slot-limits'),before,'no revision moved');
 assert.equal(filled(w.file,'slot-limits'),20,'nothing partially written');
}
console.log('event-d1-statement-limits: ok');
