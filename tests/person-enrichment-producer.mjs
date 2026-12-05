// AIR-756: one Person unit end to end against the scratch schema with injected providers. No network, no model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Store from '../src/person-enrichment-store.js';
import {stepWork,stepAi} from '../src/person-enrichment-producer.js';

const AT='2026-12-05T10:00:00.000Z',LEASE='lease-1';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout);};
const base=migrated(61);let n=0;
const world=(scope=true)=>{
 const file=base.replace(/\.sqlite$/,'-p'+(n++)+'.sqlite');fs.copyFileSync(base,file);
 exec(file,`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`);
 if(scope)exec(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${AT}');`);
 exec(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',7,3,'${AT}','owner');INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','${LEASE}','2026-12-05T12:00:00.000Z','${AT}');INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/62','tmdb_actor/62',1,'${AT}');`);
 return file;
};
const envOf=file=>({DB:d1Standin(file)});
const run=async(file,deps,source='tmdb')=>{
 const env=envOf(file);
 for(const signal of await Store.runnableSignals(env,{now:AT}))await Store.consumeSignal(env,{signal,generation:7,leaseId:LEASE,now:AT});
 const work=(await Store.dueWork(env,{now:AT,cohort:'history'})).find(w=>w.source===source);
 return {env,work,result:await stepWork(env,{work,deps,generation:7,leaseId:LEASE,now:AT})};
};
const respond=body=>async()=>({status:200,ok:true,json:async()=>body});
const writes=[];
const deps=(over={})=>({readPerson:async()=>({keys:{tmdb_person:'62',wikidata:'Q2680'},original:'Bruce Willis',stored:null}),writeName:async(env,input)=>{writes.push(input);return {written:true};},fetchImpl:respond({name:'Bruce Willis',translations:{translations:[{iso_639_1:'ru',data:{name:'Брюс Уиллис'}}]},also_known_as:['Брюс Вилис']}),...over});

// off: nothing at all, no fetch, no write
{
 const file=world(false);let fetched=0;
 const env=envOf(file);
 const result=await stepWork(env,{work:{personId:'person:tmdb_actor/62',part:'name',source:'tmdb',planEpoch:0,refreshEpoch:0,revision:1,failures:0},deps:deps({fetchImpl:async()=>{fetched++;}}),generation:7,leaseId:LEASE,now:AT});
 assert.deepEqual(result,{ran:false,reason:'scope_off'});assert.equal(fetched,0);assert.equal(writes.length,0);
 assert.deepEqual(await stepAi(env,{persons:[{personId:'p',cohort:'history',original:'X',lookups:{}}],deps:{aiRunner:async()=>{throw new Error('no');}},generation:7,leaseId:LEASE,now:AT}),{ran:false,reason:'scope_off'});
}
// success: external ru name written with provenance of the unit, alias kept, outcome complete with a recheck
{
 const file=world();const {result,work}=await run(file,deps());
 assert.equal(result.recorded,true);assert.equal(result.outcome.status,'complete');
 assert.equal(writes.length,1);assert.equal(writes[0].decision.display.value,'Брюс Уиллис');assert.equal(writes[0].unitKey,'enrich:pn:person:tmdb_actor/62:name:tmdb');
 assert.deepEqual(writes[0].guards,{generation:7,leaseId:LEASE,planEpoch:0,refreshEpoch:0});
 assert.ok(writes[0].decision.aliases.some(a=>a.value==='Брюс Вилис'));
 const row=sql(file,"SELECT status,recheck_at,code_version,length(source_version) l FROM person_enrichment_state WHERE person_id='person:tmdb_actor/62' AND part='name' AND source='tmdb'")[0];
 assert.equal(row.status,'complete');assert.ok(row.recheck_at>AT);assert.equal(row.code_version,'pn-1');assert.equal(row.l,64);
 // replay of the same planned work: guarded out, no second write
 const again=await stepWork(envOf(file),{work,deps:deps(),generation:7,leaseId:LEASE,now:AT});
 assert.equal(again.recorded,false);
}
// owner precedence: an owner name is never replaced
{
 writes.length=0;const file=world();
 const {result}=await run(file,deps({readPerson:async()=>({keys:{tmdb_person:'62'},original:'Bruce Willis',stored:{display:'Мое имя',class:'owner'}})}));
 assert.equal(writes.length,0);assert.equal(result.outcome.reason,'kept');
}
// Hangul: no Russian name from the source -> complete_with_gaps and eligible for AI later; originals only
{
 writes.length=0;const file=world();
 const {result}=await run(file,deps({fetchImpl:respond({name:'송강호',translations:{translations:[]},also_known_as:['Song Kang-ho']})}));
 assert.equal(writes.length,0);assert.equal(result.outcome.status,'complete_with_gaps');assert.deepEqual(result.outcome.gaps,['no_russian_name']);
}
// failures: transport and 5xx retry with backoff, never absence; 404 is a proven absence; no key is not applicable
{
 const file=world();
 let {result}=await run(file,deps({fetchImpl:async()=>{throw new TypeError('net');}}));
 assert.equal(result.outcome.status,'due');assert.equal(result.outcome.failureClass,'transport');assert.ok(result.outcome.retryAt>AT);
 const row=sql(file,"SELECT status,failures,transport_streak FROM person_enrichment_state WHERE person_id='person:tmdb_actor/62' AND source='tmdb'")[0];
 assert.deepEqual(row,{status:'due',failures:1,transport_streak:1});
 ({result}=await run(world(),deps({fetchImpl:async()=>({status:404,ok:false,json:async()=>({})})})));assert.equal(result.outcome.reason,'absent');assert.equal(result.outcome.status,'complete');
 ({result}=await run(world(),deps({readPerson:async()=>({keys:{},original:'X'})})));assert.equal(result.outcome.reason,'no_proven_key');
 ({result}=await run(world(),deps({readPerson:async()=>null})));assert.equal(result.outcome.reason,'person_gone');
}
// AI fallback: only eligible historical Persons are sent; partial batch is written per item; cost reported
{
 writes.length=0;const file=world();const env=envOf(file);
 exec(file,"UPDATE catalog_enrichment_scope SET bootstrap_state='running' WHERE scope='person';");
 let sent;
 const aiRunner=async(model,body)=>{sent=body.messages[1].content;return {response:JSON.stringify([{id:'p:1',ru:'Сон Кан Хо',confidence:'high'},{id:'p:2',ru:'Song'}]),usage:{prompt_tokens:200,completion_tokens:60}};};
 const persons=[
  {personId:'p:1',cohort:'history',original:'송강호',hasSufficientName:false,lookups:{tmdb:'done',wikidata:'absent'}},
  {personId:'p:2',cohort:'history',original:'周润发',hasSufficientName:false,lookups:{tmdb:'done',wikidata:'absent'}},
  {personId:'p:3',cohort:'history',original:'Bruce Willis',hasSufficientName:true,lookups:{tmdb:'done',wikidata:'done'}},
  {personId:'p:4',cohort:'live',original:'Live Person',hasSufficientName:false,lookups:{tmdb:'done',wikidata:'absent'}},
  {personId:'p:5',cohort:'history',original:'Pending Lookup',hasSufficientName:false,lookups:{tmdb:'pending',wikidata:'done'}}];
 const result=await stepAi(env,{persons,deps:{aiRunner,writeName:async(e,input)=>{writes.push(input);return {written:true};}},generation:7,leaseId:LEASE,now:AT});
 assert.deepEqual(result.written,['p:1']);assert.deepEqual(result.retry,['p:2']);assert.ok(result.cost.usd>0);
 assert.ok(sent.includes('p:1')&&sent.includes('p:2'));assert.ok(!/p:3|p:4|p:5/.test(sent),'sufficient, live and unanswered Persons are never sent');
 assert.equal(writes[0].decision.class,'ai');assert.equal(writes[0].provenance.promptVersion,'pn-ai-1');assert.equal(writes[0].unitKey,'enrich:pn:p:1:name:ai:pn-ai-1');
 assert.deepEqual(await stepAi(env,{persons:persons.slice(2),deps:{aiRunner:async()=>{throw new Error('must not run');}},generation:7,leaseId:LEASE,now:AT}),{ran:false,reason:'none_eligible',skipped:3});
}
console.log('person enrichment producer: ok');
