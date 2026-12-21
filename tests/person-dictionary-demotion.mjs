// AIR-767 (O5): dormant dictionary demotion operator (src/person-dictionary-demotion.js) on the real
// migrated schema. Offline only. A deploy never runs it. Owner, identity, external sources, person_record,
// redirects and the merge ledger stay. people.json is not touched. The O3 shadow dual-write is not dropped.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {candidateOfFact,sufficient} from '../src/domain/person-name-policy.js';
import * as D from '../src/person-dictionary-demotion.js';

const T='2026-12-21T10:00:00.000Z';
const GO='https://trello.com/c/Gd9DPm5m#comment-owner-go';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const CANONICAL="UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;";
const sql=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=String(r.stdout).trim();return o?JSON.parse(o):[];};
const pad=n=>String(n).padStart(4,'0');
const person=i=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:p${pad(i)}','p${pad(i)}',1,'${T}');`;
const q=v=>v==null?'NULL':`'${String(v).replace(/'/g,"''")}'`;
const dim=(id,over={})=>{
 const row={status:'reviewed',source:'dictionary',source_version:'dictionary',provenance_json:'{"authority":"dictionary"}',value:'Имя',authority:'dictionary',attempts:0,next_action:'keep',updated_at:T,...over};
 return `INSERT INTO person_dimension (person_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES ('${id}','localization',${q(row.status)},${q(row.source)},${q(row.source_version)},${q(row.provenance_json)},${q(row.value)},${row.authority==null?'NULL':q(row.authority)},${row.attempts},${q(row.next_action)},${q(row.updated_at)});`;
};
function world({open=true,canonical=true,scope=true,control='active',seed=true}={}){
 const file=migrated();
 if(open)sql(file,OPEN);
 if(canonical)sql(file,CANONICAL);
 if(control==='active')sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,1,'${T}','seed')`);
 if(seed){
  sql(file,[person(1),person(2),person(3),person(4)].join(''));
  sql(file,dim('person:p0001',{value:'Крис Прэтт'}));
  sql(file,dim('person:p0002',{value:'Владелец',authority:'owner',source:'owner',source_version:'owner',provenance_json:'{"authority":"owner"}'}));
  sql(file,dim('person:p0003',{value:'Словарь+внешний'}));
  sql(file,`INSERT INTO person_dimension (person_id,dimension,status,source,attempts,next_action,updated_at) VALUES ('person:p0001','identity','resolved','tmdb',0,'keep','${T}');`);
  sql(file,`INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('person:p0001','name','Крис Пратт','{"authority":"dictionary","source":"dictionary"}');`);
  sql(file,`INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('person:p0003','wikidata','Внешнее','v1','{"kind":"ru_label"}','req-1','${T}','${T}');`);
  sql(file,dim('person:p0004',{value:'Ещё словарь'}));
 }
 if(scope)sql(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,bootstrap_state,revision,updated_at) VALUES ('person',1,1,NULL,'done',1,'${T}')`);
 return {file,env:{DB:d1Standin(file)}};
}
const go=async(list)=>({reference:GO,allowlistDigest:await D.allowlistDigest(list)});
const snapshot=file=>JSON.stringify([
 rows(file,"SELECT person_id,dimension,status,source,authority,value FROM person_dimension ORDER BY person_id,dimension"),
 rows(file,"SELECT person_id,kind,value,provenance_json FROM person_alias ORDER BY person_id,value"),
 rows(file,"SELECT kind,subject,cause_ref,state FROM enrichment_signal ORDER BY subject"),
 rows(file,'SELECT COUNT(*) AS n FROM person_record')[0],
 rows(file,'SELECT COUNT(*) AS n FROM person_redirect')[0],
 rows(file,'SELECT COUNT(*) AS n FROM person_merge')[0]
]);

