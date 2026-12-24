// AIR-843 (ADR 0246 node I6b) adopted at AIR-915 G5. Synthetic worlds only, on the REAL migration chain plus the
// STAGED Personal schema (scratch SQLite files via the AIR-836 support harness; nothing is applied anywhere). Covered:
//  A  typed unavailable: no schema, no binding, closed/held/moved markers
//  B  handover status refuses before an open Stage C; the composed fence; a fact write does not
//     trip the fence after G5; an explicit leftover bump still does; etag and Stage A marker drift still refuse
//  B2 after C open: skip ratings_document, pin I5b revs, ratings d1/open without generation; fact writes do not
//     trip; an executor rev change does
//  D  no version-token segment (COUNT+SUM(rev) collides under reassignment: regression with a real merge), and
//     the read-only operator report from scripts/ (the database file is byte-identical after every read)
//  E  inventory completeness over src/ and scripts/, and the Worker bundle wires the seam
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {world,before,obs,clock,factRow,generation,rows,one,sql,run,markerSql,ACTIVE} from './personal-facts-support.mjs';
import {d1Standin} from './d1-standin.mjs';
import {writeObservation,publishFloor,PersonalFactsError} from '../src/personal-facts.js';
import {mergePersonalRows} from '../src/personal-reassignment.js';
import * as exits from '../src/personal-consumer-exits.js';
import {CONSUMER_INVENTORY,operatorReport} from '../scripts/personal-consumer-inventory.mjs';
import {migrationFiles,migrationHead} from './migration-head.mjs';
import {CONTROL_SQL} from './personal-g1-numbered.mjs';

import {workerBundle} from './worker-bundle.mjs';
const {readStageStatus,readHandoverStatus,sameHandoverEvidence,combinedFenceStatements}=exits;
const KEY='lb-x',SRC='letterboxd:x';
const tick=clock();
const write=(env,filmId,kind,observation,extra={})=>writeObservation(env,{filmId,kind,observation,sourceKey:SRC,now:tick,...extra});
const floor=(env,filmId,kind,observation,extra={})=>publishFloor(env,{filmId,kind,observation,sourceKey:SRC,now:tick,...extra});
const R=(value,at,source,extra)=>obs(KEY,'rating',value,at,source,extra);
const rejects=async(promise,code)=>{await assert.rejects(promise,error=>{assert.ok(error instanceof PersonalFactsError,String(error));assert.equal(error.code,code);return true;});};
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const seedWatchlist=(file,generationNumber=3)=>sql(file,`INSERT INTO watchlist_authority VALUES (1,'d1',${generationNumber},'open') ON CONFLICT(id) DO UPDATE SET mode='d1',generation=excluded.generation,writes='open';`);

// ---- A  typed unavailable, mixed markers ----
{
 const bare=world({template:before,ratingsD1:false});
 const bareEnv={DB:d1Standin(bare.file)};
 for(const stage of ['A','B','C'])assert.deepEqual(await readStageStatus(bareEnv,{stage}),{stage,state:'unavailable',reason:'stage_not_open',detail:'schema_absent'},stage);
 assert.equal((await readHandoverStatus(bareEnv)).ok,false);
 assert.deepEqual(await readStageStatus({},{stage:'A'}),{stage:'A',state:'unavailable',reason:'personal_unavailable',detail:'no_database_binding'});
 await rejects(readStageStatus(bareEnv,{stage:'D'}),'invalid_stage');
 for(const [setup,reason] of [
  [w=>{},'stage_not_open'],
  [w=>sql(w.file,markerSql('A',{state:'closed',generation:0,flip:null})),'stage_not_open'],
  [w=>sql(w.file,markerSql('A',{state:'open',generation:2,flip:1})),'marker_generation_mismatch'],
 ]){
  const w=world({stageA:false}); // legacy ratings at d1/open generation 0, no Personal marker yet
  setup(w);
  const status=await readStageStatus(w.env,{stage:'A'});
  assert.equal(status.state,'unavailable');assert.equal(status.reason,reason);
 }
 const onlyB=world({stageA:false,stageB:true});
 assert.equal((await readStageStatus(onlyB.env,{stage:'A'})).state,'unavailable');
 assert.equal((await readStageStatus(onlyB.env,{stage:'B'})).state,'open');
}

// ---- B  before an open Stage C there is no handover proof (AIR-1039) ----
{
 for(const [label,setup] of [
  ['C never flipped',w=>{}],
  ['C flipped and held',w=>sql(w.file,"UPDATE personal_stage SET generation=generation+1 WHERE stage='C';")],
 ]){
  const w=world({stageC:label!=='C never flipped'});
  if(label!=='C never flipped')sql(w.file,CONTROL_SQL);
  seedWatchlist(w.file);setup(w);
  const status=await readHandoverStatus(w.env);
  assert.equal(status.watchlist.writes,'open',label);assert.equal(status.ratings.cutover,'open',label);
  assert.equal(status.ok,false,label);assert.equal(status.evidence,null,label);assert.equal(status.control,null,label);
  assert.equal(combinedFenceStatements(status.evidence,1),null,label+': no evidence, no fence');
 }
}

