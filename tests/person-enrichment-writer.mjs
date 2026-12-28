// AIR-756: the production writer port of Person Enrichment (src/person-enrichment-writer.js) against the REAL fenced writers on scratch SQLite: the name effect, the guarded outcome, the Person revision bump and the
// applied receipt are ONE batch. Providers are injected; no network, no model, no production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Members from '../src/canonical-person-store.js';
import * as Membership from '../src/canonical-person-membership.js';
import * as Store from '../src/person-enrichment-store.js';
import {stepWork,stepAi} from '../src/person-enrichment-producer.js';
import {commitPersonEnrichment} from '../src/person-enrichment-writer.js';
import {candidateOfFact,sufficient} from '../src/person-enrichment-plan.js';

const AT='2026-12-05T10:00:00.000Z',LEASE='lease-1',PID='person:tmdb_actor/62';
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout);};
const base=migrated(65);let n=0;
const envOf=file=>({DB:d1Standin(file)});
const rev=file=>Number(sql(file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${PID}'),0) r`)[0].r);
const world=async({scope=true}={})=>{
 const file=base.replace(/\.sqlite$/,'-w'+(n++)+'.sqlite');fs.copyFileSync(base,file);
 exec(file,`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`);
 if(scope)exec(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${AT}');`);
 exec(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',7,3,'${AT}','owner');INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('person_enrichment','${LEASE}','2026-12-05T12:00:00.000Z','${AT}');INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${PID}','tmdb_actor/62',1,'${AT}');`);
 exec(file,BASELINE);
 await Members.writeRecordEvidence(envOf(file),{at:AT,personId:PID,expectedRevision:0,records:[{recordId:PID,source:'tmdb',externalIds:[{scheme:'tmdb_person',value:'62',trusted:true,source:'tmdb',obtained:'credit',observedAt:AT}],aliases:[{value:'Bruce Willis',source:'tmdb',type:'credit',observedAt:AT}],credits:[]}]});
 return file;
};
const prime=async file=>{const env=envOf(file);for(const signal of await Store.runnableSignals(env,{now:AT}))await Store.consumeSignal(env,{signal,generation:7,leaseId:LEASE,now:AT});return env;};
const next=async(env,source)=>(await Store.dueWork(env,{now:AT,cohort:'history'})).find(w=>w.source===source&&w.part==='name');
const state=(file,source,part='name')=>sql(file,`SELECT status,reason,failures FROM person_enrichment_state WHERE person_id='${PID}' AND part='${part}' AND source='${source}'`)[0];
const respond=body=>async()=>({status:200,ok:true,json:async()=>body});
const TMDB={id:62,name:'Bruce Willis',translations:{translations:[{iso_639_1:'ru',data:{name:'Брюс Вилис'}}]},also_known_as:['Брюс Уиллис (AKA)'],external_ids:{wikidata_id:'Q2680'}};
const readPerson=file=>async()=>({keys:{tmdb_person:'62'},original:'Bruce Willis',effective:null,revision:rev(file)});
const depsOf=(file,over={})=>({readPerson:readPerson(file),commit:(env,input)=>commitPersonEnrichment(env,input),fetchImpl:respond(TMDB),...over});
const sources=file=>sql(file,'SELECT person_id,source,value,source_version,request_id,observed_at,provenance_json FROM person_localization_source ORDER BY source');
const aliases=file=>sql(file,"SELECT record_id,value,source,type,language FROM person_record_alias WHERE kind='name' ORDER BY value,source");
const receipts=file=>sql(file,"SELECT operation,state,planned_revision,applied_revision FROM canonical_write_receipt WHERE operation='person_enrichment_name' ORDER BY request_id");

// applied: display, variants, outcome, revision bump and receipt in one batch; the stored display reads back through the shared policy; a replay is a noop
{
 const file=await world();const env=await prime(file);const work=await next(env,'tmdb');const before=rev(file);
 const result=await stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.status,'applied');assert.equal(result.recorded,true);
 assert.equal(state(file,'tmdb').status,'complete');
 assert.equal(rev(file),before+1,'the Person revision moved once');
 assert.deepEqual(receipts(file).map(r=>[r.state,Number(r.applied_revision)]),[['applied',before+1]]);
 const [row]=sources(file);
 assert.equal(row.value,'Брюс Вилис');assert.equal(row.source,'tmdb');assert.equal(row.person_id,PID);assert.equal(row.observed_at,AT);
 const fact={recordId:PID,origin:'source',status:null,authority:null,source:row.source,value:row.value,language:'ru',provenance:JSON.parse(row.provenance_json),observedAt:row.observed_at};
 assert.ok(candidateOfFact(fact),'the stored row is mapped back to a candidate by the shared policy');assert.ok(sufficient(candidateOfFact(fact)));
 assert.deepEqual(aliases(file).map(a=>a.value).sort(),['Bruce Willis','Брюс Уиллис (AKA)'].sort(),'AKA and original are aliases of the carrier record');
 assert.ok(aliases(file).every(a=>a.record_id===PID));
 // identical plan again: the receipt is applied, the same request id is a noop and nothing is repeated
 const again=await stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:AT});
 assert.equal(again.status,'guarded_out','the outcome moved the state row, so the old plan is guarded out (the revision fence)');
 assert.equal(rev(file),before+1);assert.deepEqual(receipts(file).map(r=>r.state).sort(),['applied','failed'],'the refused attempt leaves a failed receipt, never a second applied one');
}
// direct replay of the SAME input after a lost acknowledgment: noop, nothing repeated, revision unmoved
{
 const file=await world();const env=await prime(file);const work=await next(env,'tmdb');let kept=null;
 await stepWork(env,{work,deps:depsOf(file,{commit:async(e,input)=>{kept=input;return commitPersonEnrichment(e,input);}}),generation:7,leaseId:LEASE,now:AT});
 const revision=rev(file);
 const noop=await commitPersonEnrichment(env,kept);
 assert.equal(noop.status,'noop');assert.equal(rev(file),revision);assert.equal(receipts(file).length,1);assert.equal(sources(file).length,1);
}
// guarded out: a causal change armed between plan and commit writes NEITHER the effect NOR the outcome NOR a revision; a stale generation likewise
{
 const file=await world();const env=await prime(file);const work=await next(env,'tmdb');const before=rev(file);
 const armed=async(e,input)=>{exec(file,"INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_changed','"+PID+"','','',1,'pending','"+AT+"');");return commitPersonEnrichment(e,input);};
 const result=await stepWork(env,{work,deps:depsOf(file,{commit:armed}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.status,'guarded_out');assert.equal(result.recorded,false);
 assert.deepEqual([sources(file).length,aliases(file).length,rev(file)],[0,1,before]);
 assert.equal(state(file,'tmdb').status,'due');assert.deepEqual(receipts(file).map(r=>r.state),['failed']);
 const file2=await world();const env2=await prime(file2);const work2=await next(env2,'tmdb');
 const stale=await stepWork(env2,{work:work2,deps:depsOf(file2),generation:6,leaseId:LEASE,now:AT});
 assert.equal(stale.status,'guarded_out');assert.equal(sources(file2).length,0);assert.equal(state(file2,'tmdb').status,'due');
}
// a Person that moved after it was read: the revision fence refuses the whole batch
{
 const file=await world();const env=await prime(file);const work=await next(env,'tmdb');
 const moved=async(e,input)=>{exec(file,`UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${PID}'`);return commitPersonEnrichment(e,input);};
 const result=await stepWork(env,{work,deps:depsOf(file,{commit:moved}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.status,'guarded_out');assert.equal(sources(file).length,0);assert.equal(state(file,'tmdb').status,'due');
}
// no member record carries the key any more: nothing is written and the unit is planned again
{
 const file=await world();const env=await prime(file);const work=await next(env,'wikidata');
 const result=await stepWork(env,{work,deps:depsOf(file,{readPerson:async()=>({keys:{wikidata:'Q2680'},original:'Bruce Willis',effective:null,revision:rev(file)}),fetchImpl:respond({entities:{Q2680:{id:'Q2680',labels:{ru:{value:'Брюс Уиллис'},en:{value:'Bruce Willis'}},aliases:{}}}})}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.status,'guarded_out');assert.equal(sources(file).length,0);
}
// the marker is not open: the port throws and never reads as a success; the unit stays due
{
 const file=await world();const env=await prime(file);const work=await next(env,'tmdb');
 exec(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 await assert.rejects(()=>stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:AT}));
 assert.equal(sources(file).length,0);assert.equal(state(file,'tmdb').status,'due');
}
// a malformed effect is a refusal, never a database CHECK reported as a guard
{
 const file=await world();const env=await prime(file);
 const input={personId:PID,unitKey:'u',requestId:'a'.repeat(64),at:AT,source:'tmdb',guards:{personRevision:rev(file)},outcomeStatement:['SELECT 1',[]],effect:{display:{value:'X',source:'Owner',kind:'x',language:'ru',provenance:{}},variants:[],original:null,sourceVersion:'v'}};
 await assert.rejects(()=>commitPersonEnrichment(env,input),{code:'film_person_invalid'});
 await assert.rejects(()=>commitPersonEnrichment(env,{...input,effect:{...input.effect,display:{...input.effect.display,source:'tmdb',language:'rus'}}}),{code:'film_person_invalid'});
}
// the AI fallback through the real port: an accepted name is a source row `ai` with the validated proof, a model null is a state-only outcome (no canonical fact, no receipt, no revision)
{
 const aiFacts=(over={})=>({personId:PID,cohort:'history',effective:null,keys:{tmdb_person:'62',wikidata:'Q2680'},lookups:{tmdb:'done',wikidata:'absent'},original:'송강호',aliases:['Song Kang-ho'],revision:0,parentEpoch:0,planEpoch:0,...over});
 const runner=ru=>async(model,body)=>{const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);return {response:JSON.stringify(ids.map(id=>({id,ru,confidence:'high'}))),usage:{prompt_tokens:200,completion_tokens:60}};};
 const file=await world();const env=await prime(file);const before=rev(file);
 const result=await stepAi(env,{persons:[aiFacts({revision:before})],deps:{aiRunner:runner('Сон Кан Хо'),commit:(e,input)=>commitPersonEnrichment(e,input)},generation:7,leaseId:LEASE,now:AT});
 assert.deepEqual(result.written,[PID]);
 const row=sources(file).find(r=>r.source==='ai');assert.equal(row.value,'Сон Кан Хо');
 const provenance=JSON.parse(row.provenance_json);assert.equal(provenance.validated,true);assert.equal(provenance.acceptedValue,'Сон Кан Хо');assert.equal(rev(file),before+1);
 assert.ok(candidateOfFact({recordId:PID,origin:'source',status:null,authority:null,source:'ai',value:row.value,language:'ru',provenance,observedAt:row.observed_at}),'the stored AI name maps back through the shared policy');
 const file2=await world();const env2=await prime(file2);const before2=rev(file2);
 const nul=await stepAi(env2,{persons:[aiFacts({revision:before2})],deps:{aiRunner:runner(null),commit:(e,input)=>commitPersonEnrichment(e,input)},generation:7,leaseId:LEASE,now:AT});
 assert.equal(nul.results[0].status,'applied');assert.equal(state(file2,'ai').status,'due');
 const final=await stepAi(env2,{persons:[aiFacts({revision:before2})],deps:{aiRunner:runner(null),commit:(e,input)=>commitPersonEnrichment(e,input)},generation:7,leaseId:LEASE,now:AT});
 assert.equal(final.results[0].status,'applied');assert.equal(state(file2,'ai').status,'complete_with_gaps');
 assert.deepEqual([sources(file2).length,rev(file2),receipts(file2).length],[0,before2,0],'a state-only outcome writes no canonical fact and no receipt');
}
// P1 (review of #1330): an AI name over SEVERAL member records is a Person-level fact with a scope; after a legitimate detach it is the name of NEITHER resulting Person
{
 const LA='person:actor/bruce-willis',AI_RU='Брюс Уиллис';
 const file=await world();const env=envOf(file);
 exec(file,`INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${LA}','actor/bruce-willis',1,'${AT}');`);
 const credit=[{filmId:'film:tmdb:1',role:'actor',source:'tmdb',sourceOrdinal:0,observedAt:AT}];
 await Members.writeRecordEvidence(env,{at:AT,personId:PID,expectedRevision:rev(file),records:[{recordId:PID,source:'tmdb',credits:credit}]});
 await Members.writeRecordEvidence(env,{at:AT,personId:LA,expectedRevision:0,records:[{recordId:LA,source:'letterboxd',externalIds:[{scheme:'letterboxd_person',value:'bruce-willis',trusted:true,source:'letterboxd',obtained:'credit',observedAt:AT}],aliases:[{value:'Bruce Willis',source:'letterboxd',type:'credit',observedAt:AT}],credits:credit}]});
 const revs=id=>Number(sql(file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r);
 const merged=await Membership.mergePersons(env,{mergeId:'m:both',personIds:[PID,LA],expectedRevisions:{[PID]:revs(PID),[LA]:revs(LA)},basis:'co_credit',evidence:{note:'fixture'},at:AT});
 const survivor=merged.survivor||merged.personId||merged.id;
 const members=sql(file,`SELECT record_id FROM person_record WHERE person_id='${survivor}' ORDER BY record_id`).map(r=>r.record_id);
 assert.deepEqual(members,[LA,PID].sort(),'one Person with two member records');
 const aiFacts={personId:survivor,cohort:'history',effective:null,keys:{tmdb_person:'62',wikidata:'Q2680'},lookups:{tmdb:'done',wikidata:'absent'},original:'송강호',aliases:[],revision:revs(survivor),parentEpoch:0,planEpoch:0};
 await prime(file);
 const parent=sql(file,`SELECT plan_epoch FROM person_enrichment_state WHERE person_id='${survivor}' AND part='person'`)[0];
 aiFacts.parentEpoch=Number(parent?.plan_epoch??0);aiFacts.revision=revs(survivor);
 const runner=async(model,body)=>{const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);return {response:JSON.stringify(ids.map(id=>({id,ru:AI_RU,confidence:'high'}))),usage:{prompt_tokens:200,completion_tokens:60}};};
 const done=await stepAi(env,{persons:[aiFacts],deps:{aiRunner:runner,commit:(e,input)=>commitPersonEnrichment(e,input)},generation:7,leaseId:LEASE,now:AT});
 assert.deepEqual(done.written,[survivor]);
 const row=sources(file).find(r=>r.source==='ai');
 assert.equal(row.person_id,members[0],'the row sits on the lowest member record');
 assert.deepEqual(JSON.parse(row.provenance_json).scope,members,'but its stored scope is every member record the input described');
 const Reader=await import('../src/canonical-person-reader.js');
 assert.equal((await Reader.readCanonicalPerson(env,survivor)).name.value,AI_RU,'while the scope is whole it is the Person\'s provisional name');
 const split=await Membership.splitPerson(env,{splitId:'s:both',personId:survivor,expectedRevision:revs(survivor),separate:[LA],reverts:'m:both',basis:'split',at:AT,facts:[{factId:'ai:'+row.person_id,kind:'ai_localization',scope:JSON.parse(row.provenance_json).scope}]});
 assert.deepEqual(split.scopes.held.map(item=>item.factId),['ai:'+row.person_id],'the split holds the spanning AI fact for neither Person');
 const personOf=record=>sql(file,`SELECT person_id FROM person_record WHERE record_id='${record}'`)[0].person_id;
 assert.notEqual(personOf(PID),personOf(LA),'the detach produced two Persons');
 for(const id of [personOf(PID),personOf(LA)]){
  const person=await Reader.readCanonicalPerson(env,id);
  assert.notEqual(person.name.status,'provisional',id+': a scope spanning Persons is no preferred name');assert.notEqual(person.name.value,AI_RU);
  assert.equal(person.aliases.some(a=>a.value===AI_RU),id===personOf(row.person_id),id+': only the holder of the row keeps it, as a searchable alias (type unverified), never as a name');
 }
}
// P2 (review of #1330): a state-only outcome is refused when ONLY the canonical Person revision moved after the plan
{
 const file=await world();const env=await prime(file);
 const aiFacts={personId:PID,cohort:'history',effective:null,keys:{tmdb_person:'62',wikidata:'Q2680'},lookups:{tmdb:'done',wikidata:'absent'},original:'송강호',aliases:[],revision:rev(file),parentEpoch:0,planEpoch:0};
 const runner=async(model,body)=>{const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(m=>m[1]);return {response:JSON.stringify(ids.map(id=>({id,ru:null,confidence:'high'}))),usage:{prompt_tokens:200,completion_tokens:60}};};
 const moved=async(e,input)=>{exec(file,`UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${PID}'`);return commitPersonEnrichment(e,input);};
 const result=await stepAi(env,{persons:[aiFacts],deps:{aiRunner:runner,commit:moved},generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.results[0].status,'guarded_out');assert.equal(state(file,'ai'),undefined,'no state row was written');
}
// scope off: no effect at all (stepWork never reaches the port)
{
 const file=await world({scope:false});const env=envOf(file);let called=0;
 const result=await stepWork(env,{work:{personId:PID,part:'name',source:'tmdb',planEpoch:0,refreshEpoch:0,parentEpoch:0},deps:depsOf(file,{commit:async()=>{called++;return {status:'applied'};}}),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.ran,false);assert.equal(called,0);assert.equal(sources(file).length,0);
}
console.log('person-enrichment-writer: ok');
// ADR 0296 amendment: the owner names a Person first; names the sources bring later never replace that name and stand in the card's list, each to be made the main one.
{
 const {previewOwnerCommand,confirmOwnerCommand}=await import('../src/canonical-person-owner-preview.js');
 const {readCanonicalPerson}=await import('../src/canonical-person-reader.js');
 const file=await world();const env=await prime(file);
 exec(file,"UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1; UPDATE owner_review_authority SET mode='d1',generation=5,writes='open' WHERE id=1;");
 const command=async(action,value)=>{const input={action,personId:PID,revision:rev(file),value};const preview=await previewOwnerCommand(env,input);const done=await confirmOwnerCommand(env,{input,digest:preview.digest});assert.equal(done.state,'applied');};
 const {adminPersonNameRows}=new Function('adminEscape',fs.readFileSync('src/admin/person-owner-view.js','utf8')+'\nreturn {adminPersonNameRows};')(value=>String(value));
 const listed=async()=>{const person=await readCanonicalPerson(env,PID);return {name:person.name.value,rows:[...adminPersonNameRows(person).matchAll(/<span class="fc-name">([^<]*)<\/span><small>([^<]*)<\/small>/g)].map(found=>found[1]+' | '+found[2]),person};};

 // a variant of the owner without a language (the shape of «Сандра Баллок»): accepted false, language null, still listed as theirs
 await command('prefer','Брюс Уиллис');
 await command('add_alias','Брюс Виллис');
 let now=await listed();
 const own=now.person.aliases.find(item=>item.value==='Брюс Виллис');
 assert.deepEqual([own.source,own.language,own.accepted],['owner',null,false]);
 assert.deepEqual(now.rows,['Брюс Виллис | добавлен тобой']);

 // TMDB, Wikidata and the AI fallback answer later: the owner name stays, each answer is listed
 const work=await next(env,'tmdb');
 assert.equal((await stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:AT})).status,'applied');
 const wiki=await next(env,'wikidata');
 assert.equal((await stepWork(env,{work:wiki,deps:depsOf(file,{readPerson:async()=>({keys:{wikidata:'Q2680'},original:'Bruce Willis',effective:null,revision:rev(file)}),fetchImpl:respond({entities:{Q2680:{id:'Q2680',labels:{ru:{value:'Брюс Уилис (Wikidata)'},en:{value:'Bruce Willis'}}}}})}),generation:7,leaseId:LEASE,now:AT})).status,'guarded_out','the fixture record carries no wikidata key');
 const runner=async(model,body)=>{const ids=[...body.messages[1].content.matchAll(/"id":"([^"]+)"/g)].map(found=>found[1]);return {response:JSON.stringify(ids.map(id=>({id,ru:'Брюс Уиллис младший',confidence:'high'}))),usage:{prompt_tokens:200,completion_tokens:60}};};
 const ai=await stepAi(env,{persons:[{personId:PID,cohort:'history',effective:null,keys:{tmdb_person:'62',wikidata:'Q2680'},lookups:{tmdb:'done',wikidata:'absent'},original:'Bruce Willis',aliases:[],revision:rev(file),parentEpoch:0,planEpoch:0}],deps:{aiRunner:runner,commit:(e,input)=>commitPersonEnrichment(e,input)},generation:7,leaseId:LEASE,now:AT});
 assert.ok(ai.written?.includes(PID),JSON.stringify(ai));
 now=await listed();
 assert.equal(now.name,'Брюс Уиллис','the owner name is not replaced by a source');
 assert.ok(now.rows.includes('Брюс Вилис | TMDB'),now.rows.join('; '));
 assert.ok(now.rows.includes('Брюс Уиллис младший | ИИ'),now.rows.join('; '));

 // «Сделать главным» and back: the name that was replaced stays in the list, also one the owner typed
 await command('prefer','Брюс Вилис');
 now=await listed();
 assert.equal(now.name,'Брюс Вилис');
 assert.ok(now.rows.includes('Брюс Уиллис | было раньше'),now.rows.join('; '));
 await command('prefer','Брюс Уиллис');
 now=await listed();
 assert.equal(now.name,'Брюс Уиллис');
 assert.ok(now.rows.some(row=>row.startsWith('Брюс Вилис |')),now.rows.join('; '));
}
// The name `prefer` replaces stays listed also when its value is already stored for the Person from another source, with no language.
{
 const {previewOwnerCommand,confirmOwnerCommand}=await import('../src/canonical-person-owner-preview.js');
 const {readCanonicalPerson}=await import('../src/canonical-person-reader.js');
 const file=await world();const env=await prime(file);
 exec(file,"UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1; UPDATE owner_review_authority SET mode='d1',generation=5,writes='open' WHERE id=1;");
 const prefer=async value=>{const input={action:'prefer',personId:PID,revision:rev(file),value};const preview=await previewOwnerCommand(env,input);assert.equal((await confirmOwnerCommand(env,{input,digest:preview.digest})).state,'applied');};
 const {adminPersonNameRows}=new Function('adminEscape',fs.readFileSync('src/admin/person-owner-view.js','utf8')+'\nreturn {adminPersonNameRows};')(value=>String(value));
 const marked=async value=>(adminPersonNameRows(await readCanonicalPerson(env,PID)).match(new RegExp('<span class="fc-name">'+value+'</span><small>([^<]*)</small>'))||[])[1];
 const record=(value,source)=>exec(file,`INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES ('${PID}','${PID}','name','${value}','${source}',NULL,'name','${AT}',NULL);`);
 await prefer('Первое Имя');
 // a legacy row of the carrier record without provenance
 exec(file,`INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${PID}','name','Первое Имя',NULL);`);
 record('Первое Имя','tmdb');
 await prefer('Второе Имя');
 assert.equal(await marked('Первое Имя'),'было раньше');
 // a shadow row of another source that sorts before the mark
 record('Второе Имя','ai');
 await prefer('Третье Имя');
 assert.equal(await marked('Второе Имя'),'было раньше');
}
