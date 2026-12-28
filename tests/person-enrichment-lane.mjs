// AIR-756: the Person lane inside the REAL Catalog Enrichment drain (src/catalog-enrichment-drain.js + src/person-enrichment-lane.js) on the real migrated schema, with the production reader and the production writer port.
// Providers are injected; no network, no model, no production. Covered: scope off is inert, one drain run consumes the admission signal, plans, fetches, writes the name (receipt, revision bump) and settles the unit; the next
// run is idle; the recheck re-arm, the wake and the runnable proof see Person work; a split re-arms both Persons through the DB emitters; AI runs only when a runner is injected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as E from '../src/person-enrichment-executor.js';
import * as Members from '../src/canonical-person-store.js';
import * as Membership from '../src/canonical-person-membership.js';
import * as PStore from '../src/person-enrichment-store.js';
import * as Lane from '../src/person-enrichment-lane.js';
import {priorityWork} from '../src/person-enrichment-priority.js';
import {readPersonForEnrichment} from '../src/canonical-person-reader.js';
import * as UpstreamCooldown from '../src/upstream-cooldown.js';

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
  `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;`])assert.equal(sqlite(file,text).status,0);
 if(scope)assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${T}');`).status,0);
 const env={DB:d1Standin(file)};
 assert.equal(sqlite(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${PID}','tmdb_actor/62',1,'${T}');`).status,0);
 await Members.writeRecordEvidence(env,{at:T,personId:PID,expectedRevision:0,records:[{recordId:PID,source:'tmdb',externalIds:[{scheme:'tmdb_person',value:'62',trusted:true,source:'tmdb',obtained:'credit',observedAt:T}],aliases:[{value:'Bruce Willis',source:'tmdb',type:'credit',observedAt:T}],credits:[]}]});
 return {file,env};
}
async function addPerson(w,{id,roleId,tmdb,wikidata=null,credits=[]}){
 assert.equal(sqlite(w.file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${roleId}',1,'${T}');`).status,0);
 const externalIds=[{scheme:'tmdb_person',value:tmdb,trusted:true,source:'tmdb',obtained:'credit',observedAt:T},...(wikidata?[{scheme:'wikidata',value:wikidata,trusted:true,source:'tmdb',obtained:'credit',observedAt:T}]:[])];
 await Members.writeRecordEvidence(w.env,{at:T,personId:id,expectedRevision:0,records:[{recordId:id,source:'tmdb',externalIds,aliases:[{value:'Name '+tmdb,source:'tmdb',type:'credit',observedAt:T}],credits}]});
}
// a Film with Catalog Enrichment work: one `rated` scope, one admission signal (the shape of tests/catalog-enrichment-drain.mjs)
function addFilms(w,ids){
 assert.equal(sqlite(w.file,"INSERT OR IGNORE INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'"+T+"');"+ids.map(id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${id}','rated','',1,'pending','${T}');`).join('')).status,0);
}
const movie=id=>({id,release_date:'1999-03-30',runtime:100,overview:'s'+id,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[{id:id*1000,name:'A',order:0}],crew:[{id:id*1000+1,name:'D',job:'Director'}]}});
const res=body=>({status:200,ok:true,headers:{get:()=>null},json:async()=>body,text:async()=>JSON.stringify(body),body:null});
const TMDB={id:62,name:'Bruce Willis',translations:{translations:[{iso_639_1:'ru',data:{name:'Брюс Вилис'}}]},also_known_as:[],external_ids:{}};
const upstream=()=>{const calls=[];const impl=async url=>{calls.push(String(url));if(String(url).startsWith('https://api.themoviedb.org/3/person/62'))return res(TMDB);throw new Error('unexpected '+url);};impl.calls=calls;return impl;};
// the ticking clock runs through the census window of the publication hold (minutes 08-12), which this file does not test: no hold unless a case injects one
const noHold=async()=>null;
const run=(w,fetchImpl,over={})=>E.drainPerson(w.env,{runId:'run-'+(tick++)+'-'+Math.random().toString(16).slice(2,8),clock,fetchImpl,shouldYield:noHold,budget:{statements:2500,sliceMs:1e9},...over});
const names=file=>rows(file,"SELECT person_id,source,value FROM person_localization_source ORDER BY source");
const states=file=>rows(file,"SELECT part,source,status,reason FROM person_enrichment_state ORDER BY part,source");

// scope off (no row): the run is inert for Persons: no state, no signal consumed, no request
{
 const w=await world({scope:false});const fetchImpl=upstream();
 const result=await run(w,fetchImpl);
 assert.equal(result.counts.personUnits,0);assert.equal(result.counts.personSignals,0);
 assert.equal(result.stop,'scope_off');assert.equal(rows(w.file,'SELECT COUNT(*) n FROM catalog_enrichment_tick')[0].n,0,'scope off: no tick, no Person work');assert.equal(fetchImpl.calls.length,0);
 assert.deepEqual(states(w.file),[]);assert.deepEqual(names(w.file),[]);assert.equal(rows(w.file,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind LIKE 'person_%'")[0].n,0);
}
// scope on: ONE run consumes the admission, plans both sources, writes the TMDB name through the production port and settles
{
 const w=await world();const fetchImpl=upstream();
 const before=Number(rows(w.file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${PID}'),0) r`)[0].r);
 const result=await run(w,fetchImpl);
 assert.equal(result.counts.personSignals,1);
 {const row=rows(w.file,"SELECT * FROM catalog_enrichment_tick ORDER BY started_at DESC LIMIT 1")[0];const stored=JSON.parse(row.counts_json);assert.ok(stored.personUnits>=1&&stored.personSignals===1,'the tick diagnostics carry the Person counters');}assert.ok(result.counts.personUnits>=1,'a Person unit was committed');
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
 // the durable recheck: the finished unit is reopened by the guarded re-arm once its time has passed
 const lease='lease-x';
 sqlite(w.file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('person_enrichment','${lease}','2099-01-01T00:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z';`);
 const gen=Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g);
 // rearm at the name unit's own durable recheck time
 const nameRecheck=rows(w.file,"SELECT recheck_at FROM person_enrichment_state WHERE part='name' AND source='tmdb'")[0].recheck_at;
 assert.ok(nameRecheck,'the finished name unit carries its recheck time');
 assert.equal(await PStore.rearmRechecks(w.env,{generation:gen,leaseId:lease,now:new Date(Date.parse(nameRecheck)+1000).toISOString()}),1);
 assert.equal(states(w.file).find(r=>r.part==='name'&&r.source==='tmdb').status,'due');
 // a stale generation never re-arms
 assert.equal(await PStore.rearmRechecks(w.env,{generation:gen+7,leaseId:lease,now:new Date(Date.parse(nameRecheck)+1000).toISOString()}),0);
}
// a failure of the typed state ends the slice cleanly with a backoff, never a throw
{
 const w=await world();
 // an unreadable lane (the Person table is gone) is a lane error, the run still ends cleanly
 sqlite(w.file,'DROP TABLE person_enrichment_state;');
 const result=await run(w,upstream());
 assert.equal(result.stop,'error_backoff');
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
 sqlite(w.file,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE kind='person_admitted'");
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

// AIR-980: a Person whose only stored name is a demoted dictionary-era row (the retired historical bridge) is no named Person: the production reader gives no stored display, the drain still plans it, the external name is
// written and then wins; the demoted row itself is kept untouched.
{
 const w=await world();
 const demoted=`INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,provenance_json,updated_at) VALUES ('${PID}','localization','provisional','dictionary','Старое словарное имя',NULL,'{"authority":"bridge","demotedFrom":"dictionary"}','${T}')`;
 assert.equal(sqlite(w.file,demoted+';').status,0);
 const before=await readPersonForEnrichment(w.env,PID);
 assert.equal(before.effective,null,'a demoted dictionary row is no stored display');
 const result=await run(w,upstream());
 assert.equal(result.counts.personErrors,0,String(result.counts.lastError));
 assert.ok(names(w.file).some(r=>r.source==='tmdb'&&r.value==='Брюс Вилис'),'the Person is selected and its external name is written');
 const after=await readPersonForEnrichment(w.env,PID);
 assert.equal(after.effective?.value,'Брюс Вилис');
 assert.deepEqual(rows(w.file,`SELECT status,source,value FROM person_dimension WHERE person_id='${PID}' AND dimension='localization'`),[{status:'provisional',source:'dictionary',value:'Старое словарное имя'}],'the demoted row is kept, not rewritten');
}

// AIR-980: a Person that ALREADY finished its enrichment (external lookups terminal, the AI row answered with a final null) and holds only a demoted dictionary-era row. Removing the bridge changes no typed state, so nothing re-runs by itself:
// the AI row stays answered, no lookup is repeated, no name appears. Only the durable external recheck (complete 30 d) reopens the lookups; the answered AI row is never reopened by a recheck.
{
 const w=await world();
 sqlite(w.file,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE kind='person_admitted'");
 const noName=async url=>{if(String(url).startsWith('https://api.themoviedb.org/3/person/62'))return res({id:62,name:'Song',translations:{translations:[]},also_known_as:[],external_ids:{}});throw new Error('unexpected '+url);};
 let asked=0;const nullRunner=async(model,body)=>{asked++;const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);return {response:JSON.stringify(ids.map(id=>({id,ru:null,confidence:'high'}))),usage:{prompt_tokens:100,completion_tokens:20}};};
 await run(w,noName,{personAi:nullRunner});
 // the page taken beside the lookups completed the (short) pass, so the walk rests before it asks
 let pause=PStore.AI_REST_MS;
 await run(w,noName,{personAi:nullRunner,clock:()=>new Date(Date.parse(clock())+pause).toISOString()});
 assert.ok(asked>=1,'the first pass asked the model once');
 // a null of the cheap model is a retry, not a verdict: after the backoff the stronger model is asked and its null is final
 await run(w,noName,{personAi:nullRunner,clock:()=>new Date(Date.parse(T)+3600e3+(tick++)*1000).toISOString()});
 assert.equal(asked,2,'the second ask happens after the backoff');
 const page=async()=>(await Lane.aiPage(w.env,{now:T})).persons.map(person=>person.personId);
 assert.deepEqual(await page(),[],'a final null of the stronger model is not selected again');
 assert.equal(sqlite(w.file,"UPDATE person_enrichment_state SET gaps_json='[\"model_null\",\"attempts:1\"]' WHERE source='ai';").status,0);
 assert.deepEqual(await page(),[PID],'a null refused before the stronger model existed is selected once more');
 assert.equal(sqlite(w.file,"UPDATE person_enrichment_state SET gaps_json='[\"model_null\",\"attempts:2\",\"strong\"]' WHERE source='ai';").status,0);
 const stateOf=()=>states(w.file).map(r=>r.part+':'+r.source+':'+r.status).join(',');
 const terminal=stateOf();
 assert.ok(/name:ai:complete/.test(terminal)&&/name:tmdb:complete/.test(terminal),'external lookups and the AI row are terminal: '+terminal);
 assert.equal(names(w.file).length,0,'no name was found: the Person is still unnamed');
 // the earlier O5 operation left a demoted dictionary-era row; the bridge removal is a code change only
 assert.equal(sqlite(w.file,`INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,provenance_json,updated_at) VALUES ('${PID}','localization','provisional','dictionary','Старое словарное имя',NULL,'{"authority":"bridge","demotedFrom":"dictionary"}','${T}');`).status,0);
 assert.equal((await readPersonForEnrichment(w.env,PID)).effective,null,'with the bridge gone the Person reads as having no stored display');
 // a name now exists upstream and a runner would answer; the next ordinary run still does nothing for this Person
 const nowNamed=async url=>{if(String(url).startsWith('https://api.themoviedb.org/3/person/62'))return res(TMDB);throw new Error('unexpected '+url);};
 const calls=[];const spy=async(url,init)=>{calls.push(String(url));return nowNamed(url,init);};
 const namingRunner=async(model,body)=>{asked++;const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);return {response:JSON.stringify(ids.map(id=>({id,ru:'Сон Кан Хо',confidence:'high'}))),usage:{prompt_tokens:100,completion_tokens:20}};};
 const askedBefore=asked;
 await run(w,spy,{personAi:namingRunner});
 assert.equal(calls.length,0,'STUCK: no lookup is repeated before its recheck time');assert.equal(asked,askedBefore,'STUCK: the answered AI row (answeredDigest equals inputDigest) is not asked again');
 assert.equal(names(w.file).length,0);assert.equal(stateOf(),terminal);
 // after the 30-day external recheck the lookups reopen, the TMDB name is written; the AI row is not reopened by a recheck
 const later=()=>new Date(Date.parse(T)+31*86400e3+(tick++)*1000).toISOString();
 await run(w,spy,{personAi:namingRunner,clock:later});
 assert.ok(calls.length>=1,'the recheck reopens the external lookup');
 assert.ok(names(w.file).some(r=>r.source==='tmdb'&&r.value==='Брюс Вилис'),'the recheck writes the external name');
 assert.equal(asked,askedBefore,'the answered AI row is never reopened by a recheck');
}

// AIR-1003: the AI page cursor is durable. Persons that stay selectable and are never answered (here: no readable original) fill many pages ahead of an eligible Person; steps too small to walk them all still reach it,
// and after the end of the list and its rest the walk starts again, so a Person that appears behind the cursor is found
{
 const w=await world();
 sqlite(w.file,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE kind='person_admitted'");
 const fetchImpl=async()=>res({id:62,name:'Song',translations:{translations:[]},also_known_as:[],external_ids:{}});
 await run(w,fetchImpl);
 const filler=(prefix,count)=>{const ids=Array.from({length:count},(_,i)=>`person:actor/${prefix}${String(i).padStart(3,'0')}`);
  assert.equal(sqlite(w.file,ids.map(id=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${T}');INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) VALUES ('${id}','person','*','active','check_membership','history','${T}','${T}');`).join('')+"UPDATE enrichment_signal SET acked_version=version,state='consumed' WHERE state='pending';").status,0);};
 filler('a',200);
 const asked=[];
 const runner=async(model,body)=>{const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);asked.push(...ids);return {response:JSON.stringify(ids.map(id=>({id,ru:'Сон Кан Хо',confidence:'high'}))),usage:{prompt_tokens:10,completion_tokens:5}};};
 const small={statements:300,reserve:100,sliceMs:1e9};
 // a finished pass rests, so the steps are spaced a rest apart
 let later=0;
 const step=()=>{later+=PStore.AI_REST_MS;return run(w,fetchImpl,{personAi:runner,budget:small,clock:()=>new Date(Date.parse(clock())+later).toISOString()});};
 const first=await step();
 assert.equal(first.counts.personErrors,0,String(first.counts.lastError));assert.deepEqual(asked,[],'one step does not get past the Persons ahead');
 for(let i=0;i<40&&!asked.includes(PID);i++)await step();
 assert.ok(asked.includes(PID),'later steps continue from the stored cursor and reach the Person behind them');
 const cursor=()=>JSON.parse(rows(w.file,"SELECT summary_json FROM projection_run WHERE projection='person_enrichment_ai_cursor'")[0].summary_json);
 // a Person behind the cursor (ahead of every filler) is found by the next pass
 sqlite(w.file,`DELETE FROM person_enrichment_state WHERE person_id='${PID}' AND source='ai';DELETE FROM person_localization_source WHERE person_id='${PID}' AND source='ai'`);
 const before=asked.length;
 for(let i=0;i<60&&asked.length===before;i++)await step();
 assert.equal(asked.length,before+1,'the next pass finds them');
}

// AIR-1003: one step walks the list once; every completed pass rests for an hour; a Person with a verified name is not selected at all
{
 const w=await world();
 sqlite(w.file,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE kind='person_admitted'");
 const fetchImpl=async()=>res({id:62,name:'Song',translations:{translations:[]},also_known_as:[],external_ids:{}});
 await run(w,fetchImpl);
 const ids=Array.from({length:100},(_,i)=>`person:actor/c${String(i).padStart(3,'0')}`);
 assert.equal(sqlite(w.file,ids.map(id=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${T}');INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) VALUES ('${id}','person','*','active','check_membership','history','${T}','${T}');`).join('')+`UPDATE enrichment_signal SET acked_version=version,state='consumed' WHERE state='pending';UPDATE person_enrichment_state SET status='not_applicable' WHERE person_id='${PID}' AND source='ai';INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) VALUES ('${PID}','name','ai','not_applicable','x','history','${T}','${T}');`).status,0);
 let pages=0,pageSql='';const prepare=w.env.DB.prepare.bind(w.env.DB);
 w.env.DB.prepare=text=>{if(text.includes('ORDER BY p.person_id LIMIT ?')){pages++;pageSql=text;}return prepare(text);};
 const runner=async()=>{throw new Error('nobody to ask');};
 let now=Date.parse(T)+60e3;
 const step=async()=>{pages=0;const result=await run(w,fetchImpl,{personAi:runner,clock:()=>new Date(now+=10).toISOString()});assert.equal(result.counts.personErrors,0,String(result.counts.lastError));return pages;};
 assert.equal(await step(),6,'100 Persons are one walk of pages, not two');
 assert.equal(await step(),0,'a pass that asked nothing rests');
 now+=PStore.AI_REST_MS;
 assert.equal(await step(),6,'and starts again after the pause');
 // from a stored middle position: to the end, then the pass rests; no wrap to the head
 sqlite(w.file,`UPDATE projection_run SET summary_json='{"ordinary":{"after":"person:actor/c049","asked":true}}' WHERE projection='person_enrichment_ai_cursor'`);
 assert.equal(await step(),3,'the rest of the pass from the middle');
 assert.equal(await step(),0,'then it rests');
 // a verified Russian name takes a Person off the page; an unverified one does not
 const listed=async()=>(await Lane.aiPage(w.env,{now:new Date(now).toISOString(),after:'person:t',limit:5})).persons.map(person=>person.personId);
 sqlite(w.file,`DELETE FROM person_enrichment_state WHERE person_id='${PID}' AND source='ai'`);
 const source=provenance=>sqlite(w.file,`DELETE FROM person_localization_source WHERE person_id='${PID}';INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${PID}','tmdb','Сон Кан Хо','v','${JSON.stringify(provenance)}','r','${T}','${T}')`).status;
 const verified={kind:'ru_translation',language:'ru',languageBasis:'explicit',languageValue:'Сон Кан Хо',proof:{key:'62',responseDigest:'d'.repeat(64)}};
 assert.equal(source({...verified,proof:undefined}),0);assert.deepEqual(await listed(),[PID]);
 assert.equal(source(verified),0);assert.deepEqual(await listed(),[]);
 // the exclusion is two index seeks per Person, never a scan of the source table
 const plan=(await w.env.DB.prepare('EXPLAIN QUERY PLAN '+pageSql).bind('',new Date(now).toISOString(),5).all()).results.map(row=>row.detail).join('\n');
 assert.match(plan,/SEARCH r USING COVERING INDEX person_record_by_person/,plan);assert.match(plan,/SEARCH l USING .*person_localization_source_1 \(person_id=\?/,plan);assert.doesNotMatch(plan,/SCAN (r|l)\b/,plan);
 console.log(plan);
}

// One AI page reads a bounded window of Persons: with nobody matching in it the page is empty and the cursor moves to the window's end; the walk then finds the Person behind it and ends
{
 const w=await world();
 const state=(id,part,source,status)=>`INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) VALUES ('${id}','${part}','${source}','${status}','check_membership','history','${T}','${T}');`;
 const fillers=Array.from({length:5},(_,i)=>`person:actor/a${i}`);
 assert.equal(sqlite(w.file,fillers.map(id=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${T}');`+state(id,'person','*','active')+state(id,'name','tmdb','due')).join('')+state(PID,'person','*','active')).status,0);
 const page=(after,over={})=>Lane.aiPage(w.env,{now:T,after,window:3,...over}).then(r=>({ids:r.persons.map(p=>p.personId),next:r.next}));
 assert.deepEqual(await page(null),{ids:[],next:'person:actor/a2'});
 assert.deepEqual(await page('person:actor/a2',{window:4}),{ids:[PID],next:null},'the last window reaches the end of the list');
}

// Owner decision (2026-12-25): an overdue AI name retry of a history Person goes ahead of the ordinary history rows, which have no retry time and therefore sorted before it for ever.
{
 const w=await world();
 const past='2026-12-03T10:00:00.000Z',future='2026-12-07T10:00:00.000Z';
 const add=(id,source,part,cohort,status,retryAt)=>assert.equal(sqlite(w.file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${T}');INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,retry_at,updated_at) VALUES ('${id}','${part}','${source}','${status}','t','${cohort}','${T}',${retryAt?`'${retryAt}'`:'NULL'},'${T}');`).status,0);
 for(let i=0;i<12;i++)add(`person:actor/plain${i}`,'tmdb','name','history','due',null);
 add('person:actor/later','ai','name','history','due',future);
 add('person:actor/broken','tmdb','name','history','due',past); // another source keeps the ordinary order
 const pick=async(over={})=>(await Lane.peekDue(w.env,{now:T,skip:new Set(),aiOn:true,...over})).background?.personId;
 assert.match(await pick(),/plain/,'a retry that is not due yet does not move ahead');
 add('person:actor/overdue','ai','name','history','due',past);
 assert.equal(await pick(),'person:actor/overdue');
 assert.match(await pick({aiOn:false}),/plain/,'no AI runner: no AI row');
 assert.match(await pick({skip:new Set(['person:actor/overdue|name|ai'])}),/plain/,'a unit that made no progress gives way');
 assert.equal((await Lane.peekDue(w.env,{now:T,skip:new Set(),aiOn:true})).live,null,'it stays in the background class: the class shares are unchanged');
 // the read is a range seek on the retry time: the never-tried backlog is not walked
 let sql='';const prepare=w.env.DB.prepare.bind(w.env.DB);
 w.env.DB.prepare=text=>{if(text.includes("source='ai' AND part='name'")&&text.includes('ORDER BY'))sql=text;return prepare(text);};
 await pick();
 const plan=(await prepare('EXPLAIN QUERY PLAN '+sql).bind(T,10).all()).results.map(row=>row.detail).join('\n');
 assert.match(plan,/person_enrichment_state_runnable \(cohort=\? AND <expr>>\? AND <expr><\?\)/,plan);
}

// P1.1: production-shaped provider requests. TMDB carries the read-access Bearer token, Wikidata the identifying User-Agent, both through the shared upstream cooldown coordinator under a timeout signal; an enforced cooldown is a wait
// that sends nothing and counts no failure.
{
 const w=await world();
 w.env.TMDB_API_READ_ACCESS_TOKEN='tok-123';
 await addPerson(w,{id:'person:tmdb_actor/70',roleId:'tmdb_actor/70',tmdb:'70',wikidata:'Q70'});
 const seen=[];
 const impl=async(url,init)=>{
  seen.push({url:String(url),init});
  if(String(url).startsWith('https://api.themoviedb.org/3/person/62'))return res(TMDB);
  if(String(url).startsWith('https://api.themoviedb.org/3/person/70'))return res({id:70,name:'Seventy',translations:{translations:[]},also_known_as:[],external_ids:{}});
  if(String(url).startsWith('https://www.wikidata.org/wiki/Special:EntityData/Q70'))return res({entities:{Q70:{id:'Q70',labels:{ru:{value:'Семьдесят'},en:{value:'Seventy'}},aliases:{}}}});
  throw new Error('unexpected '+url);
 };
 const result=await run(w,impl,{coordinator:UpstreamCooldown.createCoordinator(w.env,{caller:'catalog_enrichment'})});
 assert.equal(result.counts.personErrors,0,String(result.counts.lastError));
 const tmdb=seen.filter(item=>item.url.startsWith('https://api.themoviedb.org/'));
 assert.ok(tmdb.length>=2&&tmdb.every(item=>item.init.headers.authorization==='Bearer tok-123'),'every TMDB person request carries the read-access token');
 const wiki=seen.filter(item=>item.url.startsWith('https://www.wikidata.org/'));
 assert.ok(wiki.length>=1&&wiki.every(item=>/WatchlistAirtime/.test(item.init.headers['user-agent'])),'every Wikidata request carries the identifying User-Agent (the name and portrait rounds of Q70)');
 assert.ok(seen.every(item=>item.init.signal&&typeof item.init.signal.aborted==='boolean'),'every request runs under a timeout signal');
 assert.ok(names(w.file).some(r=>r.source==='wikidata'&&r.value==='Семьдесят'),'the Wikidata label is stored');
}
{
 const w=await world();w.env.TMDB_API_READ_ACCESS_TOKEN='tok-123';
 assert.equal(sqlite(w.file,`INSERT INTO upstream_coordination (id,mode,revision,updated_at) VALUES (1,'enforce',1,0);INSERT INTO upstream_cooldown (scope,until_at,reason,retry_after_s,set_by,updated_at) VALUES ('tmdb',${Date.now()+3600e3},'rate_limited',NULL,'test',0);`).status,0);
 const impl=upstream();
 const result=await run(w,impl,{coordinator:UpstreamCooldown.createCoordinator(w.env,{caller:'catalog_enrichment'})});
 assert.equal(impl.calls.length,0,'a shared cooldown sends nothing');
 const row=rows(w.file,"SELECT status,reason,failures,retry_at FROM person_enrichment_state WHERE source='tmdb' AND part='name'")[0];
 assert.equal(row.status,'due');assert.equal(row.reason,'upstream_cooldown');assert.equal(Number(row.failures),0,'a cooldown wait costs no failure');assert.ok(row.retry_at>clock());
 assert.equal(result.counts.personErrors,0);
}

// P1.2: AI dispatch. A due AI row (a partial or malformed model answer) is retried by the AI step through the real drain even when the Person holds a proven Wikidata key (never a lookup with source=ai); the retry keeps its backoff;
// with no runner the row is not runnable and nothing is called.
{
 const w=await world();
 sqlite(w.file,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE kind='person_admitted'");
 await addPerson(w,{id:'person:tmdb_actor/71',roleId:'tmdb_actor/71',tmdb:'71',wikidata:'Q71'});
 sqlite(w.file,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE kind='person_admitted'");
 const seen=[];
 const impl=async url=>{
  seen.push(String(url));
  if(/person\/62/.test(url))return res({id:62,name:'Song',translations:{translations:[]},also_known_as:[],external_ids:{}});
  if(/person\/71/.test(url))return res({id:71,name:'Kang',translations:{translations:[]},also_known_as:[],external_ids:{}});
  if(/Special:EntityData\/Q71/.test(url))return res({entities:{Q71:{id:'Q71',labels:{en:{value:'Kang'}},aliases:{}}}});
  throw new Error('unexpected '+url);
 };
 let answer='not json at all';let asked=0;
 const runner=async(model,body)=>{asked++;const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);return answer==='ok'?{response:JSON.stringify(ids.map(id=>({id,ru:'Сон Кан',confidence:'high'}))),usage:{prompt_tokens:100,completion_tokens:20}}:{response:answer,usage:{prompt_tokens:100,completion_tokens:20}};};
 await run(w,impl,{personAi:runner});
 // the page taken beside the lookups completed the (short) pass: the walk asks after its rest
 const first=await run(w,impl,{personAi:runner,clock:()=>new Date(Date.parse(clock())+PStore.AI_REST_MS).toISOString()});
 assert.ok(asked>=1,'the model was asked');assert.equal(names(w.file).some(r=>r.source==='ai'),false,'a malformed answer writes no name');
 const aiRow=()=>rows(w.file,"SELECT person_id,status,reason,failures,retry_at FROM person_enrichment_state WHERE source='ai' ORDER BY person_id");
 assert.ok(aiRow().length>=1&&aiRow().every(r=>r.status==='due'&&Number(r.failures)>=1&&r.retry_at),'the AI rows are due with a retry time');
 assert.ok(first.counts.personAiUnknown>=0);
 assert.ok(first.counts.personAiUnusable>=1,'a batch that settled nothing is counted on the tick');
 const urls=seen.length;
 // no runner: nothing runnable for the AI rows, no lookup of source ai, no model call
 const askedBefore=asked;
 const off=await run(w,impl,{clock:(()=>{let t=Date.parse(T)+3*3600e3;return()=>new Date(t+=1000).toISOString();})()});
 assert.equal(asked,askedBefore);
 // the off run still does the other lane's work that is due by then (the portrait retries of the two Persons); what it must never do is call the model or look up source ai
 assert.ok(seen.slice(urls).every(url=>!/person\/ai|source=ai/.test(url)),'no AI lookup without a runner (the portrait retries are ordinary lane work)');
 const later=new Date(Date.parse(T)+3*3600e3).toISOString();
 const picked=async aiOn=>Object.values(await Lane.peekDue(w.env,{now:later,skip:new Set(),aiOn})).filter(Boolean).map(unit=>unit.source);
 assert.ok(!(await picked(false)).includes('ai'),'with no AI runner the due AI rows are not runnable');
 // the retry after the backoff, runner answers now: the AI step (not a lookup) writes the name; the Person's Wikidata unit is never re-run with source ai
 answer='ok';
 const retried=await run(w,impl,{personAi:runner,clock:(()=>{let t=Date.parse(T)+6*3600e3;return()=>new Date(t+=1000).toISOString();})()});
 assert.equal(retried.counts.personErrors,0,String(retried.counts.lastError));
 assert.ok(names(w.file).some(r=>r.source==='ai'&&r.value==='Сон Кан'),'the retry went to the AI step and wrote the name');
 assert.ok(seen.every(url=>!/ai/.test(url.replace(/wikidata|Special|EntityData/g,''))),'no lookup was ever made for source ai');
 assert.ok(retried.counts.personAiWrittenByAttempt?.[1]>=1&&retried.counts.personAiExhausted===0&&retried.counts.personAiBrokenExhausted===0,'written answers are counted by attempt: a broken response was not one');
 assert.ok(retried.counts.personAiTokens>=1&&retried.counts.personAiMicroUsd>=0,'measured tokens and cost are counted');
 {const stored=JSON.parse(rows(w.file,"SELECT * FROM catalog_enrichment_tick ORDER BY started_at DESC LIMIT 1")[0].counts_json);assert.ok(stored.personAiTokens>=1,'the tick diagnostics carry the measured AI tokens');assert.ok(stored.personTotal>=1&&stored.personBacklog>=0&&stored.personRetries>=1,'and the coverage, backlog and retries of the Person state');}
}

// P1.3: cohorts in the real executor beside pending Film work, which it never touches (ADR 0290). A history Person credited on a Watchlist Film is selected from the Film's credits (ADR 0287, never by a stored label); a re-armed Person becomes `new`; a Person unit failure
// does not end the run or stop the Film work.
{
 const w=await world();
 sqlite(w.file,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE kind='person_admitted'");
 addFilms(w,[100,101,102,103]);
 sqlite(w.file,"INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:100','"+T+"')");
 await addPerson(w,{id:'person:tmdb_actor/80',roleId:'tmdb_actor/80',tmdb:'80',credits:[{filmId:'film:tmdb:100',role:'actor',source:'tmdb',sourceOrdinal:0}]});
 sqlite(w.file,"UPDATE enrichment_signal SET cause_ref='bootstrap' WHERE kind='person_admitted'");
 const lane=async()=>{const ids=await Promise.all([]);return ids;};void lane;
 // consume the signals, then look at the picks: Person 80 (history cohort, credited on a watchlist Film) is the live head, Person 62 stays background
 {
  const gen=Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g);
  const lease='lease-mixed';
  sqlite(w.file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('person_enrichment','${lease}','2099-01-01T00:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z';`);
  await Lane.consumeSignals(w.env,{scope:await Lane.scopeOn(w.env),generation:gen,leaseId:lease,now:T,canStart:()=>true});
  const picks=await Lane.peekDue(w.env,{now:T,skip:new Set()});
  const selected=await priorityWork(w.env,{now:T,skip:new Set(),key:Lane.unitKey,consume:async()=>0});
  assert.equal(selected.queue[0]?.personId,'person:tmdb_actor/80','the credited history Person is selected from the Film credits');
  assert.equal(picks.live,null,'peekDue no longer promotes by backlog position');
  assert.ok(picks.background,'history keeps the background class');
  assert.equal(rows(w.file,"SELECT cohort FROM person_enrichment_state WHERE person_id='person:tmdb_actor/80' AND part='name' LIMIT 1")[0].cohort,'history','the priority is derived at pick time, not stored');
  sqlite(w.file,"DELETE FROM projection_run WHERE projection='person_enrichment'"); // the test's own lease is released before the drain takes its own
 }
 // the run: a failing Person provider (HTTP 500 for one Person) leaves the other Person untouched; the Film admissions stay pending for the Film drain
 const impl=async url=>{
  url=String(url);
  if(url.startsWith('https://api.themoviedb.org/3/movie/')){const id=Number(/movie\/(\d+)/.exec(url)[1]);return res(movie(id));}
  if(url.startsWith('https://query.wikidata.org/'))return res({results:{bindings:[]}});
  if(/person\/62/.test(url))return {status:500,ok:false,headers:{get:()=>null},json:async()=>({}),text:async()=>'',body:null};
  if(/person\/80/.test(url))return res({id:80,name:'Eighty',translations:{translations:[{iso_639_1:'ru',data:{name:'Восемьдесят'}}]},also_known_as:[],external_ids:{}});
  throw new Error('unexpected '+url);
 };
 const result=await run(w,impl);
 assert.notEqual(result.stop,'error_backoff');
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='admitted' AND state='pending'")[0].n,4,'the executor leaves the Film work alone');
 assert.ok(names(w.file).some(r=>r.value==='Восемьдесят'),'the live Person finished');
 const failing=rows(w.file,"SELECT status,failures FROM person_enrichment_state WHERE person_id='"+PID+"' AND source='tmdb'")[0];
 assert.ok(failing.status==='due'&&Number(failing.failures)>=1,'the failing Person is backed off, not fatal');
 // a re-armed Person becomes `new`
 {
  // the DB emitter of a trusted external id added to the Person (0065) arms the causal signal
  assert.equal(sqlite(w.file,"INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting) VALUES ('person:tmdb_actor/80','wikidata','Q80',1,0)").status,0);
  await run(w,impl);
  assert.ok(rows(w.file,"SELECT cohort FROM person_enrichment_state WHERE person_id='person:tmdb_actor/80' AND part='name'").every(r=>r.cohort==='new'),'a causal re-arm turns the Person into the `new` cohort');
 }
}
// The resumable bootstrap contract, offline (AIR-765 executes it; nothing here starts a production bootstrap): pages by Person id under the drain's control generation and lease, resumes from its stored cursor after a restart
// (a new lease), is refused by a stale generation, ends `done`, and each page hands its Persons to the lane as history signals that one drain run turns into settled units.
{
 const w=await world({scope:false});
 assert.equal(sqlite(w.file,["a","b","c","d"].map(x=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/9${x}','tmdb_actor/9${x}',1,'${T}');`).join('')).status,0);
 assert.equal(sqlite(w.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${T}');`).status,0);
 const gen=Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g);
 const lease=id=>sqlite(w.file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','${id}','2099-01-01T00:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id='${id}',lease_until='2099-01-01T00:00:00.000Z';`);
 lease('boot-1');
 assert.equal((await PStore.bootstrapPage(w.env,{generation:gen+9,leaseId:'boot-1',now:T,limit:2})).advanced,false,'a stale generation never advances it');
 const one=await PStore.bootstrapPage(w.env,{generation:gen,leaseId:'boot-1',now:T,limit:2});
 assert.deepEqual([one.advanced,one.count,one.done],[true,2,false]);
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND cause_ref='bootstrap' AND state='pending'")[0].n,2,'a page hands pending signals to the lane');
 lease('boot-2'); // a restart: a new lease resumes from the stored cursor
 const two=await PStore.bootstrapPage(w.env,{generation:gen,leaseId:'boot-2',now:T,limit:2});
 assert.deepEqual([two.advanced,two.count,two.done],[true,2,false]);
 const three=await PStore.bootstrapPage(w.env,{generation:gen,leaseId:'boot-2',now:T,limit:2});
 assert.deepEqual([three.advanced,three.count,three.done],[true,1,true]);
 assert.equal((await PStore.bootstrapPage(w.env,{generation:gen,leaseId:'boot-2',now:T,limit:2})).reason,'done');
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND cause_ref='bootstrap'")[0].n,5,'every existing Person got exactly one bootstrap signal');
 sqlite(w.file,"DELETE FROM projection_run WHERE projection='person_enrichment'");
 const result=await run(w,upstream());
 assert.equal(result.counts.personSignals,5);assert.ok(rows(w.file,"SELECT cohort FROM person_enrichment_state WHERE part='name'").every(r=>r.cohort==='history'),'bootstrap Persons are history');
 const again=await run(w,upstream());
 assert.ok(['idle','parked'].includes(again.stop),'after the handoff nothing is left runnable');
}
// The state figures are one aggregate over the whole state table: at most about one measurement an hour across runs (instances live minutes), claimed in `projection_run` before the read. An unmeasured tick has no key, never 0.
{
 const w=await world();let scans=0,fail=false;
 const prepare=w.env.DB.prepare.bind(w.env.DB);
 w.env.DB.prepare=sql=>{if(/FROM person_enrichment_state WHERE part<>'person' GROUP BY cohort/.test(sql)){scans++;if(fail)throw new Error('d1_overloaded');}return prepare(sql);};
 const at=ms=>{let t=Date.parse(T)+ms;return()=>new Date(t+=1000).toISOString();};
 const keys=result=>Object.keys(result.counts).filter(key=>/^person(Backlog|Complete|Total|Retries|Portrait(Present|Absent|Unusable|Failing|Sources))/.test(key));
 const claim=()=>JSON.parse(rows(w.file,"SELECT summary_json s FROM projection_run WHERE projection='person_enrichment_metrics'")[0].s).claimedAt;
 const first=await run(w,upstream(),{clock:at(0)});
 assert.equal(scans,1);assert.ok(first.counts.personTotal>=1&&keys(first).length===11,'the first run measures');
 const claimed=claim();
 for(const ms of [60e3,20*60e3,59*60e3]){
  const next=await run(w,upstream(),{clock:at(ms)});
  assert.equal(scans,1,'no second scan inside the hour');assert.deepEqual(keys(next),[],'not measured is absent, not zero');
 }
 assert.equal(claim(),claimed,'a refused claim does not move the hour');
 const later=await run(w,upstream(),{clock:at(3600e3+60e3)});
 assert.equal(scans,2);assert.ok(later.counts.personTotal>=1,'measured again after the hour');
 // a failed measurement keeps the claim: an overloaded database is not asked again on the next step
 fail=true;
 const failed=await run(w,upstream(),{clock:at(3*3600e3)});
 assert.equal(scans,3);assert.deepEqual(keys(failed),[]);
 await run(w,upstream(),{clock:at(3*3600e3+60e3)});
 assert.equal(scans,3);
 // an unreadable stored value is replaced, not a permanent stop
 sqlite(w.file,"UPDATE projection_run SET summary_json='x' WHERE projection='person_enrichment_metrics'");
 assert.equal(await PStore.claimMetrics(w.env,{now:T}),true);assert.equal(await PStore.claimMetrics(w.env,{now:T}),false);
}
// ADR 0309: once the footer totals are ready the hourly measurement is their one row, in people; the whole-table aggregate does not run.
{
 const w=await world();let scans=0,broken=false;
 const prepare=w.env.DB.prepare.bind(w.env.DB);
 w.env.DB.prepare=sql=>{if(/FROM person_enrichment_state WHERE part<>'person' GROUP BY cohort|FROM person_portrait_source GROUP BY/.test(sql))scans++;if(broken&&/FROM person_footer_totals/.test(sql))throw new Error('d1_overloaded');return prepare(sql);};
 const at=ms=>{let t=Date.parse(T)+ms;return()=>new Date(t+=1000).toISOString();};
 assert.equal(sqlite(w.file,'UPDATE person_footer_totals SET ready=1,listed=7,queued=3,name_queue=2,portrait_queue=1,ru_name=4,portrait=5 WHERE id=1').status,0);
 const ready=await run(w,upstream(),{clock:at(0)});
 assert.equal(scans,0,'no whole-table read');
 assert.equal(ready.counts.personPeople,rows(w.file,'SELECT listed FROM person_footer_totals WHERE id=1')[0].listed);
 assert.ok(Number.isInteger(ready.counts.personPeopleQueued)&&Number.isInteger(ready.counts.personPeoplePortrait));
 assert.ok(!('personBacklog' in ready.counts)&&!('personTotal' in ready.counts),'work-row keys are not reused for people');
 // a failed totals read reports nothing and does not fall back to the aggregate
 broken=true;
 const failed=await run(w,upstream(),{clock:at(2*3600e3)});
 assert.equal(scans,0);assert.ok(!('personPeople' in failed.counts));
}
console.log('person enrichment lane ok');