// ---- B2  after C open: I5b revs, composed fence refuses every drift class, fact writes do not trip ----
{
 const w=world({stageC:true});
 sql(w.file,CONTROL_SQL);
 seedWatchlist(w.file);
 // the frozen documents are gone: the proof must not need them
 sql(w.file,'DROP TABLE ratings_document;');
 sql(w.file,"UPDATE ratings_domain_authority SET generation=7 WHERE id=1;");
 sql(w.file,"INSERT INTO personal_executor (id,mode,from_mode,target_mode,epoch,rev) VALUES (1,'external',NULL,NULL,0,1);");
 const status=await readHandoverStatus(w.env);
 assert.equal(status.ok,true);
 assert.deepEqual(status.watchlist,{mode:'d1',writes:'open',generation:3});
 assert.deepEqual(status.ratings,{mode:'d1',cutover:'open',generation:7});
 assert.deepEqual(status.control,{executorRev:1,orchestrationRev:0,runId:'',runRev:0});
 assert.equal(status.personal.state,'open');assert.equal(status.personal.generation,1);assert.equal(status.personal.flipGeneration,1);
 assert.equal(status.personalC.state,'open');
 assert.deepEqual(status.evidence,{watchlistGeneration:3,control:status.control});
 assert.ok(sameHandoverEvidence(status.evidence,status.evidence));
 const applyFence=async(ww,evidence,personalGeneration=null)=>{
  const statements=combinedFenceStatements(evidence,personalGeneration);
  assert.ok(statements);
  await ww.env.DB.batch(statements.map(([text,params])=>ww.env.DB.prepare(text).bind(...params)));
 };
 const evidence=status.evidence;
 await applyFence(w,evidence);
 assert.equal(one(w.file,'SELECT ok FROM letterboxd_sync_fence WHERE id=1').ok,1);
 await applyFence(w,evidence,1);
 assert.equal(one(w.file,'SELECT ok FROM letterboxd_sync_fence WHERE id=1').ok,1);
 await write(w.env,'film:a','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'c-open'}));
 assert.equal(generation(w.file),7,'a fact write does not move ratings generation');
 await applyFence(w,evidence,1);
 assert.equal(one(w.file,'SELECT ok FROM letterboxd_sync_fence WHERE id=1').ok,1,'a fact write does not trip the C-open fence');
 // stale watchlist pin and stale Stage A pin refuse in the same statement
 await assert.rejects(applyFence(w,{...evidence,watchlistGeneration:2},1));
 await assert.rejects(applyFence(w,evidence,2));
 // each control revision is its own pin
 for(const moved of [{orchestrationRev:1},{runId:'other'},{runRev:1}])await assert.rejects(applyFence(w,{...evidence,control:{...evidence.control,...moved}},1),Object.keys(moved)[0]);
 sql(w.file,"UPDATE personal_stage SET generation=2 WHERE stage='A';"); // marker off its flip generation
 await assert.rejects(applyFence(w,evidence,1));
 sql(w.file,"UPDATE personal_stage SET generation=1 WHERE stage='A';");
 // ratings held after the capture refuses the fence and the proof
 sql(w.file,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1;");
 await assert.rejects(applyFence(w,evidence));
 assert.equal((await readHandoverStatus(w.env)).ok,false);
 sql(w.file,"UPDATE ratings_domain_authority SET cutover='open' WHERE id=1;");
 sql(w.file,'UPDATE personal_executor SET rev=rev+1 WHERE id=1;');
 await assert.rejects(applyFence(w,evidence,1),'an I5b executor rev change trips the fence');
 const fresh=await readHandoverStatus(w.env);
 assert.equal(fresh.control.executorRev,2);
 assert.ok(!sameHandoverEvidence(fresh.evidence,evidence));
 await applyFence(w,fresh.evidence,1);
 // invalid evidence is null (the live no-protection refusal), never a weaker statement
 assert.equal(combinedFenceStatements(null),null);
 assert.equal(combinedFenceStatements({watchlistGeneration:3}),null);
 assert.equal(combinedFenceStatements({watchlistGeneration:3,control:{executorRev:'1',orchestrationRev:0,runId:'',runRev:0}}),null);
 assert.equal(combinedFenceStatements(fresh.evidence,'1'),null);
}

// ---- D  no version-token segment (reassignment collision regression) + read-only operator report ----
{
 assert.equal(exits.readPersonalVersion,undefined,'no count/sum version segment is exported');
 assert.equal(exits.personalVersionSegment,undefined);
 const w=world({films:['film:x','film:y']});
 await write(w.env,'film:x','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'m1'}),{compatBump:false});
 await write(w.env,'film:x','watched',await obs(KEY,'watched',true,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'m1'}),{compatBump:false});
 const aggregate=one(w.file,'SELECT COUNT(*) AS rows, COALESCE(SUM(rev),0) AS rev_sum FROM personal_fact');
 const merged=await mergePersonalRows(w.env,{reassignmentId:'mx',fromFilmId:'film:x',toFilmId:'film:y',now:tick});
 assert.equal(merged.outcome,'merged');
 assert.deepEqual(one(w.file,'SELECT COUNT(*) AS rows, COALESCE(SUM(rev),0) AS rev_sum FROM personal_fact'),aggregate,'COUNT+SUM(rev) is unchanged by the move: it cannot token the view index');
 assert.equal(factRow(w.file,'film:y','rating').value,4,'the fact moved to the survivor');
 assert.equal(rows(w.file,"SELECT * FROM personal_fact WHERE film_id='film:x'").length,0);
 const versionEntry=CONSUMER_INVENTORY.find(entry=>entry.consumer.includes('viewIndexD1Version'));
 assert.equal(versionEntry.disposition,'retired-g5','after A open the leftover r segment is omitted; COUNT+SUM(rev) is still not a token');
 // every read seam leaves the database byte-identical
 const beforeHash=sha(w.file);
 const report=await operatorReport(w.env);
 assert.equal(report.stages.A.state,'open');assert.equal(report.stages.B.state,'unavailable');assert.equal(report.stages.C.state,'unavailable');
 assert.equal(report.compat.state,'observed');assert.equal(report.compat.generation,0,'G5 writers no longer bump the legacy generation');
 assert.equal(report.exits.bumpRequired,false);
 assert.equal(report.exits.total,CONSUMER_INVENTORY.length);
 assert.deepEqual(report.exits.byDisposition,{'adopted-g5':2,'retired-g5':3,'retained-compat':10});
 await readHandoverStatus(w.env);
 await readStageStatus(w.env,{stage:'B'});
 assert.equal(sha(w.file),beforeHash,'operator and status reads write nothing');
}

// ---- E  inventory completeness (per file) and dormancy ----
{
 const filesUnder=(root,ext)=>fs.readdirSync(root,{withFileTypes:true}).flatMap(entry=>{
  const full=path.join(root,entry.name);
  return entry.isDirectory()?filesUnder(full,ext):ext.some(suffix=>entry.name.endsWith(suffix))?[full]:[];
 });
 const excluded=new Set(['src/personal-consumer-exits.js','scripts/personal-consumer-inventory.mjs']);
 const scanned=new Set();
 for(const file of [...filesUnder('src',['.js']),...filesUnder('scripts',['.mjs','.js'])])
  if(/ratings_domain_authority/.test(fs.readFileSync(file,'utf8'))&&!excluded.has(file))scanned.add(file);
 const inventoried=new Set(CONSUMER_INVENTORY.map(entry=>entry.file));
 for(const file of scanned)assert.ok(inventoried.has(file),file+' pins the legacy generation but is not in CONSUMER_INVENTORY');
 for(const entry of CONSUMER_INVENTORY){
  assert.ok(fs.existsSync(entry.file),entry.file+' exists');
  if(!entry.indirect)assert.ok(/ratings_domain_authority/.test(fs.readFileSync(entry.file,'utf8')),entry.file+' names the legacy marker');
 }
 assert.equal(CONSUMER_INVENTORY.length,15);
 assert.equal(CONSUMER_INVENTORY.filter(entry=>entry.indirect).length,0,'no consumer reaches the marker indirectly');
 // no path literals banned by the src inventory scans appear in the src seam (the inventory data lives in scripts/)
 const seam=fs.readFileSync('src/personal-consumer-exits.js','utf8');
 for(const banned of ['letterboxd-admission-cutover-production','letterboxd-admission-freeze-audit','film-aggregate','personal-aggregate'])
  assert.ok(!seam.includes(banned),'the src seam does not name '+banned+' (inventory data lives in scripts/)');
 assert.ok(/personal-consumer-exits/.test(fs.readFileSync('build.mjs','utf8')),'the bundle includes the G5 seam');
 assert.ok(/PersonalConsumerExits/.test(fs.readFileSync('src/worker.js','utf8')),'handover wires the G5 seam');
 assert.ok(!/personal-consumer-exits|combinedFenceStatements/.test(fs.readFileSync('src/ratings-d1.js','utf8')),'ratings-d1.js does not import the seam');
 const bundle=fs.readFileSync(workerBundle().index,'utf8');
 for(const name of ['readHandoverStatus','combinedFenceStatements'])
  assert.ok(bundle.includes(name),'the bundle contains '+name);
 assert.deepEqual(migrationFiles().filter(name=>/personal/i.test(name)),['0073_personal_facts_g1_candidate.sql','0089_personal_sync_run_working.sql','0090_personal_import_chunk_candidates.sql','0093_personal_stage_c_fields.sql'],'the Personal schema is the numbered G1 file plus the Stage C carriers 0089, 0090 and 0093');
 assert.equal(migrationHead(),Number(ACTIVE.at(-1).slice(0,4)),'the migration head is the active chain only');
}

console.log('personal-consumer-exits: ok');
