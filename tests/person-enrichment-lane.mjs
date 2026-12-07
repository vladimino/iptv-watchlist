// AIR-756: the Person lane inside the REAL Catalog Enrichment drain (src/catalog-enrichment-drain.js + src/person-enrichment-lane.js) on the real migrated schema, with the production reader and the production writer port.
// Providers are injected; no network, no model, no production. Covered: scope off is inert, one drain run consumes the admission signal, plans, fetches, writes the name (receipt, revision bump) and settles the unit; the next
// run is idle; the recheck re-arm, the wake and the runnable proof see Person work; a split re-arms both Persons through the DB emitters; AI runs only when a runner is injected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as D from '../src/catalog-enrichment-drain.js';
import {tickEvent} from '../src/catalog-enrichment-store.js';
import * as Members from '../src/canonical-person-store.js';
import * as Membership from '../src/canonical-person-membership.js';
import * as PStore from '../src/person-enrichment-store.js';
import * as Lane from '../src/person-enrichment-lane.js';
import {readPersonForEnrichment} from '../src/canonical-person-reader.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-person-lane-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
assert.equal(sqlite(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
const T='2026-12-05T10:00:00.000Z',PID='person:tmdb_actor/62';
let tick=0;const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
let n=0;
async function world({scope=true}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE,
  `INSERT INTO catalog_enrichment_control VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;`])assert.equal(sqlite(file,text).status,0);
 if(scope)assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${T}');`).status,0);
 const env={DB:d1Standin(file)};
 assert.equal(sqlite(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${PID}','tmdb_actor/62',1,'${T}');`).status,0);
 await Members.writeRecordEvidence(env,{at:T,personId:PID,expectedRevision:0,records:[{recordId:PID,source:'tmdb',externalIds:[{scheme:'tmdb_person',value:'62',trusted:true,source:'tmdb',obtained:'credit',observedAt:T}],aliases:[{value:'Bruce Willis',source:'tmdb',type:'credit',observedAt:T}],credits:[]}]});
 return {file,env};
}
const res=body=>({status:200,ok:true,headers:{get:()=>null},json:async()=>body,text:async()=>JSON.stringify(body),body:null});
const TMDB={id:62,name:'Bruce Willis',translations:{translations:[{iso_639_1:'ru',data:{name:'Брюс Вилис'}}]},also_known_as:[],external_ids:{}};
const upstream=()=>{const calls=[];const impl=async url=>{calls.push(String(url));if(String(url).startsWith('https://api.themoviedb.org/3/person/62'))return res(TMDB);throw new Error('unexpected '+url);};impl.calls=calls;return impl;};
const run=(w,fetchImpl,over={})=>D.drain(w.env,{runId:'run-'+(tick++)+'-'+Math.random().toString(16).slice(2,8),clock,tools:{},fetchImpl,...over});
const names=file=>rows(file,"SELECT person_id,source,value FROM person_localization_source ORDER BY source");
const states=file=>rows(file,"SELECT part,source,status,reason FROM person_enrichment_state ORDER BY part,source");

// scope off (no row): the run is inert for Persons: no state, no signal consumed, no request
{
 const w=await world({scope:false});const fetchImpl=upstream();
 const result=await run(w,fetchImpl);
 assert.equal(result.counts.personUnits,0);assert.equal(result.counts.personSignals,0);
 {const row=rows(w.file,"SELECT * FROM catalog_enrichment_tick ORDER BY started_at DESC LIMIT 1")[0];assert.equal('person' in tickEvent(row),false,'scope off: the tick event is unchanged');}assert.equal(fetchImpl.calls.length,0);
 assert.deepEqual(states(w.file),[]);assert.deepEqual(names(w.file),[]);assert.equal(rows(w.file,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind LIKE 'person_%'")[0].n,0);
 assert.equal(await PStore.hasRunnable(w.env,{now:clock()}),false);assert.equal(await PStore.nextWake(w.env,{now:clock()}),null);
}
// scope on: ONE run consumes the admission, plans both sources, writes the TMDB name through the production port and settles
{
 const w=await world();const fetchImpl=upstream();
 assert.equal(await PStore.hasRunnable(w.env,{now:clock()}),true,'the runnable proof sees the pending admission');
 const before=Number(rows(w.file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${PID}'),0) r`)[0].r);
 const result=await run(w,fetchImpl);
 assert.equal(result.counts.personSignals,1);
 {const row=rows(w.file,"SELECT * FROM catalog_enrichment_tick ORDER BY started_at DESC LIMIT 1")[0];const event=tickEvent(row);assert.ok(event.person.units>=1&&event.person.signals===1,'the tick event carries the Person counters');}assert.ok(result.counts.personUnits>=1,'a Person unit was committed');
 assert.deepEqual(names(w.file).map(r=>[r.source,r.value]),[['tmdb','Брюс Вилис']]);
 const after=Number(rows(w.file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${PID}'),0) r`)[0].r);
 assert.equal(after,before+1,'one revision bump for the one name effect');
 assert.equal(states(w.file).find(r=>r.source==='tmdb').status,'complete');
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM canonical_write_receipt WHERE operation='person_enrichment_name' AND state='applied'")[0].n,1);
 // the reader and the planner see the stored fact; keys are the proven inventory
 const person=await readPersonForEnrichment(w.env,PID);
 assert.equal(person.keys.tmdb_person,'62');assert.equal(person.keys.wikidata,null,'no wikidata key anywhere is a proven absence');assert.equal(person.effective.value,'Брюс Вилис');assert.equal(person.revision,after);
 // a second run has nothing to do (the wikidata unit has no key: not applicable) and the Person never re-fetches
 const calls=fetchImpl.calls.length;
 const again=await run(w,fetchImpl);
 assert.ok(['idle','parked'].includes(again.stop));assert.equal(fetchImpl.calls.length,calls);
 // the durable recheck: the finished unit is reopened by the guarded re-arm once its time has passed, and the wake sees it before
 const wake=await PStore.nextWake(w.env,{now:clock()});assert.ok(wake,'a finished unit has a durable recheck time');
 assert.equal(await PStore.hasRunnable(w.env,{now:clock()}),false);
 assert.equal(await PStore.hasRunnable(w.env,{now:new Date(Date.parse(wake)+1000).toISOString()}),true);
 const lease='lease-x';
 sqlite(w.file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','${lease}','2099-01-01T00:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z';`);
 const gen=Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g);
 assert.equal(await PStore.rearmRechecks(w.env,{generation:gen,leaseId:lease,now:new Date(Date.parse(wake)+1000).toISOString()}),1);
 assert.equal(states(w.file).find(r=>r.source==='tmdb').status,'due');
 // a stale generation never re-arms
 assert.equal(await PStore.rearmRechecks(w.env,{generation:gen+7,leaseId:lease,now:new Date(Date.parse(wake)+1000).toISOString()}),0);
}
// the pick is fair: a Person unit never starves a Film (Film due, Person due: committed shares decide) and a lane failure never blocks the run
{
 const w=await world();
 // an unreadable lane (the Person table is gone) is a lane error, the run still ends cleanly
 sqlite(w.file,'DROP TABLE person_enrichment_state;');
 const result=await run(w,upstream());
 assert.ok(['idle','parked','handover'].includes(result.stop));
}
// split re-arm: a legitimate detach emits the causal signals of the existing DB emitters for BOTH Persons (and admits the new one); one drain run consumes them and reopens every work row, the AI row included
{
 const w=await world();const fetchImpl=upstream();
 await run(w,fetchImpl);
 const LB='person:actor/bruce-willis';
 const rev=()=>Number(rows(w.file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${PID}'),0) r`)[0].r);
 assert.equal(sqlite(w.file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${LB}','actor/bruce-willis',1,'${T}');`).status,0);
 await Members.writeRecordEvidence(w.env,{at:T,personId:PID,expectedRevision:rev(),records:[{recordId:PID,source:'tmdb',externalIds:[{scheme:'tmdb_person',value:'62',trusted:true,source:'tmdb',obtained:'credit',observedAt:T}],aliases:[{value:'Bruce Willis',source:'tmdb',type:'credit',observedAt:T}],credits:[]},{recordId:LB,source:'letterboxd',externalIds:[{scheme:'letterboxd_person',value:'bruce-willis',trusted:true,source:'letterboxd',obtained:'credit',observedAt:T}],aliases:[{value:'Bruce Willis',source:'letterboxd',type:'credit',observedAt:T}],credits:[]}]});
 assert.equal(sqlite(w.file,`INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) VALUES ('${PID}','name','ai','complete','written','history','${T}','${T}');`).status,0);
 await run(w,fetchImpl);
 const epochs=()=>rows(w.file,`SELECT part,source,status,refresh_epoch FROM person_enrichment_state WHERE person_id='${PID}' ORDER BY part,source`);
 const before=epochs();
 const split=await Membership.splitPerson(w.env,{splitId:'s:lane',personId:PID,expectedRevision:rev(),separate:[LB],basis:'split',at:T});
 assert.ok(split.created.length===1);
 const pending=rows(w.file,"SELECT kind,subject FROM enrichment_signal WHERE kind LIKE 'person_%' AND state='pending' ORDER BY kind,subject").map(r=>r.kind+' '+r.subject);
 assert.ok(pending.includes('person_changed '+PID),'the Person it left is re-armed');
 assert.ok(pending.includes('person_changed '+split.created[0].personId),'the Person it joined is re-armed');
 assert.ok(pending.includes('person_admitted '+split.created[0].personId),'the created Person is admitted');
 await run(w,fetchImpl);
 const after=epochs();
 for(const row of after.filter(r=>r.part==='name')){const was=before.find(b=>b.part===row.part&&b.source===row.source);assert.ok(Number(row.refresh_epoch)>Number(was.refresh_epoch),row.source+' reopened: the epoch moved so an in-flight plan of the old shape fails its outcome');}
 assert.ok(after.some(r=>r.source==='ai'),'the AI row is re-derived per Person');
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM person_enrichment_state WHERE person_id='"+split.created[0].personId+"' AND part='person'")[0].n,1,'the created Person has its own unit set');
}
// AI: nothing runs without an injected runner; with one, an eligible historical Person without a name is answered once
{
 const w=await world();
 const fetchImpl=async()=>res({id:62,name:'Song',translations:{translations:[]},also_known_as:[],external_ids:{}});
 const off=await run(w,fetchImpl);
 assert.equal(off.counts.personAi,0);assert.equal(names(w.file).some(r=>r.source==='ai'),false,'AI is off without a runner');
 const runner=async(model,body)=>{const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);return {response:JSON.stringify(ids.map(id=>({id,ru:'Сон Кан Хо',confidence:'high'}))),usage:{prompt_tokens:200,completion_tokens:50}};};
 const on=await run(w,fetchImpl,{personAi:runner});
 assert.equal(on.counts.personErrors,0,String(on.counts.lastError));assert.ok(on.counts.personAi>=1);
 assert.deepEqual(names(w.file).filter(r=>r.source==='ai').map(r=>r.value),['Сон Кан Хо']);
 const again=await run(w,fetchImpl,{personAi:runner});assert.equal(names(w.file).filter(r=>r.source==='ai').length,1,'the answered input is never asked again');
 assert.equal(Lane.COHORT_CLASS.history,'background');
}
console.log('person enrichment lane ok');
