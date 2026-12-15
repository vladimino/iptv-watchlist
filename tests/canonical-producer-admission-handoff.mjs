// AIR-949 / ADR 0241 decision 9, S8a. Offline proof on the real migration chain. The live Producer path is not
// switched: requireExisting still refuses before a receipt, and no runtime module imports the handoff.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const H=await load('canonical-producer-admission-handoff.js');
const S=await load('canonical-producer-store.js');
const R=await load('canonical-producer-run.js');
const A=await load('canonical-producer-adapters.js');
const receipts=await load('canonical-receipts.js');
const {selectOwedAdmission,handoffOwed,resumeOwedFacts,completeOwedPass,DISCOVERY_OWED_SQL}=H;
const {openEpgRun,commitStop,dueResults}=S;
const {planFingerprint}=R;

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air949-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr||r.stdout);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
{
 const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 assert.equal(sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
}
const file=path.join(root,'case.sqlite');
fs.copyFileSync(template,file);
const openMarker=[
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1",
 "UPDATE film_person_baseline SET state='verified' WHERE id=1",
 "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1",
 "UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
].join(';\n');
assert.equal(sqlite(file,openMarker).status,0);
const AT='2026-12-15T12:00:00.000Z';
const DUE='2026-12-15T12:05:00.000Z';
const LATER='2026-12-15T12:10:00.000Z';
const env=()=>({DB:d1Standin(file)});
const film=(id)=>`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${AT}');`;
const claim=(id,movie)=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','tmdb','${movie}',1,0);`;
const admission=(id,kind,state,identity)=>`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('disc:${id}','${id}','${kind}','${identity}',1,'${state}','{}');`;
assert.equal(sqlite(file,[
 film('film:tmdb:22'),claim('film:tmdb:22','22'),
 film('film:tmdb:33'),
 admission('44','movie','current','tmdb:44'),
 admission('55','tv','current','tmdb:55'),
 admission('66','movie','pending','tmdb:66'),
 admission('22','movie','current','tmdb:22'),
].join('\n')).status,0);

const selected=await selectOwedAdmission(env(),{listed:['tmdb_11','unresolved-lid','tmdb_22','tmdb_33'],limit:20});
assert.deepEqual(selected.watchlist.map(item=>item.movie),['11']);
assert.deepEqual(selected.discovery.map(item=>item.movie),['44']);
const explained=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+DISCOVERY_OWED_SQL.replace('?',"20")+';',encoding:'utf8'});
assert.equal(explained.status,0);
assert.match(explained.stdout,/discovery_admission_identity/);
assert.match(explained.stdout,/film_external_id_by_scheme_value/);

await receipts.recordBaseline(env(),{now:()=>AT});
const before=rows(file,'SELECT COUNT(*) AS n FROM canonical_write_receipt');
await assert.rejects(A.prePlanFilmFacts(env(),{input:{id:'film:tmdb:11',at:AT,requireExisting:true,film:{contractVersion:1}},requestId:'epg:film_facts:pre'}),error=>error.code==='film_person_precondition');
assert.equal(rows(file,'SELECT COUNT(*) AS n FROM canonical_write_receipt')[0].n,before[0].n);

const items=[...selected.watchlist,...selected.discovery];
const units=items.map(item=>({kind:'film_facts',id:item.target,unitDigest:'ab'.repeat(32)}));
const fingerprint=await planFingerprint({origin:'epg',event:'air949',units});
const opened=await openEpgRun(env(),{runKey:'air949-run',sourceGeneration:'gen-1',fingerprint,units,at:AT});
assert.equal(opened.state,'created');
const first=await handoffOwed(env(),{run:opened.run,fingerprint,items,at:AT});
const again=await handoffOwed(env(),{run:first.run,fingerprint,items,at:DUE});
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation='film_admission'")[0].n,2);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE state='open' AND code='film_person_precondition'")[0].n,2);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM film WHERE id='film:tmdb:11' OR id='film:tmdb:44'")[0].n,0);
assert.equal(again.receipts.length,2);

const due=await dueResults(env(),{now:LATER,origin:'epg'});
assert.deepEqual(due.map(row=>row.unit_id).sort(),['film:tmdb:11','film:tmdb:44']);
assert.equal((await completeOwedPass(env(),{run:again.run,at:DUE})).state,'owed');

assert.equal(sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1").status,0);
assert.equal(rows(file,"SELECT marker_generation,state FROM canonical_write_receipt WHERE operation='film_admission' LIMIT 1")[0].marker_generation,2);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation='film_admission' AND state='applied'")[0].n,0);
let applied=0;
const held=await resumeOwedFacts(env(),{now:LATER,at:DUE,apply:async()=>{applied++;}});
assert.deepEqual(held.resumed,[]);
assert.equal(applied,0);
assert.equal((await completeOwedPass(env(),{run:(await S.readRun(env(),{origin:'epg',runKey:'air949-run'})),at:DUE})).state,'owed');

const second=await openEpgRun(env(),{runKey:'air949-next',sourceGeneration:'gen-2',fingerprint,units,at:DUE});
assert.equal(second.state,'created');
const still=await dueResults(env(),{now:LATER,origin:'epg'});
assert.ok(still.every(row=>row.run_key==='air949-run'));
assert.equal(rows(file,"SELECT source_generation FROM canonical_producer_run WHERE run_key='air949-run'")[0].source_generation,'gen-1');

assert.equal(sqlite(file,film('film:tmdb:44')).status,0);
const once=await resumeOwedFacts(env(),{now:LATER,at:LATER,apply:async row=>{applied++;assert.equal(row.unit_id,'film:tmdb:44');}});
assert.deepEqual(once.resumed,['film:tmdb:44']);
const twice=await resumeOwedFacts(env(),{now:LATER,at:LATER,apply:async()=>{applied++;}});
assert.deepEqual(twice.resumed,[]);
assert.equal(applied,1);
assert.ok((await dueResults(env(),{now:LATER,origin:'epg'})).some(row=>row.unit_id==='film:tmdb:11'));
assert.equal((await dueResults(env(),{now:LATER,origin:'epg'})).some(row=>row.unit_id==='film:tmdb:44'),false);

const stopped=await commitStop(env(),{run:second.run,stoppedBy:'producer_storage',at:DUE});
assert.equal(stopped.run.pass_state,'stopped');
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:11' AND state='open'")[0].n,1);

const runtime=fs.readFileSync('src/worker.js','utf8')+fs.readFileSync('src/canonical-producer-workflow.js','utf8')+fs.readFileSync('src/canonical-discovery-admission-producer.js','utf8');
assert.equal(runtime.includes('canonical-producer-admission-handoff'),false);
console.log('canonical-producer-admission-handoff: ok');
