import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-982 S2 (ADR 0270 decision 3): the dormant dictionary demotion operator rewrites the localization row of a member record, so the holder's search unit moves in the same fenced batch. Same fixtures as
// tests/person-dictionary-demotion.mjs with the staged migrations/staged/person-search-index.sql applied. Offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {candidateOfFact,sufficient} from '../src/domain/person-name-policy.js';
import * as D from '../src/person-dictionary-demotion.js';
import {parityReport} from './support/person-search-parity.mjs';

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
 sql(file,fs.readFileSync('migrations/staged/person-search-index.sql','utf8'));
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


const record=(id)=>`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${id}','${id}','role','${T}','${T}');`;
const units=async file=>{const found=await parityReport(d1Standin(file));assert.deepEqual(found.wrong,[],'every stored unit equals the unit rebuilt from the authority');assert.deepEqual(found.orphans,[]);return found;};
{
 const {file,env}=world();
 sql(file,record('person:p0001')+record('person:p0003'));
 // a first unit for the two member Persons (what a backfill or an earlier writer would have written), then the demotion rewrites it
 const {readPersonSearchWorld,planPersonSearchUnit}=await import('../src/person-search-index-writer.js');
 const {fenced}=await import('../src/canonical-mutations.js');
 const db=d1Standin(file);
 const stored=await readPersonSearchWorld(db,['person:p0001','person:p0003']);
 for(const id of ['person:p0001','person:p0003'])await db.batch(planPersonSearchUnit(stored.imageOf(id),fenced.assertSql).statements.map(([text,params])=>db.prepare(text).bind(...params)));
 assert.ok((await units(file)).units.size===2);
 const dry=await D.dryRunDemotion(env,{});
 const approval={reference:GO,allowlistDigest:dry.allowlistDigest};
 const out=await D.applyDemotion(env,{allowlist:dry.allowlist,go:approval,by:'operator:AIR-767',at:T,maxPersons:50});
 assert.equal(out.outcome,'applied');
 assert.deepEqual(out.moved,[],'no record was refused by the fence');
 assert.ok(out.written.includes('person:p0001')&&out.written.includes('person:p0003'),'both member records were demoted');
 const found=await units(file);
 assert.ok(found.units.has('person:p0001'),'the demoted member record holds a unit');
 assert.equal(rows(file,"SELECT COUNT(*) n FROM person_search_term WHERE person_id='person:p0001' AND kind='name'")[0].n,1,'the demoted name stays searchable');
 const dim=rows(file,"SELECT status,source FROM person_dimension WHERE person_id='person:p0001' AND dimension='localization'")[0];
 assert.equal(dim.status,'provisional','the demoted state is stored');
 assert.equal(dim.source,'dictionary');
 // the unit is the one rebuilt from that demoted state (the parity oracle above), and the demoted name is its sort key
 assert.equal(rows(file,"SELECT sort_key FROM person_search_sort WHERE person_id='person:p0001'")[0].sort_key.length>0,true);
}
console.log('person-search-index-demotion: ok');
