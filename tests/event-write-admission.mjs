import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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
import {installCarrier} from './support/event-carrier.mjs';

const CARRIER=fs.readFileSync(new URL('../migrations/staged/event-write-admission.sql',import.meta.url),'utf8');
const install=file=>{const r=installCarrier(file);assert.equal(r.status,0,r.stderr);};
const setClosed=(file,closed)=>sql(file,`UPDATE event_write_admission SET closed=${closed},changed_at='2026-12-12T10:00:00.000Z',reason='c2' WHERE id=1`);
// a world without the carrier is the chain below 0082 (the provisional number of the numbered carrier): from 0082 on the carrier is part of the chain
const world=({route='d1',carrier=true}={})=>{const file=migrated(carrier?Infinity:81);if(route==='d1')switchEventsToD1(file);if(carrier)install(file);return {file,env:{DB:d1Standin(file)}};};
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
// 7. the IN-FLIGHT bracket (temporary; the positive drain proof of the legacy R2 effects)
{
 const w=world({route:'r2'});
 const inflight=()=>sql(w.file,'SELECT token,writer FROM event_write_inflight');
 // 7a. registered for the whole effect, released after it settles
 let during=null;
 const out=await Authority.withLegacyEventWrite(w.env,'journal',async()=>{during=inflight();return 'put';});
 assert.equal(out,'put');assert.equal(during.length,1,'the effect runs inside a registration');assert.equal(during[0].writer,'journal');assert.equal(inflight().length,0,'released after the effect');
 // 7a'. the registration asserts the marker itself (r2 at the generation read) as well as closed=0: a marker that moves between the precheck and the registration refuses the writer and never runs its effect
 {
  const race=world({route:'r2'});
  let flipped=false;
  const real=race.env.DB;
  const db=new Proxy(real,{get(target,key){
   if(key==='batch')return async list=>{if(!flipped){flipped=true;switchEventsToD1(race.file);}return target.batch(list);};
   const value=target[key];return typeof value==='function'?value.bind(target):value;
  }});
  let ran=false;
  await fails(Authority.withLegacyEventWrite({DB:db},'journal',async()=>{ran=true;}),/event_write_closed|event_authority_stale|event_authority_fence|event_authority_assert_ok|event_write_unavailable/);
  assert.equal(ran,false,'the effect never started');
  assert.equal(count(race.file,'event_write_inflight'),0,'no registration survives the refused writer');
 }
 // 7b. close while an effect is in flight: the in-flight one is COUNTED and not drained; new registrations are refused and never run
 let release;const gate=new Promise(resolve=>{release=resolve;});
 const running=Authority.withLegacyEventWrite(w.env,'producer',()=>gate);
 await new Promise(resolve=>setTimeout(resolve,20));
 setClosed(w.file,1);
 let ran=false;
 await fails(Authority.withLegacyEventWrite(w.env,'late',async()=>{ran=true;}),/event_write_closed/);
 assert.equal(ran,false,'a registration after the close never reaches its effect');
 let proof=await Authority.legacyEventWritesDrained(w.env);
 assert.equal(proof.closed,true);assert.equal(proof.drained,false,'closed is not drained while a registration is unresolved');assert.deepEqual(proof.unresolved.map(r=>r.writer),['producer']);
 release('done');assert.equal(await running,'done');
 proof=await Authority.legacyEventWritesDrained(w.env);assert.equal(proof.drained,true,'closed and zero unresolved registrations');
 // 7c. two concurrent pre-close admissions: drained only after BOTH settle
 setClosed(w.file,0);
 const gates=[0,1].map(()=>{let r;const p=new Promise(resolve=>{r=resolve;});return {p,r};});
 const both=gates.map((g,i)=>Authority.withLegacyEventWrite(w.env,'w'+i,()=>g.p));
 await new Promise(resolve=>setTimeout(resolve,20));setClosed(w.file,1);
 gates[0].r();await both[0];
 assert.equal((await Authority.legacyEventWritesDrained(w.env)).unresolved.length,1);assert.equal((await Authority.legacyEventWritesDrained(w.env)).drained,false);
 gates[1].r();await both[1];assert.equal((await Authority.legacyEventWritesDrained(w.env)).drained,true);
 // 7d. an effect of UNKNOWN outcome (it threw) leaves its token: no timer releases it; the switch stays stopped until the owner disposes it
 setClosed(w.file,0);
 await fails(Authority.withLegacyEventWrite(w.env,'crash',async()=>{throw new Error('r2 put timed out');}),/timed out/);
 await new Promise(resolve=>setTimeout(resolve,50));
 setClosed(w.file,1);
 const stuck=await Authority.legacyEventWritesDrained(w.env);assert.equal(stuck.drained,false);assert.equal(stuck.unresolved[0].writer,'crash');
 // a refusal raised before any put is a KNOWN no-effect and releases
 setClosed(w.file,0);sql(w.file,'DELETE FROM event_write_inflight');
 await fails(Authority.withLegacyEventWrite(w.env,'pre',async()=>{throw Object.assign(new Error('refused before the put'),{noEffect:true});}),/refused/);
 assert.equal(inflight().length,0);
 // 7e. abort/reopen: reopening admits again; reads and routing were never touched
 setClosed(w.file,1);setClosed(w.file,0);
 assert.equal(await Authority.withLegacyEventWrite(w.env,'again',async()=>'ok'),'ok');
 assert.equal(Authority.eventRoute(await Authority.readEventAuthority(w.env)),'legacy');
 // 7f. not installed: no registration, the effect just runs behind the marker precheck
 const bare=world({route:'r2',carrier:false});
 assert.equal(await Authority.withLegacyEventWrite(bare.env,'x',async()=>'ran'),'ran');
 assert.equal((await Authority.legacyEventWritesDrained(bare.env)).drained,false,'no control installed is never a drain proof');
 // 7g. the d1 route refuses a legacy effect before registering anything
 const d1=world();await fails(Authority.withLegacyEventWrite(d1.env,'x',async()=>'no'),/event_authority_d1/);
 assert.equal(count(d1.file,'event_write_inflight'),0);
}
// 8. seam audit: no legacy writer takes the bare precheck any more (a precheck alone is not covered by the drain proof); every one goes through the in-flight bracket
{
 const offenders=fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='event-authority.js')
  .filter(name=>/guardLegacyEventWrite\s*\(|guardLegacyJournalWrite\s*\(/.test(fs.readFileSync('src/'+name,'utf8').replace(/\/\/[^\n]*/g,'')))
  .filter(name=>!(name==='worker.js'));
 assert.deepEqual(offenders,[],'only the shared seam may call the bare precheck');
 const worker=fs.readFileSync('src/worker.js','utf8');
 const bare=[...worker.matchAll(/guardLegacyJournalWrite\(env\)/g)].length;
 assert.equal(bare,0,'the Worker no longer calls the bare precheck at any journal write');
 for(const name of ['writeEvent','writeDiscoveryEvent','saveJSON'])assert.match(worker,new RegExp('legacyJournalEffect\\(env,[^)]*\\)?.*'+(name==='saveJSON'?'saveJSONUnbracketed':name+'Legacy')),name+' runs in the bracket');
 assert.match(worker,/legacyJournalEffect\(env,'ratings'/);
 for(const file of ['src/canonical-producer-events.js','src/letterboxd-sync.js','src/catalog-poster-weekly.js'])assert.match(fs.readFileSync(file,'utf8'),/withLegacyEventWrite|events\.bracket/,file+' uses the bracket');
 const enrichment=fs.readFileSync('src/enrichment.js','utf8');
 assert.match(enrichment,/legacyJournalEffect\(env,'taste',effect\)/,'the taste-profile pub=2 journal effects use the shared legacy seam');
 assert.match(enrichment,/tasteJournalEffect\(env,\(\)=>commitPublishedPayload\(env,event\)\)/,'the taste-profile pub=2 commit runs inside the bracket');
 assert.match(enrichment,/tasteJournalEffect\(env,\(\)=>indexPublishedEvent\(env,event\)\)/,'the taste-profile pub=2 index repair runs inside the bracket');
}
console.log('event-write-admission: ok');
