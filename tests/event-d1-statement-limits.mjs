// AIR-720 (second E2.2 attempt, 15 Dec 2026): the Event lifecycle statements must run under the REAL D1 statement limits, not the sqlite3 CLI's laxer ones. D1 allows at most 5 SELECT terms in one compound
// statement and 100 bound parameters per statement (https://developers.cloudflare.com/d1/platform/limits/). The grouped fill UPDATE and the settled-check count used `SELECT ? UNION ALL SELECT ? ...` rowsets of up to
// 18 and 30 terms: the provider refused the 50-fill mutation (HTTP 400, code 7500). This file runs the whole fill / settled / conflict lifecycle through a stand-in that enforces both limits, at the widths around every
// grouping boundary, and checks the generated statements themselves.
import assert from 'node:assert/strict';
import {migratedD1,switchEventsToD1} from './event-authority-lib.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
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
// the exact failing shape of the second attempt: 50 fills, Events of 1001 refs go through the staged path of the same plan
{
 const w=world();
 assert.equal((await Store.publishEvent(w.env,body(450,0))).outcome,'published');
 const mutated=await Store.publishEvent(w.env,body(450,50));
 assert.equal(mutated.outcome,'mutated');assert.equal(filled(w.file,'slot-limits'),50);
}
// a fill whose stored value differs (partial conflicting fill) aborts the whole batch: nothing changes
{
 const w=world();
 assert.equal((await Store.publishEvent(w.env,body(450,0))).outcome,'published');
 assert.equal((await Store.publishEvent(w.env,body(450,20))).outcome,'mutated');
 const before=rev(w.file,'slot-limits');
 const error=await Store.publishEvent(w.env,body(450,50,{conflict:10})).then(()=>null,e=>e);
 assert.ok(error,'a conflicting fill is refused');
 assert.equal(rev(w.file,'slot-limits'),before,'no revision moved');
 assert.equal(filled(w.file,'slot-limits'),20,'nothing partially written');
}
console.log('event-d1-statement-limits: ok');