{
 const importers=[];
 for(const name of fs.readdirSync('src'))if(name.endsWith('.js')&&name!=='person-dictionary-demotion.js'&&fs.readFileSync('src/'+name,'utf8').includes('person-dictionary-demotion'))importers.push(name);
 assert.deepEqual(importers,[],'the O5 demotion is reachable only from the owner production operation');
 assert.doesNotMatch(fs.readFileSync('build.mjs','utf8'),/person-dictionary-demotion/);
 assert.match(fs.readFileSync('src/canonical-person-shadow.js','utf8'),/stateShadowStatements|person_record/,'O3 compatibility projection remains until a later writer inversion');
}

{
 const {file,env}=world();
 const before=snapshot(file);
 for(const [over,code] of [
  [{at:'now'},'invalid_time'],
  [{go:{reference:'owner said yes',allowlistDigest:'a'.repeat(64)}},'go_reference_missing'],
  [{go:{reference:'http://trello.com/c/Gd9DPm5m#x',allowlistDigest:'a'.repeat(64)}},'go_reference_missing'],
  [{by:''},'invalid_operator']
 ]){
  const list=[{id:'person:p0001',dimension:'localization',rowDigest:'a'.repeat(64)}];
  const out=await D.applyDemotion(env,{allowlist:list,go:{reference:GO,allowlistDigest:'a'.repeat(64)},by:'operator:AIR-767',at:T,...over});
  assert.equal(out.outcome,'refused',code);
  assert.ok(out.problems.includes(code),code+': '+JSON.stringify(out.problems));
  assert.equal(out.writes,false);
 }
 assert.equal(snapshot(file),before,'a refused input writes nothing');
}

{
 const closed=world({open:false});
 const list=[{id:'person:p0001',dimension:'localization',rowDigest:'a'.repeat(64)}];
 const out=await D.applyDemotion(closed.env,{allowlist:list,go:{reference:GO,allowlistDigest:await D.allowlistDigest(list)},by:'operator:AIR-767',at:T});
 assert.equal(out.outcome,'refused');
 assert.ok(out.problems.includes('film_person_marker_not_open'));
 assert.equal(snapshot(closed.file),snapshot(world({open:false}).file));
}

{
 const {file,env}=world();
 const dry=await D.dryRunDemotion(env,{});
 assert.equal(dry.writes,false);
 assert.equal(dry.preflight.ok,true);
 assert.equal(dry.preflight.facts.counts.eligible,3);
 assert.equal(dry.preflight.facts.counts.ownerLocalization,1);
 assert.equal(dry.preflight.facts.peopleJson.deleted,false);
 assert.equal(dry.preflight.facts.compatibilityProjection.dropOnThisOperator,false);
 assert.deepEqual(dry.allowlist.map(item=>item.id),['person:p0001','person:p0003','person:p0004']);
 assert.ok(dry.allowlist.every(item=>item.dimension==='localization'&&/^[0-9a-f]{64}$/.test(item.rowDigest)));
 const mismatch=await D.applyDemotion(env,{allowlist:dry.allowlist,go:{reference:GO,allowlistDigest:'b'.repeat(64)},by:'operator:AIR-767',at:T});
 assert.equal(mismatch.outcome,'refused');
 assert.deepEqual(mismatch.problems,['demote_go_mismatch']);
 assert.equal(snapshot(file),snapshot(world().file),'a GO digest mismatch writes nothing');
}

