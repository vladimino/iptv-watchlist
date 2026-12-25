// AIR-1146. The `:30` tick of the Letterboxd Sync on the real control schema (sqlite D1 stand-in), with D1 and the Workflow binding failing at one chosen call:
// exactly one bounded `letterboxd_sync_tick` line per tick, a short retry inside the same invocation for storage and platform faults only, never past the slot window,
// and no failure charged when the tick's own claim committed but its create did not happen. No network, no real pause: `sleep` is injected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Sync from '../src/letterboxd-sync.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-lbtick-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const T=s=>Date.parse(s),TICK=T('2026-11-21T09:30:00Z'),SLOT='2026-11-21T1030';
const PASS=['INSERT INTO letterboxd_sync_fence (id, ok) SELECT 1, 1 WHERE true ON CONFLICT (id) DO UPDATE SET ok = excluded.ok',[]];
const GOOD={handover:async()=>({ratingsClosed:true,ratingsDrained:true,legacyFenced:true,watchlistRepository:true,ratingsPhase:true}),handoverGuards:async()=>[PASS],effects:async()=>({drained:true,pending:0,guard:PASS})};
let count=0;

// `faults`: each {when(method, sql, seen) -> bool, times}. A matching call throws D1's network error. `seen` lists the statements of the batches that already ran.
async function world({active=true}={}){
 const file=path.join(root,'t'+(count++)+'.db');
 const run=sql=>{const r=sqliteSync(['-bail',file],{input:sql});if(r.status!==0)throw new Error(r.stderr);};
 run("CREATE TABLE schema_contract(id INTEGER PRIMARY KEY, version INTEGER NOT NULL, note TEXT); INSERT INTO schema_contract VALUES(1,32,'t');");
 run(fs.readFileSync('migrations/0033_letterboxd_sync_control.sql','utf8'));
 run("CREATE TABLE watchlist_authority (id INTEGER PRIMARY KEY, mode TEXT NOT NULL, writes TEXT NOT NULL, generation INTEGER NOT NULL); INSERT INTO watchlist_authority VALUES (1,'epg','open',0);");
 const real=d1Standin(file),faults=[],seen=[];
 const check=(method,sql)=>{for(const fault of faults)if(fault.times>0&&fault.when(method,sql,seen)){fault.times--;throw new Error('D1_ERROR: Network connection lost.');}};
 const wrap=(statement,sql)=>({inner:statement,sql,bind:(...params)=>wrap(statement.bind(...params),sql),
  async first(){check('first',sql);return statement.first();},async all(){check('all',sql);return statement.all();},async run(){check('run',sql);return statement.run();}});
 const db={prepare:sql=>wrap(real.prepare(sql),sql),async batch(statements){const text=statements.map(x=>x.sql||'').join(';');check('batch',text);const out=await real.batch(statements.map(x=>x.inner||x));seen.push(text);return out;},sql:real.sql};
 const instances=new Map(),created=[];
 const wf={instances,created,createFault:null,getFault:null,
  async create({id,params}){const fault=this.createFault?.(id);if(fault==='lost'){instances.set(id,'running');created.push(id);throw new Error('internal error');}if(fault)throw new Error('internal error');if(instances.has(id))throw new Error('instance.already_exists');instances.set(id,'running');created.push(id);return {id,params};},
  async get(id){this.getFault?.(id);if(!instances.has(id))throw new Error('instance.not_found');return {status:async()=>({status:instances.get(id)})};}};
 const env={DB:db,LETTERBOXD_WORKFLOW:wf,BUCKET:{async put(){return {};}}};
 if(active){const at=T('2026-11-21T09:00:00Z');
  assert.equal((await Sync.switchMode(env,{action:'close_admission',target:'cloudflare'},GOOD,at)).closed,true);
  assert.equal((await Sync.switchMode(env,{action:'complete'},GOOD,at)).completed,true);}
 return {env,db,wf,faults};
}
async function tick(env,now=TICK,extra={}){
 const slept=[],lines=[];
 const result=await Sync.ensure(env,{now,clock:()=>0,sleep:async ms=>{slept.push(ms);},log:fields=>lines.push(fields),...extra});
 assert.equal(lines.length,1,'exactly one line per tick');
 assert.ok(!/Network connection|internal error/.test(JSON.stringify(lines[0])),'no error message in the line');
 assert.ok(JSON.stringify(lines[0]).length<600);
 return {result,slept,line:lines[0]};
}
const row=db=>db.sql("SELECT series,status,budget_consecutive AS c,budget_total AS t,cooldown_until AS cool FROM letterboxd_slot WHERE slot_key='"+SLOT+"'")[0];
const reads=sql=>/FROM letterboxd_slot WHERE slot_key/.test(sql);
const claimed=seen=>seen.some(text=>/INSERT INTO letterboxd_slot \(/.test(text));
const fresh={series:0,status:'claimed',c:0,t:0,cool:null};

// 1. A healthy tick: one line, one attempt, no pause.
{
 const w=await world(),r=await tick(w.env);
 assert.equal(r.result.started,true);assert.deepEqual(r.slept,[]);
 assert.deepEqual(r.line,{started:true,reason:'started',stage:'create',slot:SLOT,series:0,attempts:1,faults:[],missed:0,delivered:0,undelivered:0,mirror:null});
}
// 2. One fault at the mode read, the slot read, or the claim batch: the second attempt starts the slot.
for(const [stage,reason,when] of [
 ['mode_read','mode_unreadable',(m,sql)=>/FROM letterboxd_sync_mode WHERE id/.test(sql)],
 ['slot_read','d1_unavailable',(m,sql)=>reads(sql)],
 ['claim','d1_unavailable',(m,sql)=>m==='batch'&&/INSERT INTO letterboxd_slot \(/.test(sql)]]){
 const w=await world();w.faults.push({when,times:1});
 const r=await tick(w.env);
 assert.equal(r.result.started,true,stage+JSON.stringify(r.line));assert.deepEqual(r.slept,[30000],stage);
 assert.deepEqual([r.line.attempts,r.line.faults],[2,[stage+':'+reason]],stage);
 assert.deepEqual(row(w.db),fresh,stage);assert.equal(w.wf.created.length,1,stage);
}
// 3. The partial case: the claim committed and its read back failed. The retry creates the instance of that claim: series 0, no failure charged, whatever `get` says about a missing instance.
{
 const w=await world();w.faults.push({when:(m,sql,seen)=>claimed(seen)&&reads(sql),times:1});
 w.wf.getFault=()=>{throw new Error('anything');};
 const r=await tick(w.env);
 assert.equal(r.result.started,true);assert.deepEqual(r.line.faults,['claim_read:d1_unavailable']);
 assert.deepEqual(w.wf.created,['lbsync_20261121_1030_0']);assert.deepEqual(row(w.db),fresh);
}
// 3b. The read back fails through every attempt: the tick says so, and the next hourly tick recovers the unclosed claim: the binding answers `instance.not_found`, the SAME id is created and the failure counted (AIR-1147).
{
 const w=await world();let down=true;w.faults.push({when:(m,sql,seen)=>down&&claimed(seen)&&reads(sql),times:99});
 const r=await tick(w.env);
 assert.equal(r.result.started,false);assert.deepEqual([r.line.attempts,r.slept],[3,[30000,90000]]);
 assert.deepEqual(r.line.faults,['claim_read:d1_unavailable','slot_read:d1_unavailable','slot_read:d1_unavailable']);
 down=false;
 const next=await tick(w.env,TICK+3600000);assert.equal(next.result.started,true);assert.equal(next.result.series,0);
 assert.deepEqual(w.wf.created,['lbsync_20261121_1030_0']);assert.deepEqual([row(w.db).series,row(w.db).c,row(w.db).t],[0,1,1]);
}
// 4. D1 down for the whole tick: both pauses, one line, nothing thrown, nothing written.
{
 const w=await world();w.faults.push({when:()=>true,times:999});
 const r=await tick(w.env);
 assert.deepEqual([r.line.started,r.line.reason,r.line.stage,r.line.attempts,r.slept],[false,'mode_unreadable','mode_read',3,[30000,90000]]);
 assert.equal(w.db.sql('SELECT COUNT(*) AS n FROM letterboxd_slot')[0].n,0);
}
// 5. `create` fails, or its reply is lost while the status is unreadable: the same id, one instance, no failure charged.
for(const lost of [false,true]){
 const w=await world();let n=0,g=0;
 w.wf.createFault=()=>n++===0?(lost?'lost':'fail'):null;
 if(lost)w.wf.getFault=()=>{if(!g++)throw new Error('platform down');};
 const r=await tick(w.env);
 assert.equal(r.result.started,true,String(lost));assert.equal(r.result.attached,lost);
 assert.deepEqual(r.line.faults,['create:create_uncertain']);
 assert.deepEqual(w.wf.created,['lbsync_20261121_1030_0']);assert.deepEqual(row(w.db),fresh);
}
// 6. A successor series: its row write committed and the read back failed. The retry creates that series; the failure of the dead instance is counted once.
{
 const w=await world();await tick(w.env);
 w.wf.instances.set('lbsync_20261121_1030_0','errored');
 let wrote=false;w.faults.push({when:(m,sql,seen)=>{if(seen.some(t=>/UPDATE letterboxd_slot SET/.test(t))&&reads(sql)&&!wrote){wrote=true;return true;}return false;},times:1});
 const r=await tick(w.env,TICK+3600000);
 assert.equal(r.result.started,true);assert.equal(r.result.series,1);assert.deepEqual(r.line.faults,['recover:d1_unavailable']);
 assert.deepEqual([row(w.db).series,row(w.db).c,row(w.db).t],[1,1,1]);
}
// 7. An unreadable instance status is read again; the answer is then final.
{
 const w=await world();await tick(w.env);
 let g=0;w.wf.getFault=()=>{if(!g++)throw new Error('platform down');};
 const r=await tick(w.env,TICK+3600000);
 assert.equal(r.result.reason,'in_progress');assert.deepEqual([r.line.attempts,r.line.faults],[2,['instance_status:status_unknown']]);
}
// 7b. AIR-1147: workerd answers `instance.not_found` for ANY failed status read, a live instance included. The same id is created again, the live instance answers `already exists`: one instance, no new series.
for(const message of ['instance.not_found','(instance.not_found) Provided Instance ID does not exist']){
 const w=await world();await tick(w.env);
 let g=0;w.wf.getFault=()=>{if(!g++)throw new Error(message);};
 const r=await tick(w.env,TICK+3600000);
 assert.deepEqual([r.result.started,r.result.attached,r.result.series],[true,true,0],message);
 assert.deepEqual(w.wf.created,['lbsync_20261121_1030_0']);assert.deepEqual([row(w.db).series,row(w.db).c],[0,1]);
}
// 7c. AIR-1147: the drain and the canary gate never read a bare `instance.not_found` as absence: a failed status read must not admit another writer or release a canary.
{
 const w=await world();await tick(w.env);
 w.wf.getFault=()=>{throw new Error('instance.not_found');};
 assert.equal((await Sync.switchMode(w.env,{action:'close_admission',target:'external'},GOOD,TICK+60000)).refused,'drain_not_started');
 w.db.sql("UPDATE letterboxd_sync_mode SET mode='switching', target='external', from_mode='cloudflare' RETURNING id");
 const done=await Sync.switchMode(w.env,{action:'complete'},GOOD,TICK+60000);
 assert.deepEqual([done.refused,done.drain],['drain_not_verified','unreadable'],JSON.stringify(done));
 w.db.sql("UPDATE letterboxd_sync_mode SET mode='cloudflare', target=NULL, from_mode=NULL, drain='canary:"+SLOT+"' RETURNING id");
 const mode=await Sync.readMode(w.env);
 const held=await Sync.switchMode(w.env,{action:'canary',slot:'2026-11-21T2230',expectEpoch:mode.epoch,expectRevision:mode.revision},GOOD,T('2026-11-21T16:00:00Z'));
 assert.equal(held.why,'canary_instance_live',JSON.stringify(held));
}
// 8. Deliberate outcomes are never retried, and each is still logged.
{
 const off=await world({active:false});
 const external=await tick(off.env);assert.deepEqual([external.line.reason,external.line.attempts,external.slept],['external',1,[]]);
 const w=await world();await tick(w.env);
 const running=await tick(w.env);assert.deepEqual([running.line.reason,running.slept],['in_progress',[]]);
 for(const [set,reason] of [["drain='canary:2026-12-03T1030'",'canary_hold'],["drain=NULL, quarantine_reason='x', quarantined_at='2026-11-21T09:00:00.000Z'",'quarantined'],["mode='switching', target='external', from_mode='cloudflare'",'switch_in_progress']]){
  w.db.sql('UPDATE letterboxd_sync_mode SET '+set+' RETURNING id');
  const r=await tick(w.env);assert.deepEqual([r.line.reason,r.line.attempts,r.slept],[reason,1,[]]);
 }
}
// 9. No retry crosses the slot window (10:30 Madrid slot ends at 15:30 UTC, deadline margin 5 minutes): none when the first pause does not fit, one when only the first fits.
for(const [at,slept] of [['2026-11-21T15:24:45Z',[]],['2026-11-21T15:23:40Z',[30000]]]){
 const w=await world();w.faults.push({when:()=>true,times:999});
 const r=await tick(w.env,T(at));assert.deepEqual([r.slept,r.line.slot],[slept,SLOT],at);
}
// 9b. A pause that overran the window (the real clock moved) starts nothing more.
{
 const w=await world();w.faults.push({when:(m,sql)=>/FROM letterboxd_sync_mode WHERE id/.test(sql),times:1});
 let clock=0;const r=await tick(w.env,TICK,{clock:()=>clock,sleep:async()=>{clock=7*3600000;}});
 assert.equal(r.line.attempts,1);assert.equal(w.wf.created.length,0);
}
console.log('letterboxd-sync-tick ok');
