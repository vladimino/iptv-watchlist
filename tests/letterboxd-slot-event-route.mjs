import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 / ADR 0240 decision 8: the Letterboxd slot close and its drainer take their route from the ONE Events authority marker (real migrations, real publisher, real closeSlot and
// deliverEvents), with no caller-supplied port. r2 = legacy carriers; d1 = the shared publisher; an unreadable marker delivers nothing; the legacy batch cannot commit after the switch.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import * as Sync from '../src/letterboxd-sync.js';

const KEY='2026-12-05T1030';
const NOW=Date.parse('2026-12-05T17:30:00.000Z');
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
function world({d1=false}={}){
 const file=migrated(Infinity);
 if(d1)switchEventsToD1(file);
 sql(file,"INSERT INTO letterboxd_sync_mode (id,mode,epoch,changed_at,revision,write_id) VALUES (1,'cloudflare',1,'2026-12-05T00:00:00.000Z',1,'m0')");
 sql(file,`INSERT INTO letterboxd_slot (slot_key,due_at,series,epoch,status,phase,budget_consecutive,budget_total,updated_at,revision,write_id,started_at) VALUES ('${KEY}','2026-12-05T18:00:00.000Z',0,1,'running','closing',0,0,'2026-12-05T17:00:00.000Z',1,'w0','2026-12-05T17:00:00.000Z')`);
 return {file,env:{DB:d1Standin(file)}};
}
const film=(n,extra={})=>({id:'f'+n,title:'Фильм '+n,year:2000+(n%20),...extra});
const WATCHLIST=(over={})=>({outcome:'committed',at:'2026-12-05T17:20:00.000Z',snapshotVersion:7,lastSuccessAt:'2026-12-05T17:20:00.000Z',total:300,
 added:[film(1,{tmdb:'11'}),film(2)],removed:[film(3,{rating:4.5,ratingObservedAt:'2026-12-01T10:00:00.000Z',explainedBy:['watched']}),film(4)],addedCount:2,removedCount:2,...over});
const RATINGS=(over={})=>({outcome:'finished',at:'2026-12-05T17:10:00.000Z',counts:{diaryPages:1},
 event:{runId:'run-1',trigger:'letterboxd_sync',state:'finished',cause:null,coverage:{films:10},diary:{pages:1,rows:2,added:0,updated:0,written:0,unchanged:2,skipped:0,conflicts:0},removal:{pending:0,checked:0,rated:0,resolved:0},details:{note:'ok'}},...over});
const close=(env,slot)=>Sync.closeSlot(env,slot,{status:'finished',ratings:RATINGS(),watchlist:WATCHLIST(),reconciliation:'done',epoch:1,now:NOW});
const code=async p=>{try{await p;return null;}catch(e){return e.code||e.message;}};

// r2: legacy pending carriers, no D1 Event, and the drainer puts to R2 (no bucket here -> the row stays pending, nothing in D1)
{
 const {file,env}=world();
 const r=await close(env,await Sync.readSlot(env,KEY));
 assert.equal(r.closed,true);
 assert.equal(count(file,'letterboxd_slot_event',"status='pending'"),2,'r2: two pending carriers');
 assert.equal(count(file,'event_record'),0,'r2: no D1 Event');
 const d=await Sync.deliverEvents(env,{now:NOW});
 assert.equal(count(file,'event_record'),0,'r2: the drainer never writes D1');
 assert.equal(d.delivered,0);
}
// d1: the same call, no port, publishes both Events in the close batch
{
 const {file,env}=world({d1:true});
 const r=await close(env,await Sync.readSlot(env,KEY));
 assert.equal(r.closed,true);
 assert.equal(count(file,'event_record'),2,'d1: both Events through the shared publisher');
 assert.equal(count(file,'letterboxd_slot_event',"status='delivered'"),2);
}
// d1: a carrier left pending from before the switch is published by the drainer, once, and acknowledged
{
 const {file,env}=world();
 await close(env,await Sync.readSlot(env,KEY));
 switchEventsToD1(file);
 const d=await Sync.deliverEvents(env,{now:NOW});
 assert.equal(d.delivered,2);
 assert.equal(count(file,'event_record'),2);
 assert.equal(count(file,'letterboxd_slot_event',"status='pending'"),0);
 const again=await Sync.deliverEvents(env,{now:NOW});
 assert.equal(again.delivered,0);assert.equal(count(file,'event_record'),2,'no second Event');
}
// unreadable marker: the close is refused and the drainer delivers nothing, never a legacy default
{
 const {file,env}=world();
 await close(env,await Sync.readSlot(env,KEY));
 sql(file,'DROP TRIGGER event_authority_keep');
 sql(file,'DROP TRIGGER event_authority_chain');
 const d=await Sync.deliverEvents(env,{now:NOW});
 assert.equal(d.delivered,0);assert.equal(d.skipped,'authority_unavailable');
 const w=world();
 sql(w.file,'DROP TRIGGER event_authority_keep');
 assert.equal(await code(close(w.env,await Sync.readSlot(w.env,KEY))),'event_authority_unavailable');
 assert.equal(count(w.file,'letterboxd_slot_event'),0,'nothing committed');
}
console.log('letterboxd slot event route: ok');
