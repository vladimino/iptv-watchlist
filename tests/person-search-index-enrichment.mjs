import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-982 S2 (ADR 0270 decision 3): the Person Enrichment name effect rewrites the carrier Person's search unit in its OWN fenced batch. The same real writers and fixtures as tests/person-enrichment-writer.mjs, with the staged
// migrations/staged/person-search-index.sql applied; the unit is checked row for row against the authority. Offline scratch sqlite only: no network, no model, no production.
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
import {parityReport} from './support/person-search-parity.mjs';

const AT='2026-12-05T10:00:00.000Z',LEASE='lease-1',PID='person:tmdb_actor/62';
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout);};
const base=migrated(65);let n=0;
exec(base,fs.readFileSync('migrations/staged/person-search-index.sql','utf8'));
const envOf=file=>({DB:d1Standin(file)});
const rev=file=>Number(sql(file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${PID}'),0) r`)[0].r);
const world=async({scope=true}={})=>{
 const file=base.replace(/\.sqlite$/,'-w'+(n++)+'.sqlite');fs.copyFileSync(base,file);
 exec(file,`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`);
 if(scope)exec(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${AT}');`);
 exec(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',7,3,'${AT}','owner');INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','${LEASE}','2026-12-05T12:00:00.000Z','${AT}');INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${PID}','tmdb_actor/62',1,'${AT}');`);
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


const units=async file=>{const found=await parityReport(d1Standin(file));assert.deepEqual(found.wrong,[],'every stored unit equals the unit rebuilt from the authority');assert.deepEqual(found.orphans,[]);return found;};
const names=file=>sql(file,"SELECT term FROM person_search_term WHERE person_id='"+PID+"' AND kind='name' ORDER BY term").map(row=>row.term);
{
 const file=await world();const env=await prime(file);
 assert.deepEqual(names(file),['bruce willis'],'the admission wrote the unit of the carrier Person');
 const work=await next(env,'tmdb');const before=rev(file);
 const result=await stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:AT});
 assert.equal(result.status,'applied');
 assert.equal(rev(file),before+1);
 const found=await units(file);
 assert.ok(found.units.has(PID));
 assert.deepEqual(names(file),['bruce willis','брюс вилис','брюс уиллис aka'].sort(),'the display, the AKA variant and the original are searchable names of the Person');
 assert.equal(sql(file,"SELECT sort_key FROM person_search_sort WHERE person_id='"+PID+"'")[0].sort_key,'брюс вилис','the sort key is the preferred name');
}
// a guarded-out effect (the lease was lost) writes neither the effect nor a unit change
{
 const file=await world();const env=await prime(file);const work=await next(env,'tmdb');
 const before=JSON.stringify(sql(file,'SELECT kind,term,person_id,name_id FROM person_search_term ORDER BY 1,2,3,4'));
 sql(file,"DELETE FROM projection_run");
 const result=await stepWork(env,{work,deps:depsOf(file),generation:7,leaseId:LEASE,now:AT}).catch(error=>({status:'error',error}));
 assert.notEqual(result.status,'applied');
 assert.equal(JSON.stringify(sql(file,'SELECT kind,term,person_id,name_id FROM person_search_term ORDER BY 1,2,3,4')),before,'the unit did not move with a refused effect');
 await units(file);
}
console.log('person-search-index-enrichment: ok');
