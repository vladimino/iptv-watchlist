import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 S-started (G6): every Started variant against a REAL D1 stand-in (real migrations, real publisher, real Started store) with the Events write-admission carrier CLOSED
// and started_authority = d1/open. Pins what the delivered code really does, not what a plan hopes: a first-ever mark commits its row before its Event is refused (owed witness),
// a transition whose earlier witness is not yet delivered is refused BEFORE any commit, and a repeat repairs the owed witness only after the carrier is reopened.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {installCarrier} from './support/event-carrier.mjs';
import * as StartedD1 from '../src/started-d1.js';
import * as Adapter from '../src/started-events-d1.js';

const AT=n=>new Date(Date.parse('2026-12-09T10:00:00.000Z')+n*1000).toISOString();
let uuid=0;
const ev=(type,n)=>({id:'00000000-0000-4000-8000-'+String(++uuid).padStart(12,'0'),type,at:AT(n),film:{id:'tmdb_11',title:'Один',year:1999,tmdb:'11'}});
const markOf=event=>({id:'tmdb_11',started:event.type==='started',startedAt:event.type==='started'?event.at:null,lastEvent:event});
const count=(file,table)=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table}`)[0].n);
const setClosed=(file,closed)=>sql(file,`UPDATE event_write_admission SET closed=${closed},changed_at='2026-12-12T10:00:0${closed}.000Z',reason='c2' WHERE id=1`);
const world=()=>{const file=migrated();sql(file,"UPDATE started_authority SET mode='d1', generation=1, writes='open' WHERE id=1");switchEventsToD1(file);const r=installCarrier(file);assert.equal(r.status,0,r.stderr);return {file,env:{DB:d1Standin(file)}};};
const stored=async env=>(await StartedD1.readMark(env,'tmdb_11')).mark;
const legacy={legacyWrite:async()=>assert.fail('the D1 route never calls the legacy writer')};

// 1. a first-ever mark: the Started row commits first, then the new Event is refused: committed:true, retryable, no Event row; the repeat repairs it after the reopening
{
 const w=world();setClosed(w.file,1);
 const first=ev('started',1);
 const result=await Adapter.commitMarkVisible(w.env,{previous:null,mark:markOf(first),...legacy});
 assert.equal(result.ok,false);assert.equal(result.stage,'event');assert.equal(result.committed,true);assert.equal(result.retryable,true);
 assert.equal(count(w.file,'started_mark'),1,'the mark row is durable (gap G6)');assert.equal(count(w.file,'event_record'),0,'no Event while closed');
 const row=await stored(w.env);assert.equal(row.rev,1);assert.equal(row.lastEvent.id,first.id,'the owed witness is the stored lastEvent');
 const still=await Adapter.repeatMark(w.env,row,legacy);
 assert.equal(still.ok,false);assert.equal(still.retryable,true);assert.equal(count(w.file,'event_record'),0,'a repeat under the closed carrier delivers nothing');
 setClosed(w.file,0);
 const repaired=await Adapter.repeatMark(w.env,await stored(w.env),legacy);
 assert.equal(repaired.ok,true);assert.equal(count(w.file,'event_record'),1,'exactly one Event after reopening');
 const again=await Adapter.repeatMark(w.env,await stored(w.env),legacy);
 assert.equal(again.ok,true);assert.equal(count(w.file,'event_record'),1,'the replay is idempotent by the Event id');
}

// 2. a transition whose earlier witness is still owed: refused BEFORE the commit under the closed carrier (nothing changes), then proceeds in order after the reopening
{
 const w=world();setClosed(w.file,1);
 const first=ev('started',1);
 const r1=await Adapter.commitMarkVisible(w.env,{previous:null,mark:markOf(first),...legacy});
 assert.equal(r1.committed,true);
 const previous=await stored(w.env);
 const next=ev('unstarted',2);
 const r2=await Adapter.commitMarkVisible(w.env,{previous,mark:markOf(next),...legacy});
 assert.equal(r2.ok,false);assert.equal(r2.stage,'previous');assert.equal(r2.retryable,true);assert.equal(r2.committed,undefined,'nothing was committed');
 const unchanged=await stored(w.env);assert.equal(unchanged.rev,1);assert.equal(unchanged.lastEvent.id,first.id);assert.equal(unchanged.started,true);
 assert.equal(count(w.file,'event_record'),0);
 setClosed(w.file,0);
 const r3=await Adapter.commitMarkVisible(w.env,{previous:await stored(w.env),mark:markOf(next),...legacy});
 assert.equal(r3.ok,true);
 const after=await stored(w.env);assert.equal(after.rev,2);assert.equal(after.lastEvent.id,next.id);assert.equal(after.started,false);
 assert.equal(count(w.file,'event_record'),2,'the earlier witness then the new one, each exactly once');
}

// 3. the earlier witness is already delivered and the carrier closes afterwards: even its idempotent re-acknowledgement is refused (stage previous, event_authority_stale, retryable),
//    so NOTHING is committed and the stored mark is unchanged; after the reopening the transition proceeds and each revision has exactly one Event
{
 const w=world();
 const first=ev('started',1);
 assert.equal((await Adapter.commitMarkVisible(w.env,{previous:null,mark:markOf(first),...legacy})).ok,true);
 setClosed(w.file,1);
 const previous=await stored(w.env);const next=ev('unstarted',2);
 const r=await Adapter.commitMarkVisible(w.env,{previous,mark:markOf(next),...legacy});
 assert.deepEqual({ok:r.ok,stage:r.stage,reason:r.reason,retryable:r.retryable},{ok:false,stage:'previous',reason:'event_authority_stale',retryable:true});
 const unchanged=await stored(w.env);assert.equal(unchanged.rev,1);assert.equal(unchanged.lastEvent.id,first.id);assert.equal(unchanged.started,true);
 assert.equal(count(w.file,'event_record'),1,'no new Event row while closed');
 setClosed(w.file,0);
 assert.equal((await Adapter.commitMarkVisible(w.env,{previous:await stored(w.env),mark:markOf(next),...legacy})).ok,true);
 const final=await stored(w.env);assert.equal(final.rev,2);assert.equal(count(w.file,'event_record'),2,'one Event per committed mark revision');
}
console.log('started closed carrier d1: first-ever commits then owes, earlier-owed refuses before commit, repeat repairs only after reopening, replay idempotent');
