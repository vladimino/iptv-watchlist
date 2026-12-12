// AIR-720 review P1.3a: the TEMPORARY Events write-admission control (staged carrier migrations/staged/event-write-admission.sql), kept apart from the two-mode routing marker. Offline scratch sqlite.
// Proves: reads and routing are untouched while writes are closed; every D1 Event write aborts WHOLE at commit (atomic with the batch, so a write that passed its precheck before the closure cannot land after it);
// the legacy precheck refuses; the history import's final pass stays allowed; reopening restores everything; an uninstalled control is no control.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Authority from '../src/event-authority.js';
import * as Store from '../src/event-record-store.js';
import * as Reader from '../src/event-record-reader.js';

const CARRIER=fs.readFileSync(new URL('../migrations/staged/event-write-admission.sql',import.meta.url),'utf8');
const install=file=>{const r=sqliteSync(['-bail',file],{input:CARRIER,encoding:'utf8',maxBuffer:1<<24});assert.equal(r.status,0,r.stderr);};
const setClosed=(file,closed)=>sql(file,`UPDATE event_write_admission SET closed=${closed},changed_at='2026-12-12T10:00:00.000Z',reason='c2' WHERE id=1`);
const world=({route='d1',carrier=true}={})=>{const file=migrated();if(route==='d1')switchEventsToD1(file);if(carrier)install(file);return {file,env:{DB:d1Standin(file)}};};
const count=(file,table)=>Number(sql(file,`SELECT count(*) AS n FROM ${table}`)[0].n);
const event=(id='e1')=>({id,type:'epg',occurredAt:'2026-12-12T09:00:00.000Z',details:{films:2},refs:[],sources:[]});
const fails=async(promise,pattern)=>{try{await promise;}catch(error){assert.match(String(error?.code||error?.message),pattern);return;}assert.fail('expected a refusal');};

// 1. the carrier is inert until closed: probe sees it installed and open, nothing else changes
{
 const w=world();
 const authority=await Authority.readEventAuthority(w.env);
 assert.deepEqual(authority.admission,{installed:true,closed:false});
 assert.equal(Authority.eventRoute(authority),'d1');
 assert.equal((await Store.publishEvent(w.env,event())).outcome,'published');
}
// 2. closed: D1 writes abort whole, with nothing written; READS and ROUTING are untouched
{
 const w=world();
 await Store.publishEvent(w.env,event('seen'));
 setClosed(w.file,1);
 const authority=await Authority.readEventAuthority(w.env);
 assert.deepEqual(authority.admission,{installed:true,closed:true});
 assert.equal(Authority.eventRoute(authority),'d1','the route is not an admission state');
 assert.equal((await Authority.requireD1Route(w.env)).mode,'d1','readers still pass');
 assert.ok(await Store.readEvent(w.env,'seen'),'a visible Event is still read');
 await fails(Store.publishEvent(w.env,event('late')),/event_authority_stale|event_authority_fence|event_authority_assert_ok/);
 assert.equal(count(w.file,'event_record'),1,'the refused write left nothing');
 // reversible: reopen and the same write lands
 setClosed(w.file,0);
 assert.equal((await Store.publishEvent(w.env,event('late'))).outcome,'published');
}
// 3. the race that matters: a write that PASSED its authority read while open, and commits after the closure, aborts (atomic with the batch, no precheck window)
{
 const w=world();
 const realBatch=w.env.DB.batch.bind(w.env.DB);let closedOnce=false;
 w.env.DB=new Proxy(w.env.DB,{get(target,key){
  if(key==='batch')return async list=>{if(!closedOnce){closedOnce=true;setClosed(w.file,1);}return realBatch(list);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;
 }});
 await fails(Store.publishEvent(w.env,event('racer')),/event_authority_stale|event_authority_fence|event_authority_assert_ok/);
 assert.equal(count(w.file,'event_record'),0,'the pre-closure invocation cannot land after the closure');
}
// 4. the legacy route: the precheck refuses while closed, the marker stays `r2`, and the archive/import fence is NOT closed by it
{
 const w=world({route:'r2'});
 const open=await Authority.guardLegacyEventWrite(w.env);assert.equal(Authority.eventRoute(open),'legacy');
 setClosed(w.file,1);
 await fails(Authority.guardLegacyEventWrite(w.env),/event_write_closed/);
 const authority=await Authority.readEventAuthority(w.env);
 assert.equal(Authority.eventRoute(authority),'legacy','routing unchanged: the legacy feed keeps serving');
 // a legacy-fenced D1 batch is refused at commit; the import's final pass (allowClosed) is not
 const statement=env=>env.DB.prepare('SELECT 1 AS one').bind();
 await fails(w.env.DB.batch([Authority.fenceStatement(w.env,Authority.legacyBatchCondition(authority)),statement(w.env)]),/event_authority_assert_ok|event_authority_fence|CHECK constraint failed/);
 await w.env.DB.batch([Authority.fenceStatement(w.env,Authority.legacyBatchCondition(authority,{allowClosed:true})),statement(w.env)]);
 const archive={authority,legacyKey:'events/items/2026-12-12T09:00:00.000Z-arch.json',etag:'e',uploadedAt:'2026-12-12T09:00:00.000Z'};
 const out=await Store.publishEvent(w.env,event('arch'),{archive});
 assert.ok(out,'the archive admission of the final pass runs while writes are closed');
 assert.equal(count(w.file,'event_record'),1);
}
// 5. not installed = no control (the code probes it per write); the carrier cannot be deleted or duplicated
{
 const w=world({carrier:false});
 assert.deepEqual((await Authority.readEventAuthority(w.env)).admission,{installed:false,closed:false});
 assert.equal((await Store.publishEvent(w.env,event())).outcome,'published');
 const c=world();
 assert.throws(()=>sql(c.file,'DELETE FROM event_write_admission'),/event_write_admission_keep/);
 assert.throws(()=>sql(c.file,"INSERT INTO event_write_admission (id,closed,changed_at) VALUES (2,1,'x')"),/event_write_admission_no_second|CHECK/);
 assert.throws(()=>sql(c.file,'UPDATE event_write_admission SET closed=2'),/CHECK/);
}
// 6. an unreadable control is never "open": an invalid row fails the authority read closed
{
 const w=world();
 sql(w.file,'DROP TRIGGER event_write_admission_keep');sql(w.file,'DELETE FROM event_write_admission');
 await fails(Authority.readEventAuthority(w.env),/event_authority_unavailable/);
}
console.log('event-write-admission: ok');
