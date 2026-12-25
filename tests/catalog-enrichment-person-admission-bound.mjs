// AIR-816: Person signal admission is bounded to a share of a drain step while Film work is due (ADR 0236 section 5: Person work takes "a bounded share of a run" and a Person backlog cannot delay a Film item).
// The real migration chain, the real drain at the Workflow's step budget, a large pending Person backlog and due Films. Providers are injected: no network, no model, no production.
import {SIGNAL_PENDING_INDEX} from './support/enrichment-signal-index.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as D from '../src/catalog-enrichment-drain.js';
import {STEP_BUDGET} from '../src/catalog-enrichment-workflow.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-person-bound-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const run1=(file,text)=>{const r=sqlite(file,text);assert.equal(r.status,0,r.stderr);};
const T='2026-12-22T10:00:00.000Z';
const template=path.join(root,'template.sqlite');
// AIR-982: the file runs twice. `APPLIED` false is production today (0092 numbered, not applied: the chain through 0091); the second run (spawned at the end) applies the whole chain, where every Person name write also
// maintains the derived search index (measured: a TMDB name unit 36 -> 48 statements, a Film slice admitting two Persons about 366 -> 409), so fewer units fit one step.
const APPLIED=process.env.PERSON_SEARCH_0092==='1';
const migrations=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&(APPLIED||Number(name.slice(0,4))<92)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
run1(template,migrations);
if(!APPLIED)run1(template,SIGNAL_PENDING_INDEX);
assert.equal(rows(template,"SELECT COUNT(*) n FROM sqlite_master WHERE name='person_search_term'")[0].n,APPLIED?1:0);
run1(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
for(const text of ["UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');",
 `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;`,
 `INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${T}'),('rated',1,1,1,'${T}');`])run1(template,text);

let tick=0;const clock=()=>new Date(Date.parse(T)+(tick++)*100).toISOString();
let n=0;
function world({persons,films}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);
 const sql=[];
 for(let i=1;i<=persons;i++)sql.push(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:p${i}','tmdb_actor/${i}',1,'${T}');`);
 for(let i=1;i<=films;i++){const id=1000+i;sql.push(`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${id}','rated','',1,'pending','${T}');`);}
 if(sql.length)run1(file,'BEGIN;'+sql.join('')+'COMMIT;');
 return {file,env:{DB:d1Standin(file)}};
}
const res=body=>({status:200,ok:true,headers:{get:()=>null},json:async()=>body,text:async()=>JSON.stringify(body),body:null});
const fetchImpl=async url=>{const match=/\/3\/movie\/(\d+)/.exec(String(url));if(!match)return res({results:{bindings:[]},entities:{}});const id=Number(match[1]);return res({id,original_title:'K'+id,release_date:'1999-03-30',runtime:100,overview:'s'+id,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[{id:id*1000,name:'A',order:0}],crew:[{id:id*1000+1,name:'D',job:'Director'}]},translations:{translations:[]},images:{posters:[]}});};
const step=(w,over={})=>D.drain(w.env,{runId:'r'+(tick++),clock,tools:{},fetchImpl,budget:{...D.BUDGET,...STEP_BUDGET},...over});
const pending=file=>rows(file,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'")[0].n;

// a large backlog and due Films: Film units in EVERY slice, Person admission progresses in every slice too and stays inside its share
{
 // the same slices without any Person backlog are the yardstick: the statement cost per unit moves with the schema, the share Films keep must not
 const quiet=world({persons:0,films:80});let baseline=0;
 for(let i=0;i<4;i++){const out=await step(quiet);if(i>=2)baseline+=out.counts.units/2;}
 const w=world({persons:1500,films:80});const slices=[];
 for(let i=0;i<4;i++){const before=pending(w.file);const out=await step(w);assert.equal(out.stop,'handover');slices.push({films:out.counts.films,filmUnits:out.counts.units,personSignals:before-pending(w.file),personUnits:out.counts.personUnits,statements:out.counts.statements});}
 console.log(JSON.stringify(slices));
 // one consumed admission signal is 8 statements (1 read, 6 writes, 1 readback); the share is a third of the slice's handover budget and at most one signal crosses it
 const bound=Math.ceil(STEP_BUDGET.handoverAt*D.BUDGET.personSignalShare/8);
 // the first slice also drains the Film inbox
 for(const slice of slices.slice(2)){
  assert.ok(slice.films>=(APPLIED?2:3),'Films keep their throughput: '+JSON.stringify(slice));
  assert.ok(slice.filmUnits>=baseline*0.6,'Films keep most of the slice: '+JSON.stringify({...slice,baseline}));
 }
 for(const slice of slices){
  assert.ok(slice.filmUnits>0,'a Film unit runs in every slice: '+JSON.stringify(slice));
  assert.ok(slice.personSignals>0,'Person admission still progresses');
  assert.ok(slice.personSignals<=bound,'Person admission stays inside its share');
 }
}
// no Film work: the share holds nothing back (work-conserving), admission uses the whole slice
{
 const w=world({persons:600,films:0});
 const out=await step(w);
 assert.ok(out.counts.personSignals>Math.ceil(STEP_BUDGET.handoverAt*D.BUDGET.personSignalShare/8)+10,'admission is not capped without Film work: '+out.counts.personSignals);
}
console.log('catalog enrichment person admission bound ok');

// Person units of the live class never hold due background Films (production 22 Dec 2026: the waiting Films were background, so live Persons took the slice while the episode's background share was spent).
{
 const w=world({persons:0,films:80}); // more Films than three slices work: with none left, Person units rightly fill the slice
 run1(w.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('c3a',1,1,1,'${T}');`);
 await step(w,{maxFilms:1}); // the Film inbox is admitted
 run1(w.file,"UPDATE catalog_enrichment_member SET scope='c3a';"); // a history membership with no live fact: background
 run1(w.file,'BEGIN;'+Array.from({length:40},(_,i)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:b${i}','tmdb_actor/${5000+i}',1,'${T}');`).join('')+'COMMIT;');
 // earlier ticks committed many background units (one Film commits many), so the episode's background share is spent
 run1(w.file,"UPDATE catalog_enrichment_tick SET counts_json=json_set(counts_json,'$.committedBackground',500,'$.committedLive',0);");
 const slices=[];
 for(let i=0;i<3;i++){const out=await step(w);slices.push({films:out.counts.films,filmUnits:out.counts.units,personUnits:out.counts.personUnits,background:out.counts.committedBackground});}
 console.log(JSON.stringify(slices));
 assert.ok(slices.some(slice=>slice.personUnits>0),'the Person lane ran: '+JSON.stringify(slices));
 for(const slice of slices){
  assert.ok(slice.filmUnits>0,'due background Films are worked in every slice: '+JSON.stringify(slice));
  // the AIR-1003 floor is outside the ADR 0236 shares; only the units past it are measured against the Films
  assert.ok(slice.personUnits<=STEP_BUDGET.personFloor+Math.ceil(slice.filmUnits/3)+1,'Person units stay a bounded share: '+JSON.stringify(slice));
 }
}
if(!APPLIED){
 const second=spawnSync(process.execPath,[fileURLToPath(import.meta.url)],{env:{...process.env,PERSON_SEARCH_0092:'1'},stdio:'inherit'});
 assert.equal(second.status,0,'the same guarantees with 0092 applied');
}
console.log('catalog enrichment person units bound ok'+(APPLIED?' (0092 applied)':''));