{
 const {file,env}=world();
 const dry=await D.dryRunDemotion(env,{});
 const approval=await go(dry.allowlist);
 const out=await D.applyDemotion(env,{allowlist:dry.allowlist,go:approval,by:'operator:AIR-767',at:T,maxPersons:50});
 assert.equal(out.outcome,'applied');
 assert.equal(out.writes,true);
 assert.deepEqual(out.written,['person:p0001','person:p0003','person:p0004']);
 assert.deepEqual(out.rearmed,['person:p0001','person:p0004']);
 assert.deepEqual(out.already,[]);
 assert.deepEqual(out.moved,[]);
 const loc=id=>rows(file,`SELECT status,source,authority,value,provenance_json FROM person_dimension WHERE person_id='${id}' AND dimension='localization'`)[0];
 const a=loc('person:p0001');
 assert.equal(a.status,'provisional');
 assert.equal(a.source,'dictionary');
 assert.equal(a.authority,null);
 assert.equal(a.value,'Крис Прэтт');
 assert.equal(JSON.parse(a.provenance_json).demotedFrom,'dictionary');
 assert.equal(JSON.parse(a.provenance_json).authority,'bridge');
 const bridge=candidateOfFact(D.demotedFact({...a,person_id:'person:p0001',updated_at:T}));
 assert.equal(bridge.source,'bridge');
 assert.equal(sufficient(bridge),false);
 const owner=loc('person:p0002');
 assert.equal(owner.status,'reviewed');
 assert.equal(owner.authority,'owner');
 assert.equal(owner.value,'Владелец');
 const identity=rows(file,"SELECT dimension,status FROM person_dimension WHERE person_id='person:p0001' AND dimension='identity'");
 assert.deepEqual(identity,[{dimension:'identity',status:'resolved'}]);
 const aliases=rows(file,"SELECT value,provenance_json FROM person_alias WHERE person_id='person:p0001' ORDER BY value");
 assert.equal(aliases.length,2);
 assert.ok(aliases.every(row=>JSON.parse(row.provenance_json).demotedFrom==='dictionary'));
 const signals=rows(file,"SELECT subject,cause_ref FROM enrichment_signal WHERE kind='person_changed' ORDER BY subject");
 assert.deepEqual(signals,[{subject:'person:p0001',cause_ref:'dictionary_demotion'},{subject:'person:p0004',cause_ref:'dictionary_demotion'}]);
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_changed' AND subject='person:p0003'")[0].n,0,'an external source is not re-armed');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM person_record')[0].n,0);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM person_redirect')[0].n,0);
 const again=await D.applyDemotion(env,{allowlist:dry.allowlist,go:approval,by:'operator:AIR-767',at:T});
 assert.equal(again.outcome,'applied');
 assert.deepEqual(again.already,['person:p0001','person:p0003','person:p0004']);
 assert.deepEqual(again.written,[]);
 assert.equal(again.writes,false);
 const afterDry=await D.dryRunDemotion(env,{});
 assert.equal(afterDry.allowlist.length,0);
 assert.equal(afterDry.preflight.facts.counts.eligible,0);
}

{
 const {file,env}=world();
 const dry=await D.dryRunDemotion(env,{});
 const first=dry.allowlist.slice(0,1);
 const rest=dry.allowlist.slice(1);
 sql(file,`UPDATE person_dimension SET value='Сдвинуто',updated_at='${T}' WHERE person_id='person:p0004'`);
 const movedList=[...first,...rest];
 const approval=await go(movedList);
 const out=await D.applyDemotion(env,{allowlist:movedList,go:approval,by:'operator:AIR-767',at:T});
 assert.equal(out.outcome,'applied');
 assert.ok(out.moved.some(item=>item.id==='person:p0004'&&item.reason==='digest_mismatch'));
 assert.equal(rows(file,"SELECT value FROM person_dimension WHERE person_id='person:p0004' AND dimension='localization'")[0].value,'Сдвинуто');
 assert.equal(rows(file,"SELECT status FROM person_dimension WHERE person_id='person:p0004' AND dimension='localization'")[0].status,'reviewed');
}

{
 const {env}=world();
 const out=await D.retireCompatibilityProjection(env,{by:'operator:AIR-767',at:T,goReference:GO});
 assert.equal(out.outcome,'refused');
 assert.equal(out.writes,false);
 assert.deepEqual(out.problems,['projection_consumers_unreplaced']);
}

console.log('person dictionary demotion operator: ok');
