// AIR-756: one Person unit end to end against the scratch schema, with injected providers and a REFERENCE atomic writer port. No network, no model. The reference port is the executable proof of the port contract
// (effect and guarded outcome in ONE batch, idempotent request id); it is NOT the production writer, which stays deferred (shared with AIR-755).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Store from '../src/person-enrichment-store.js';
import {stepWork,stepAi} from '../src/person-enrichment-producer.js';
import {inputDigest,scriptOf,PROMPT_VERSION,DEFAULT_MODEL,STRONG_MODEL} from '../src/person-enrichment-ai.js';
import {candidateOfFact,tierOf,decideName} from '../src/person-enrichment-plan.js';

const AT='2026-12-05T10:00:00.000Z',LEASE='lease-1';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout);};
const base=migrated(65);let n=0;
const world=(scope=true)=>{
 const file=base.replace(/\.sqlite$/,'-p'+(n++)+'.sqlite');fs.copyFileSync(base,file);
 exec(file,`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`);
 if(scope)exec(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${AT}');`);
 exec(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',7,3,'${AT}','owner');INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','${LEASE}','2026-12-05T12:00:00.000Z','${AT}');INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/62','tmdb_actor/62',1,'${AT}');`);
 exec(file,"CREATE TABLE test_name_effect (request_id TEXT PRIMARY KEY, person_id TEXT NOT NULL, display TEXT, variants_json TEXT NOT NULL, unit_key TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'effect');CREATE TABLE test_name_fact (request_id TEXT NOT NULL, role TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, language TEXT, provenance_json TEXT NOT NULL);");
 return file;
};
const envOf=file=>({DB:d1Standin(file)});
const effects=file=>sql(file,"SELECT request_id,person_id,display,variants_json,unit_key FROM test_name_effect WHERE kind='effect' ORDER BY request_id");
// The persisted facts read back through the SHARED policy: what the effect stored is exactly what `candidateOfFact` accepts (the normalized readback the reader performs)
const facts=file=>sql(file,'SELECT request_id,role,value,source,kind,language,provenance_json FROM test_name_fact ORDER BY rowid').map(row=>({...row,fact:{recordId:row.request_id+':'+row.value,origin:'source',status:'provisional',authority:null,source:row.source,value:row.value,language:row.language,provenance:JSON.parse(row.provenance_json),observedAt:'2026-12-05T10:00:00.000Z'}}));
// The reference atomic port: the outcome statement first, then the effect only while that outcome changed a row (`changes()`), one batch; an already committed request id answers noop without repeating anything.
const portOf=(file,{afterCommit=null,beforeCommit=null}={})=>async(env,input)=>{
 if(sql(file,`SELECT COUNT(*) n FROM test_name_effect WHERE request_id='${input.requestId}'`)[0].n>0)return {status:'noop'};
 if(beforeCommit)beforeCommit(input);
 const handle=env.DB;
 const [outcomeSql,outcomeParams]=input.outcomeStatement;
 const record=input.effect?handle.prepare("INSERT INTO test_name_effect (request_id,person_id,display,variants_json,unit_key,kind) SELECT ?,?,?,?,?,'effect' WHERE changes()>0").bind(input.requestId,input.personId,input.effect.display?.value??null,JSON.stringify([...new Set(input.effect.variants.map(v=>v.value).concat(input.effect.original?[input.effect.original]:[]))]),input.unitKey)
  :handle.prepare("INSERT INTO test_name_effect (request_id,person_id,display,variants_json,unit_key,kind) SELECT ?,?,NULL,'[]',?,'state' WHERE changes()>0").bind(input.requestId,input.personId,input.unitKey);
 const facts=input.effect?[...(input.effect.display?[['display',input.effect.display]]:[]),...input.effect.variants.map(v=>['variant',v])]:[];
 await handle.batch([handle.prepare(outcomeSql).bind(...outcomeParams),record,...facts.map(([role,f])=>handle.prepare("INSERT INTO test_name_fact (request_id,role,value,source,kind,language,provenance_json) SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM test_name_effect WHERE request_id=? AND kind='effect')").bind(input.requestId,role,f.value,f.source,f.kind,f.language??null,JSON.stringify(f.provenance),input.requestId))]);
 const written=sql(file,`SELECT COUNT(*) n FROM test_name_effect WHERE request_id='${input.requestId}'`)[0].n>0;
 if(afterCommit)afterCommit(input);
 return {status:written?'applied':'guarded_out'};
};
const respond=body=>async()=>({status:200,ok:true,json:async()=>body});
const TMDB={id:62,name:'Bruce Willis',translations:{translations:[{iso_639_1:'ru',data:{name:'Брюс Вилис'}}]},also_known_as:['Брюс Уиллис (AKA)'],external_ids:{wikidata_id:'Q2680'}};
const WD={entities:{Q2680:{id:'Q2680',labels:{ru:{value:'Брюс Уиллис'},en:{value:'Bruce Willis'}},aliases:{ru:[{value:'Брюс Вилис'}]}}}};
const PROOF={key:'Q2680',responseDigest:'a'.repeat(64)};
const storedFact=(over)=>({recordId:'s1',origin:'source',status:'provisional',authority:null,observedAt:'2026-12-01T00:00:00.000Z',...over});
const wdStored=(value='Брюс Уиллис')=>storedFact({source:'wikidata',value,language:'ru',provenance:{kind:'ru_label',proof:PROOF,language:'ru',languageBasis:'explicit',languageValue:value}});
const tmdbStored=(value='Брюс Вилис')=>storedFact({source:'tmdb',value,language:'ru',provenance:{kind:'ru_translation',proof:{key:'62',responseDigest:'b'.repeat(64)},language:'ru',languageBasis:'explicit',languageValue:value}});
const ownerStored=value=>storedFact({origin:'dimension',status:'reviewed',authority:'owner',source:'owner',value,recordId:'o1'});
const bridgeStored=value=>storedFact({origin:'dimension',status:'provisional',source:'dictionary',value});
const person=(over={})=>({keys:{tmdb_person:'62',wikidata:'Q2680'},original:'Bruce Willis',effective:null,revision:0,...over});
const depsOf=(file,over={})=>({readPerson:async()=>person(),commit:portOf(file),fetchImpl:respond(TMDB),...over});
const prime=async file=>{
 const env=envOf(file);
 for(const signal of await Store.runnableSignals(env,{now:AT}))await Store.consumeSignal(env,{signal,generation:7,leaseId:LEASE,now:AT});
 return env;
};
const next=async(env,source)=>(await Store.dueWork(env,{now:AT,cohort:'history'})).find(w=>w.source===source&&w.part==='name');
const state=(file,source,part='name')=>sql(file,`SELECT status,reason,failures,transport_streak,failure_class,retry_at,length(source_version) l FROM person_enrichment_state WHERE person_id='person:tmdb_actor/62' AND part='${part}' AND source='${source}'`)[0];

// off: nothing at all, no fetch, no commit
{
 const file=world(false);let fetched=0,committed=0;const env=envOf(file);
 const work={personId:'person:tmdb_actor/62',part:'name',source:'tmdb',planEpoch:0,refreshEpoch:0,revision:1,failures:0};
 assert.deepEqual(await stepWork(env,{work,deps:depsOf(file,{fetchImpl:async()=>{fetched++;},commit:async()=>{committed++;}}),generation:7,leaseId:LEASE,now:AT}),{ran:false,reason:'scope_off'});
 assert.deepEqual([fetched,committed],[0,0]);
 assert.deepEqual(await stepAi(env,{persons:[{personId:'p',cohort:'history',original:'X',keys:{},lookups:{}}],deps:{aiRunner:async()=>{throw new Error('no');},commit:async()=>{throw new Error('no');}},generation:7,leaseId:LEASE,now:AT}),{ran:false,reason:'scope_off'});
}
// success: effect and outcome commit together, replay is a noop, state shows the verified response digest
{
 const file=world();const env=await prime(file);const work=await next(env,'tmdb');
 const result=await stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.status,'applied');assert.equal(result.recorded,true);
 assert.equal(state(file,'tmdb').status,'complete');assert.equal(state(file,'tmdb').l,64);
 const [effect]=effects(file);
 assert.equal(effect.display,'Брюс Вилис');assert.equal(effect.unit_key,'enrich:pn:person:tmdb_actor/62:name:tmdb');
 assert.deepEqual(JSON.parse(effect.variants_json).sort(),['Bruce Willis','Брюс Уиллис (AKA)'].sort(),'AKA and original are persisted as variants with the display');
 // replay of the identical plan: noop, nothing repeated
 const again=await stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:AT});
 assert.equal(again.status,'noop');assert.equal(again.recorded,false);assert.equal(effects(file).length,1);
}
// lost acknowledgment: the port committed and the caller never heard (it threw after the commit); the retry is a noop and the state is already complete
{
 const file=world();const env=await prime(file);const work=await next(env,'tmdb');
 await assert.rejects(()=>stepWork(env,{work,deps:depsOf(file,{commit:portOf(file,{afterCommit:()=>{throw new Error('lost response');}})}),generation:7,leaseId:LEASE,now:AT}),/lost response/);
 assert.equal(state(file,'tmdb').status,'complete');assert.equal(effects(file).length,1);
 const retry=await stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:AT});
 assert.equal(retry.status,'noop');assert.equal(effects(file).length,1);
}
// guarded-out: a causal change armed between plan and commit writes NEITHER the effect NOR the outcome; a stale generation likewise
{
 const file=world();const env=await prime(file);const work=await next(env,'tmdb');
 const result=await stepWork(env,{work,deps:depsOf(file,{commit:portOf(file,{beforeCommit:()=>exec(file,"INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_changed','person:tmdb_actor/62','','',1,'pending','"+AT+"');")})}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.status,'guarded_out');assert.equal(result.recorded,false);assert.equal(effects(file).length,0);assert.equal(state(file,'tmdb').status,'due');
 const file2=world();const env2=await prime(file2);const work2=await next(env2,'tmdb');
 const stale=await stepWork(env2,{work:work2,deps:depsOf(file2),generation:6,leaseId:LEASE,now:AT});
 assert.equal(stale.status,'guarded_out');assert.equal(effects(file2).length,0);assert.equal(state(file2,'tmdb').status,'due');
}
// the port contract is enforced: a port that answers anything else, or only {written:true}, is refused
{
 const file=world();const env=await prime(file);const work=await next(env,'tmdb');
 for(const answer of [{written:true},{status:'ok'},null,undefined])await assert.rejects(()=>stepWork(env,{work,deps:depsOf(file,{commit:async()=>answer}),generation:7,leaseId:LEASE,now:AT}),{code:'person_commit_contract'});
 assert.equal(state(file,'tmdb').status,'due','a refused answer never marks the work complete');
}
// identity: a 200 for ANOTHER entity, an empty object, a mismatched Wikidata id are repairable data problems, not absences and not commits
for(const [source,body] of [['tmdb',{id:999,name:'Sandra Bullock',also_known_as:['Сандра Буллок']}],['tmdb',{}],['wikidata',{entities:{Q2680:{id:'Q1',labels:{ru:{value:'Икс'}}}}}],['wikidata',{}]]){
 const file=world();const env=await prime(file);const work=await next(env,source);let committed=0;
 const result=await stepWork(env,{work,deps:depsOf(file,{fetchImpl:respond(body),commit:async()=>{committed++;return {status:'applied'};}}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.outcome.status,'deferred_repair',source+JSON.stringify(body));assert.equal(committed,0);
 assert.equal(state(file,source).status,'deferred_repair');assert.equal(state(file,source).failure_class,'repairable');
}
// provider ordering against the persisted display: a TMDB value never replaces a stored Wikidata label, but it still adds its variants
{
 const file=world();const env=await prime(file);const work=await next(env,'tmdb');
 const result=await stepWork(env,{work,deps:depsOf(file,{readPerson:async()=>person({effective:wdStored()})}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.status,'applied');assert.equal(result.outcome.reason,'display_kept');
 const [effect]=effects(file);assert.equal(effect.display,null,'the lower tier does not replace');assert.ok(JSON.parse(effect.variants_json).includes('Брюс Вилис'),'its variants are kept');
 // the reverse order: Wikidata arrives over a stored TMDB translation and replaces it
 const file2=world();const env2=await prime(file2);const wd=await next(env2,'wikidata');
 const r2=await stepWork(env2,{work:wd,deps:depsOf(file2,{readPerson:async()=>person({effective:tmdbStored()}),fetchImpl:respond(WD)}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(r2.outcome.reason,'written');assert.equal(effects(file2)[0].display,'Брюс Уиллис');assert.ok(JSON.parse(effects(file2)[0].variants_json).includes('Брюс Вилис'));
}
// owner precedence with alias-only addition
{
 const file=world();const env=await prime(file);const work=await next(env,'wikidata');
 const result=await stepWork(env,{work,deps:depsOf(file,{readPerson:async()=>person({effective:ownerStored('Мое имя')}),fetchImpl:respond(WD)}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.outcome.reason,'display_kept');const [effect]=effects(file);
 assert.equal(effect.display,null);assert.deepEqual(JSON.parse(effect.variants_json).sort(),['Bruce Willis','Брюс Вилис','Брюс Уиллис'].sort(),'the owner-protected display still receives the credible alias and original');
}
// Hangul: no Russian name from a verified entity -> originals and aliases are still persisted as variants and the outcome records the gap
{
 const file=world();const env=await prime(file);const work=await next(env,'tmdb');
 const result=await stepWork(env,{work,deps:depsOf(file,{fetchImpl:respond({id:62,name:'송강호',translations:{translations:[]},also_known_as:['송강호 (배우)']})}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.outcome.status,'complete_with_gaps');assert.deepEqual(result.outcome.gaps,['no_russian_name']);
 assert.deepEqual(JSON.parse(effects(file)[0].variants_json).sort(),['송강호','송강호 (배우)'].sort(),'Latin-only and non-Latin originals and aliases are persisted');assert.equal(effects(file)[0].display,null);
}
// failures: transport and 5xx retry with backoff; 404 is a proven absence; no key is non-applicable (not absence); same-source recovery
{
 const file=world();const env=await prime(file);let work=await next(env,'tmdb');
 let result=await stepWork(env,{work,deps:depsOf(file,{fetchImpl:async()=>{throw new TypeError('net');}}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.outcome.status,'due');assert.equal(result.outcome.failureClass,'transport');assert.ok(result.outcome.retryAt>AT);
 assert.deepEqual([state(file,'tmdb').status,state(file,'tmdb').failures,state(file,'tmdb').transport_streak],['due',1,1]);
 assert.equal(await next(env,'tmdb'),undefined,'backed off');
 const later='2026-12-05T10:02:00.000Z';
 work=(await Store.dueWork(env,{now:later,cohort:'history'})).find(w=>w.source==='tmdb'&&w.part==='name');
 result=await stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:later});
 assert.equal(result.status,'applied');assert.equal(state(file,'tmdb').status,'complete','the same source recovers on the next window');
}
{
 const file=world();const env=await prime(file);const work=await next(env,'tmdb');
 const result=await stepWork(env,{work,deps:depsOf(file,{fetchImpl:async()=>({status:404,ok:false,json:async()=>({})})}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.outcome.reason,'absent');assert.equal(state(file,'tmdb').status,'complete');
 const f2=world();const e2=await prime(f2);const w2=await next(e2,'tmdb');
 const r2=await stepWork(e2,{work:w2,deps:depsOf(f2,{readPerson:async()=>person({keys:{}})}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(r2.outcome.status,'not_applicable');assert.equal(r2.outcome.reason,'no_proven_key');assert.equal(r2.outcome.recheckAt,undefined,'a missing key is not a proven absence and has no long recheck');
 const f3=world();const e3=await prime(f3);const w3=await next(e3,'tmdb');
 assert.equal((await stepWork(e3,{work:w3,deps:depsOf(f3,{readPerson:async()=>null}),generation:7,leaseId:LEASE,now:AT})).outcome.reason,'person_gone');
}

// ---- the AI fallback ----
const aiFacts=async(over={})=>{
 const p={personId:'person:tmdb_actor/62',cohort:'history',effective:null,keys:{tmdb_person:'62',wikidata:'Q2680'},lookups:{tmdb:'done',wikidata:'absent'},original:'송강호',aliases:['Song Kang-ho'],revision:0,parentEpoch:0,planEpoch:0,...over};
 return p;
};
{
 const file=world();const env=await prime(file);
 let sent=0,sentBody='';
 const aiRunner=async(model,body)=>{sent++;sentBody=body.messages[1].content;const ids=[...sentBody.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);return {response:JSON.stringify(ids.map(id=>({id,ru:id==='person:tmdb_actor/62'?'Сон Кан Хо':null,confidence:'high'}))),usage:{prompt_tokens:200,completion_tokens:60}};};
 const personsIn=[
  await aiFacts(),
  await aiFacts({personId:'p:sufficient',effective:wdStored('Имя')}),
  await aiFacts({personId:'p:live',cohort:'live'}),
  await aiFacts({personId:'p:pending',lookups:{tmdb:'pending',wikidata:'done'}}),
  await aiFacts({personId:'p:nolookups',lookups:{}}),
  await aiFacts({personId:'p:noinventory',keys:{}}),
  await aiFacts({personId:'p:partialinventory',keys:{tmdb_person:'62'}}),
 ];
 const result=await stepAi(env,{persons:personsIn,deps:{aiRunner,commit:portOf(file)},generation:7,leaseId:LEASE,now:AT});
 assert.equal(sent,1);assert.ok(!/p:sufficient|p:live|p:pending|p:nolookups|p:noinventory|p:partialinventory/.test(sentBody),'only the eligible input is sent');
 assert.deepEqual(result.written,['person:tmdb_actor/62']);assert.equal(result.cost.known,true);
 assert.equal(result.inputDigest.length,64);
 assert.equal(effects(file).length,1);assert.equal(effects(file)[0].display,'Сон Кан Хо');assert.equal(effects(file)[0].unit_key,'enrich:pn:person:tmdb_actor/62:name:ai:'+PROMPT_VERSION);
 assert.deepEqual(state(file,'ai'),{status:'complete',reason:'written',failures:0,transport_streak:0,failure_class:null,retry_at:null,l:64});
 // replay: the terminal answer recorded in the state suppresses the same input (read from the state, not from a caller flag): nothing is sent, nothing repeated
 const replay=await stepAi(env,{persons:[await aiFacts()],deps:{aiRunner:async()=>{throw new Error('must not run');},commit:async()=>{throw new Error('no');}},generation:7,leaseId:LEASE,now:AT});
 assert.deepEqual(replay,{ran:false,reason:'none_eligible',skipped:1,settled:0,closed:0});
 // a deliberate new input (the original changed) is a new attempt and writes again
 const reply=async()=>({response:JSON.stringify([{id:'person:tmdb_actor/62',ru:'Сон Ганг Хо',confidence:'high'}]),usage:{prompt_tokens:1,completion_tokens:1}});
 const again=await stepAi(env,{persons:[await aiFacts({original:'宋康昊'})],deps:{aiRunner:reply,commit:portOf(file)},generation:7,leaseId:LEASE,now:AT});
 assert.deepEqual(again.written,['person:tmdb_actor/62']);assert.equal(effects(file).length,2);
}
// a validated AI answer replaces only a missing display (a dictionary-era stored row is no display since AIR-980) (an owner or credible name is never sent to AI) and carries model, prompt version, digest and the shape-only quality label
{
 const file=world();const env=await prime(file);let seen;
 const aiRunner=async()=>({response:JSON.stringify([{id:'person:tmdb_actor/62',ru:'Сон Кан Хо',confidence:'high'}]),usage:{prompt_tokens:10,completion_tokens:5}});
 const result=await stepAi(env,{persons:[await aiFacts({effective:bridgeStored('Старое')})],deps:{aiRunner,commit:async(e,input)=>{seen=input;return portOf(file)(e,input);}},generation:7,leaseId:LEASE,now:AT});
 assert.equal(seen.effect.display.value,'Сон Кан Хо');assert.equal(seen.effect.display.source,'ai');assert.equal(seen.effect.proof.model,DEFAULT_MODEL);assert.equal(seen.effect.proof.promptVersion,PROMPT_VERSION);assert.equal(seen.effect.proof.quality,'shape_only');assert.equal(seen.effect.proof.inputDigest.length,64);
 assert.equal(seen.guards.personRevision,0);assert.equal(seen.guards.parentEpoch,0);
 assert.deepEqual(result.written,['person:tmdb_actor/62']);
}
// partial batch: a null of the cheap model is retried, an unanswered item gets a retry outcome, a stale parent epoch writes nothing
{
 const file=world();const env=await prime(file);
 exec(file,"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/63','tmdb_actor/63',1,'"+AT+"'),('person:tmdb_actor/64','tmdb_actor/64',1,'"+AT+"');");
 await prime(file);
 const ids=['person:tmdb_actor/62','person:tmdb_actor/63','person:tmdb_actor/64'];
 const aiRunner=async()=>({response:JSON.stringify([{id:ids[0],ru:'Сон Кан Хо',confidence:'high'},{id:ids[1],ru:null,confidence:'high'}])});
 const persons=await Promise.all(ids.map((personId,i)=>aiFacts({personId,original:['송강호','周润发','渡辺謙'][i],aliases:[]})));
 const result=await stepAi(env,{persons,deps:{aiRunner,commit:portOf(file)},generation:7,leaseId:LEASE,now:AT});
 assert.deepEqual(result.written,[ids[0]]);assert.equal(result.cost.known,false,'a response without usage reports unknown cost, not zero');
 const rows=sql(file,"SELECT person_id,status,reason FROM person_enrichment_state WHERE part='name' AND source='ai' ORDER BY person_id");
 assert.deepEqual(rows,[{person_id:ids[0],status:'complete',reason:'written'},{person_id:ids[1],status:'due',reason:'model_null'},{person_id:ids[2],status:'due',reason:'unanswered'}]);
 assert.ok(sql(file,"SELECT retry_at FROM person_enrichment_state WHERE person_id='"+ids[2]+"' AND source='ai'")[0].retry_at>AT);
 // stale parent epoch (a membership change moved the Person since the facts were read): neither the effect nor a state outcome is written
 const file2=world();const env2=await prime(file2);
 const stale=await stepAi(env2,{persons:[await aiFacts({parentEpoch:9})],deps:{aiRunner:async()=>({response:JSON.stringify([{id:'person:tmdb_actor/62',ru:'Сон Кан Хо',confidence:'high'}])}),commit:portOf(file2)},generation:7,leaseId:LEASE,now:AT});
 assert.deepEqual(stale.written,[]);assert.equal(effects(file2).length,0);assert.equal(sql(file2,"SELECT COUNT(*) n FROM person_enrichment_state WHERE source='ai'")[0].n,0);
}

// AIR-1003: the chat-completion shape of the configured model writes the name; a response that cannot be read is recorded with its reason, retried after the backoff and logged without payload or names
{
 const file=world();const env=await prime(file);
 const completion=(content,finish_reason)=>({choices:[{index:0,message:{role:'assistant',content,refusal:null},finish_reason}],usage:{prompt_tokens:200,completion_tokens:120}});
 const answer=JSON.stringify([{id:'person:tmdb_actor/62',ru:'Сон Кан Хо',confidence:'high'}]);
 const step=async(output,now)=>stepAi(env,{persons:[await aiFacts()],deps:{aiRunner:async()=>output,commit:portOf(file)},generation:7,leaseId:LEASE,now});
 const logged=[];const warn=console.warn;console.warn=line=>logged.push(String(line));
 let cut,done;
 try{cut=await step(completion(null,'length'),AT);done=await step(completion(answer,'stop'),'2026-12-05T10:30:00.000Z');}finally{console.warn=warn;}
 assert.equal(cut.unusable,'truncated');assert.equal(done.unusable,null);
 assert.deepEqual(logged.map(line=>JSON.parse(line)),[{event:'person_ai_batch_unusable',reason:'truncated',model:DEFAULT_MODEL,items:1,outputTokens:120}]);
 assert.deepEqual(done.written,['person:tmdb_actor/62'],'the row a cut answer left due is written by the next readable answer');
 assert.equal(state(file,'ai').status,'complete');assert.equal(effects(file)[0].display,'Сон Кан Хо');
}

// AIR-1003: the attempt cap. Five readable answers close the row; broken responses and failures of the old parser are not attempts
{
 const file=world();const env=await prime(file);
 const id='person:tmdb_actor/62';
 const usage={prompt_tokens:1,completion_tokens:1};
 let calls=0,hour=0;
 const step=async(response,facts={})=>stepAi(env,{persons:[await aiFacts(facts)],deps:{aiRunner:async()=>{calls++;return {response,usage};},commit:portOf(file)},generation:7,leaseId:LEASE,now:new Date(Date.parse(AT)+(hour++)*60e3).toISOString()});
 const row=()=>sql(file,"SELECT status,reason,failures,gaps_json,retry_at FROM person_enrichment_state WHERE source='ai'")[0];
 const low=JSON.stringify([{id,ru:'Сон Кан Хо',confidence:'low'}]);
 const warn=console.warn;const logged=[];console.warn=line=>logged.push(line);
 try{
  // a row as the broken parser left it: many failures, no attempt count
  await step('not json');
  sql(file,"UPDATE person_enrichment_state SET failures=7,gaps_json=NULL,reason='unanswered' WHERE source='ai'");
  for(let i=0;i<6;i++)assert.equal((await step('not json')).exhausted,0);
  assert.deepEqual([row().status,row().failures,row().gaps_json],['due',13,'["broken:6"]'],'broken responses keep the backoff and count no attempt');
  await assert.rejects(async()=>stepAi(env,{persons:[await aiFacts()],deps:{aiRunner:async()=>{throw new Error('down');},commit:portOf(file)},generation:7,leaseId:LEASE,now:AT}),/down/);
  assert.equal(row().gaps_json,'["broken:6"]','a thrown runner records nothing');
  logged.length=0;
  for(const [i,answer] of [low,'[]',JSON.stringify([{id,ru:'Song',confidence:'high'}]),low].entries()){
   const result=await step(answer);
   assert.equal(result.unusable,null);assert.deepEqual([row().status,row().gaps_json],['due',JSON.stringify(['attempts:'+(i+1),'broken:6','strong'])]);
  }
  assert.deepEqual(logged,[],'a low-confidence or unanswered single retry is not a broken response');
  const fifth=await step(low);
  assert.equal(fifth.exhausted,1);
  assert.deepEqual([row().status,row().reason,row().gaps_json,row().retry_at],['complete_with_gaps','model_exhausted','["model_exhausted","attempts:5","broken:6","strong"]',null]);
  const asked=calls;
  assert.equal((await step(low)).reason,'none_eligible');assert.equal(calls,asked,'never asked again');
  // a re-arm with the same input reopens the row and closes it again without a call
  const rearm=()=>sql(file,"UPDATE person_enrichment_state SET status='due',reason='causal_rearm',failures=0,retry_at=NULL,revision=revision+1 WHERE source='ai'");
  rearm();
  assert.equal((await step(low)).closed,1);assert.equal(calls,asked);assert.equal(row().reason,'model_exhausted');
  // a changed input starts a fresh count, and the written row keeps its attempt number
  rearm();
  await step(low,{original:'송강호 배우'});
  assert.equal(calls,asked+1);assert.equal(row().gaps_json,'["attempts:1"]');
  const written=await step(JSON.stringify([{id,ru:'Сон Кан Хо',confidence:'high'}]),{original:'송강호 배우'});
  assert.deepEqual(written.writtenByAttempt,{2:1});
  assert.deepEqual([row().status,row().gaps_json],['complete','["attempts:2","strong"]']);
 }finally{console.warn=warn;}
}

// AIR-1003: the second cap. Twenty broken answers to a request for one Person close the row with their own reason; a thrown runner and a broken batch of several count for nobody
{
 const file=world();const env=await prime(file);
 exec(file,"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/63','tmdb_actor/63',1,'"+AT+"');");
 await prime(file);
 const id='person:tmdb_actor/62',ids=[id,'person:tmdb_actor/63'];
 let calls=0,hour=0;
 const completion=(content,finish_reason='stop',refusal=null)=>({choices:[{index:0,message:{role:'assistant',content,refusal},finish_reason}]});
 const step=async(output,{people=[id],facts={}}={})=>stepAi(env,{persons:await Promise.all(people.map(personId=>aiFacts({personId,...facts}))),deps:{aiRunner:async()=>{calls++;if(output instanceof Error)throw output;return output;},commit:portOf(file)},generation:7,leaseId:LEASE,now:new Date(Date.parse(AT)+(hour++)*60e3).toISOString()});
 const row=(personId=id)=>sql(file,"SELECT status,reason,gaps_json,retry_at FROM person_enrichment_state WHERE source='ai' AND person_id='"+personId+"'")[0];
 const warn=console.warn;console.warn=()=>{};
 try{
  await step(completion('Sorry'),{people:ids});
  assert.deepEqual(ids.map(personId=>row(personId).gaps_json),[null,null],'a broken batch of several counts for nobody');
  await assert.rejects(()=>step(new Error('down')),/down/);
  const broken=[completion('Sorry'),completion('[{"id":"x","ru":"Икс","confidence":"high"}]'),completion('[{"id"'),completion(null,'length'),completion(null,'stop','no'),completion(null,'content_filter'),completion('[{"id":"'+id+'","name_ru":"Икс","confidence":"high"}]')];
  for(let i=0;i<19;i++){
   const result=await step(broken[i%broken.length]);
   assert.equal(result.brokenExhausted,0);assert.deepEqual([row().status,row().gaps_json],['due',JSON.stringify(['broken:'+(i+1)])]);
  }
  const last=await step(completion('Sorry'));
  assert.deepEqual([last.brokenExhausted,last.exhausted],[1,0],'counted apart from the answered cap');
  assert.deepEqual([row().status,row().reason,row().gaps_json,row().retry_at],['complete_with_gaps','model_broken_exhausted','["model_broken_exhausted","broken:20"]',null]);
  const asked=calls;
  const rearm=()=>sql(file,"UPDATE person_enrichment_state SET status='due',reason='causal_rearm',failures=0,retry_at=NULL,revision=revision+1 WHERE source='ai' AND person_id='"+id+"'");
  rearm();
  assert.equal((await step(completion('Sorry'))).closed,1);assert.equal(calls,asked,'the same input is not asked again');assert.equal(row().reason,'model_broken_exhausted');
  rearm();
  await step(completion('Sorry'),{facts:{original:'송강호 배우'}});
  assert.equal(row().gaps_json,'["broken:1"]','a changed input starts again');
 }finally{console.warn=warn;}
}

// ---- review residuals: original-only acquisition, malformed vs missing, AI outcome contract ----
// original-only: a verified entity with just its original name keeps that original (variant) and records a gap; nothing is lost
{
 const file=world();const env=await prime(file);const work=await next(env,'tmdb');
 const result=await stepWork(env,{work,deps:depsOf(file,{fetchImpl:respond({id:62,name:'Bruce Willis',also_known_as:[],translations:{translations:[]}})}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.status,'applied');assert.equal(result.outcome.status,'complete_with_gaps');assert.deepEqual(result.outcome.gaps,['no_russian_name']);
 assert.deepEqual(JSON.parse(effects(file)[0].variants_json),['Bruce Willis']);assert.equal(effects(file)[0].display,null);
 // Wikidata: an English label alone is kept too, a marked-missing entity is a genuine absence, a body without labels is malformed
 const f2=world();const e2=await prime(f2);const w2=await next(e2,'wikidata');
 const r2=await stepWork(e2,{work:w2,deps:depsOf(f2,{fetchImpl:respond({entities:{Q2680:{id:'Q2680',labels:{en:{value:'Bruce Willis'}}}}})}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(r2.outcome.status,'complete_with_gaps');assert.deepEqual(JSON.parse(effects(f2)[0].variants_json),['Bruce Willis']);
 const f3=world();const e3=await prime(f3);const w3=await next(e3,'wikidata');let committed=0;
 const r3=await stepWork(e3,{work:w3,deps:depsOf(f3,{fetchImpl:respond({entities:{Q2680:{id:'Q2680',missing:''}}}),commit:async()=>{committed++;return {status:'applied'};}}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(r3.outcome.reason,'absent');assert.equal(committed,0);assert.equal(state(f3,'wikidata').status,'complete');
 for(const body of [{id:62},{entities:{Q2680:{id:'Q2680'}}}]){
  const f4=world();const e4=await prime(f4);const source=body.entities?'wikidata':'tmdb';const w4=await next(e4,source);
  const r4=await stepWork(e4,{work:w4,deps:depsOf(f4,{fetchImpl:respond(body)}),generation:7,leaseId:LEASE,now:AT});
  assert.equal(r4.outcome.status,'deferred_repair',JSON.stringify(body));assert.equal(effects(f4).length,0);
 }
}
// AI: a LATE null/retry response cannot overwrite an accepted answer (the guards carry the row revision), and every outcome goes through the port
{
 const file=world();const env=await prime(file);let seenGuards=[];
 const accept=()=>({response:JSON.stringify([{id:'person:tmdb_actor/62',ru:'Сон Кан Хо',confidence:'high'}]),usage:{prompt_tokens:1,completion_tokens:1}});
 const portSpy=(inner)=>async(e,input)=>{seenGuards.push(input.guards);return inner(e,input);};
 // the accepted answer lands while a slower attempt of the same input is still in flight; that attempt then answers null
 const slow=stepAi(env,{persons:[await aiFacts()],deps:{aiRunner:async()=>{
  await stepAi(env,{persons:[await aiFacts()],deps:{aiRunner:async()=>accept(),commit:portSpy(portOf(file))},generation:7,leaseId:LEASE,now:AT});
  return {response:JSON.stringify([{id:'person:tmdb_actor/62',ru:null,confidence:'low'}]),usage:{prompt_tokens:1,completion_tokens:1}};
 },commit:portSpy(portOf(file))},generation:7,leaseId:LEASE,now:AT});
 const late=await slow;
 assert.deepEqual(late.results.map(r=>r.status),['guarded_out'],'the late null is guarded out');
 assert.equal(state(file,'ai').status,'complete');assert.equal(state(file,'ai').reason,'written','the accepted answer stands');
 assert.equal(effects(file).length,1);
 assert.ok(seenGuards.every(g=>'aiRevision' in g&&'personRevision' in g&&'parentEpoch' in g),'every outcome carries the guard facts');
}
// AI: the same failed attempt delivered twice counts once; a failed item is NOT suppressed (a due row is not an answer) and is retried later; lost acknowledgment recovers
{
 const file=world();const env=await prime(file);
 const unanswered=()=>({response:'[]',usage:{prompt_tokens:1,completion_tokens:0}});
 const facts=await aiFacts();
 const two=await Promise.all([stepAi(env,{persons:[facts],deps:{aiRunner:async()=>unanswered(),commit:portOf(file)},generation:7,leaseId:LEASE,now:AT}),stepAi(env,{persons:[facts],deps:{aiRunner:async()=>unanswered(),commit:portOf(file)},generation:7,leaseId:LEASE,now:AT})]);
 assert.ok(two.every(r=>r.ran));assert.equal(state(file,'ai').failures,1,'two concurrent attempts of the same snapshot count one failure');assert.equal(state(file,'ai').status,'due');
 const later='2026-12-05T10:30:00.000Z';
 const retried=await stepAi(env,{persons:[facts],deps:{aiRunner:async()=>({response:JSON.stringify([{id:'person:tmdb_actor/62',ru:'Сон Кан Хо',confidence:'high'}]),usage:{prompt_tokens:1,completion_tokens:1}}),commit:portOf(file,{afterCommit:()=>{throw new Error('lost response');}})},generation:7,leaseId:LEASE,now:later}).catch(error=>error);
 assert.match(String(retried.message),/lost response/);
 assert.equal(state(file,'ai').status,'complete','the failed item was retried, not suppressed, and the commit landed');
 const replay=await stepAi(env,{persons:[facts],deps:{aiRunner:async()=>{throw new Error('must not run');},commit:async()=>{throw new Error('no');}},generation:7,leaseId:LEASE,now:later});
 assert.equal(replay.reason,'none_eligible','after the lost acknowledgment nothing is repeated');assert.equal(effects(file).length,1);
}

// ---- shared-policy readback: what the writer persists is exactly what the shared leaf accepts ----
{
 const file=world();const env=await prime(file);const work=await next(env,'tmdb');
 await stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:AT});
 const rows=facts(file);const byValue=Object.fromEntries(rows.map(r=>[r.value,r]));
 const display=candidateOfFact(byValue['Брюс Вилис'].fact);
 assert.equal(byValue['Брюс Вилис'].role,'display');assert.equal(tierOf(display),'tmdb_ru_translation');
 assert.equal(byValue['Брюс Вилис'].fact.provenance.proof.key,'62');assert.equal(byValue['Брюс Вилис'].fact.provenance.proof.responseDigest.length,64,'the identity-verified response proof is persisted');
 assert.equal(byValue['Брюс Вилис'].language,'ru','value-bound Russian language evidence');
 assert.equal(tierOf(candidateOfFact(byValue['Брюс Уиллис (AKA)'].fact)),'tmdb_aka');
 assert.equal(candidateOfFact(byValue['Bruce Willis'].fact),null,'an original is kept as a searchable variant, never a name');
 assert.equal(decideName({candidates:rows.map(r=>candidateOfFact(r.fact))}).display.value,'Брюс Вилис','the normalized readback decides the same display');
 // tampering with the stored value breaks the value binding of an AI name
 const f2=world();const e2=await prime(f2);
 const ai=await stepAi(e2,{persons:[await aiFacts()],deps:{aiRunner:async()=>({response:JSON.stringify([{id:'person:tmdb_actor/62',ru:'Сон Кан Хо',confidence:'high'}]),usage:{prompt_tokens:1,completion_tokens:1}}),commit:portOf(f2)},generation:7,leaseId:LEASE,now:AT});
 assert.deepEqual(ai.written,['person:tmdb_actor/62']);
 const [aiRow]=facts(f2);const aiCandidate=candidateOfFact(aiRow.fact);
 assert.equal(tierOf(aiCandidate),'ai');assert.equal(aiRow.fact.provenance.acceptedValue,'Сон Кан Хо');assert.equal(aiRow.fact.provenance.inputDigest.length,64);assert.equal(aiRow.fact.provenance.model,DEFAULT_MODEL);assert.equal(aiRow.fact.provenance.promptVersion,PROMPT_VERSION);
 assert.equal(candidateOfFact({...aiRow.fact,value:'Чужое имя'}),null,'a changed value no longer matches the accepted value');
 assert.equal(candidateOfFact({...aiRow.fact,provenance:{...aiRow.fact.provenance,inputDigest:undefined}}),null);
 // Wikidata: the persisted label carries the verified entity proof
 const f3=world();const e3=await prime(f3);const wd=await next(e3,'wikidata');
 await stepWork(e3,{work:wd,deps:depsOf(f3,{fetchImpl:respond(WD)}),generation:7,leaseId:LEASE,now:AT});
 const label=facts(f3).find(r=>r.role==='display');assert.equal(tierOf(candidateOfFact(label.fact)),'wikidata_ru_label');assert.equal(label.fact.provenance.proof.key,'Q2680');
 // an Latin AKA is persisted as a variant and is not a name (no Russian language evidence, no display)
 const f4=world();const e4=await prime(f4);const w4=await next(e4,'tmdb');
 await stepWork(e4,{work:w4,deps:depsOf(f4,{fetchImpl:respond({id:62,name:'송강호',translations:{translations:[]},also_known_as:['Song Kang-ho']})}),generation:7,leaseId:LEASE,now:AT});
 const latin=facts(f4).find(r=>r.value==='Song Kang-ho');assert.equal(latin.role,'variant');assert.equal(latin.language,null);assert.equal(candidateOfFact(latin.fact),null);
 // an UNVERIFIED stored label (no response proof) neither blocks the AI fallback nor protects a stored display
 const f5=world();const e5=await prime(f5);
 const unverified=storedFact({source:'wikidata',value:'Имя',language:'ru',provenance:{kind:'ru_label'}});
 const r5=await stepAi(e5,{persons:[await aiFacts({effective:unverified})],deps:{aiRunner:async()=>({response:JSON.stringify([{id:'person:tmdb_actor/62',ru:'Сон Кан Хо',confidence:'high'}]),usage:{prompt_tokens:1,completion_tokens:1}}),commit:portOf(f5)},generation:7,leaseId:LEASE,now:AT});
 assert.deepEqual(r5.written,['person:tmdb_actor/62']);assert.equal(facts(f5).find(r=>r.role==='display').value,'Сон Кан Хо');
 // typed-key inventory: empty strings are not proven absence
 const f6=world();const e6=await prime(f6);
 const r6=await stepAi(e6,{persons:[await aiFacts({keys:{tmdb_person:'',wikidata:''}})],deps:{aiRunner:async()=>{throw new Error('must not run');},commit:async()=>{throw new Error('no');}},generation:7,leaseId:LEASE,now:AT});
 assert.equal(r6.reason,'none_eligible');
}
// Owner decision 2026-12-25 (ADR 0236 amendment): the first ask is the cheap model, a repeated one the stronger model with its own request shape; the input digest does not move, so the counts keep growing to the cap
{
 const file=world();const env=await prime(file);
 const id='person:tmdb_actor/62';
 const asked=[];let hour=0;
 const step=async(ru,confidence='high')=>stepAi(env,{persons:[await aiFacts()],deps:{aiRunner:async(model,body)=>{asked.push([model,body.reasoning_effort??null,body.chat_template_kwargs??null]);return {response:JSON.stringify([{id,ru,confidence}]),usage:{prompt_tokens:100,completion_tokens:10}};},commit:portOf(file)},generation:7,leaseId:LEASE,now:new Date(Date.parse(AT)+(hour++)*60e3).toISOString()});
 const row=()=>sql(file,"SELECT status,reason,gaps_json,source_version FROM person_enrichment_state WHERE source='ai'")[0];
 const first=await step('Сон','low');
 const digest=row().source_version;
 assert.deepEqual([first.strongAsked,row().status,row().gaps_json],[0,'due','["attempts:1"]']);
 for(let i=2;i<=5;i++){const result=await step('Сон','low');assert.equal(result.strongAsked,1);assert.equal(result.cost.usd,(100*0.3+10*1.2)/1e6,'priced by the model asked');assert.equal(row().source_version,digest);}
 assert.deepEqual([row().status,row().reason,row().gaps_json],['complete_with_gaps','model_exhausted','["model_exhausted","attempts:5","strong"]']);
 assert.equal((await step('Сон Кан Хо')).reason,'none_eligible');
 assert.deepEqual(asked,[[DEFAULT_MODEL,null,{enable_thinking:false}],...Array(4).fill([STRONG_MODEL,'none',null])]);
}

// names refused before the stronger model existed are asked exactly once more, without a reset write; whatever the answer, the row is closed for good
{
 const id='person:tmdb_actor/62';
 for(const [reason,gaps] of [['model_null','["model_null","attempts:1"]'],['model_exhausted','["model_exhausted","attempts:5"]']]){
  for(const [ru,confidence,expected] of [['Сон Кан Хо','high',['complete','written']],[null,'high',['complete_with_gaps',reason]],['Сон Кан Хо','low',['complete_with_gaps',reason]]]){
   const file=world();const env=await prime(file);const asked=[];
   const step=async(answer)=>stepAi(env,{persons:[await aiFacts()],deps:{aiRunner:async model=>{asked.push(model);return answer;},commit:portOf(file)},generation:7,leaseId:LEASE,now:AT});
   const reply=(value,level)=>({response:JSON.stringify([{id,ru:value,confidence:level}])});
   await step(reply('Сон','low'));
   sql(file,"SELECT 1");
   exec(file,"UPDATE person_enrichment_state SET status='complete_with_gaps',reason='"+reason+"',gaps_json='"+gaps+"',retry_at=NULL,failures=0 WHERE source='ai';");
   // a broken single answer is not the one ask: it is counted and the row stays closed and selectable
   await step({response:'Sorry'});
   const kept=sql(file,"SELECT status,reason,gaps_json FROM person_enrichment_state WHERE source='ai'")[0];
   assert.deepEqual([kept.status,kept.reason,kept.gaps_json.includes('"broken:1"'),kept.gaps_json.includes('strong')],['complete_with_gaps',reason,true,false]);
   await step(reply(ru,confidence));
   const done=sql(file,"SELECT status,reason,gaps_json FROM person_enrichment_state WHERE source='ai'")[0];
   assert.deepEqual([done.status,done.reason,done.gaps_json.includes('"strong"')],[...expected,true]);
   assert.equal((await step(reply('Сон Кан Хо','high'))).reason,'none_eligible');
   assert.deepEqual(asked,[DEFAULT_MODEL,STRONG_MODEL,STRONG_MODEL]);
  }
 }
}
console.log('person enrichment producer: ok');
