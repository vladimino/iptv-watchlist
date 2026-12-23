// AIR-843 (ADR 0246 node I6b) adopted at AIR-915 G5. Synthetic worlds only, on the REAL migration chain plus the
// STAGED Personal schema (scratch SQLite files via the AIR-836 support harness; nothing is applied anywhere). Covered:
//  A  typed unavailable: no schema, no binding, closed/held/moved markers; preview capture never falls back
//  B  handover status preserves the pre-C live proof (Watchlist + Ratings + control etags); a fact write does not
//     trip the fence after G5; an explicit leftover bump still does; etag and Stage A marker drift still refuse
//  B2 after C open: skip ratings_document, pin I5b revs, ratings d1/open without generation; fact writes do not
//     trip; an executor rev change does
//  C  ZIP preview: one-batch coherent capture, outcomes decided on the captured rows with the retained comparator
//     and proven equal to the AIR-836 writer's outcomes, token bound to the captured rows, drift on fact/floor
//     commits, typed unavailable on read failure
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
const {readStageStatus,readHandoverStatus,sameHandoverEvidence,combinedFenceStatements,HANDOVER_KEYS,archivePreviewObservation,capturePreview,previewOutcomes,checkPreviewToken}=exits;
const KEY='lb-x',SRC='letterboxd:x';
const tick=clock();
const write=(env,filmId,kind,observation,extra={})=>writeObservation(env,{filmId,kind,observation,sourceKey:SRC,now:tick,...extra});
const floor=(env,filmId,kind,observation,extra={})=>publishFloor(env,{filmId,kind,observation,sourceKey:SRC,now:tick,...extra});
const R=(value,at,source,extra)=>obs(KEY,'rating',value,at,source,extra);
const rejects=async(promise,code)=>{await assert.rejects(promise,error=>{assert.ok(error instanceof PersonalFactsError,String(error));assert.equal(error.code,code);return true;});};
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const seedWatchlist=(file,generationNumber=3)=>sql(file,`INSERT INTO watchlist_authority VALUES (1,'d1',${generationNumber},'open') ON CONFLICT(id) DO UPDATE SET mode='d1',generation=excluded.generation,writes='open';`);
const seedDocs=file=>{for(const [i,key] of HANDOVER_KEYS.entries())sql(file,`INSERT INTO ratings_document VALUES ('${key}',0,'{}','etag-${i}','2026-12-06T09:00:00.000Z') ON CONFLICT(key,part) DO UPDATE SET etag=excluded.etag;`);};
const arch=(value,at,ref='sha-x')=>archivePreviewObservation({factKey:KEY,fact:'rating',value,observedAt:at,sourceRef:ref});

// ---- A  typed unavailable, mixed markers, no fallback in capture ----
{
 const bare=world({template:before,ratingsD1:false});
 const bareEnv={DB:d1Standin(bare.file)};
 for(const stage of ['A','B','C'])assert.deepEqual(await readStageStatus(bareEnv,{stage}),{stage,state:'unavailable',reason:'stage_not_open',detail:'schema_absent'},stage);
 assert.equal((await capturePreview(bareEnv,['film:a'])).state,'unavailable');
 assert.equal((await readHandoverStatus(bareEnv)).ok,false);
 assert.deepEqual(await readStageStatus({},{stage:'A'}),{stage:'A',state:'unavailable',reason:'personal_unavailable',detail:'no_database_binding'});
 assert.deepEqual(await capturePreview({},['film:a']),{state:'unavailable',reason:'personal_unavailable',detail:'no_database_binding'});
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
  const captured=await capturePreview(w.env,['film:a']);
  assert.equal(captured.state,'unavailable');assert.equal(captured.reason,reason);
 }
 const onlyB=world({stageA:false,stageB:true});
 assert.equal((await readStageStatus(onlyB.env,{stage:'A'})).state,'unavailable');
 assert.equal((await readStageStatus(onlyB.env,{stage:'B'})).state,'open');
}

// ---- B  full handover proof preserved; composed fence refuses every drift class ----
{
 const w=world(); // A open gen 1/flip 1, legacy d1/open gen 0
 seedWatchlist(w.file);seedDocs(w.file);
 sql(w.file,"UPDATE ratings_domain_authority SET generation=7 WHERE id=1;");
 const status=await readHandoverStatus(w.env);
 assert.equal(status.ok,true);
 assert.deepEqual(status.watchlist,{mode:'d1',writes:'open',generation:3});
 assert.deepEqual(status.ratings,{mode:'d1',cutover:'open',generation:7});
 assert.deepEqual(status.etags,['etag-0','etag-1','etag-2']);
 assert.equal(status.personal.state,'open');assert.equal(status.personal.generation,1);assert.equal(status.personal.flipGeneration,1);
 assert.deepEqual(status.evidence,{watchlistGeneration:3,ratingsGeneration:7,keys:[...HANDOVER_KEYS],etags:['etag-0','etag-1','etag-2']});
 assert.ok(sameHandoverEvidence(status.evidence,status.evidence));
 // a missing document row reads as the live proof reads it: etag '' (absence is a proven state, not unreadable)
 const sparse=world();seedWatchlist(sparse.file);
 const sparseStatus=await readHandoverStatus(sparse.env);
 assert.deepEqual(sparseStatus.etags,['','','']);assert.equal(sparseStatus.ok,true);
 // legacy held refuses the proof even with Personal open; Personal closed does not weaken the legacy proof
 const heldLegacy=world();seedWatchlist(heldLegacy.file);seedDocs(heldLegacy.file);
 sql(heldLegacy.file,"UPDATE ratings_domain_authority SET mode='d1',cutover='held',generation=7 WHERE id=1;");
 assert.equal((await readHandoverStatus(heldLegacy.env)).ok,false);
 const closedP=world({stageA:false});seedWatchlist(closedP.file);seedDocs(closedP.file);
 const closedStatus=await readHandoverStatus(closedP.env);
 assert.equal(closedStatus.ok,true,'the legacy proof is preserved pre-flip');assert.equal(closedStatus.personal.state,'unavailable');
 // the fence executes the complete live expression, with and without the Stage A pin composed in
 const applyFence=async(ww,evidence,personalGeneration=null)=>{
  const statements=combinedFenceStatements(evidence,personalGeneration);
  assert.ok(statements);
  await ww.env.DB.batch(statements.map(([text,params])=>ww.env.DB.prepare(text).bind(...params)));
 };
 const evidence=status.evidence;
 await applyFence(w,evidence); // legacy-only composition
 assert.equal(one(w.file,'SELECT ok FROM letterboxd_sync_fence WHERE id=1').ok,1);
 await applyFence(w,evidence,1); // A-open world: Stage A pin composed in
 assert.equal(one(w.file,'SELECT ok FROM letterboxd_sync_fence WHERE id=1').ok,1);
 // control-document drift refuses (etag moved after capture), in both compositions
 sql(w.file,`UPDATE ratings_document SET etag='etag-moved' WHERE key='${HANDOVER_KEYS[1]}';`);
 await assert.rejects(applyFence(w,evidence));
 await assert.rejects(applyFence(w,evidence,1));
 sql(w.file,`UPDATE ratings_document SET etag='etag-1' WHERE key='${HANDOVER_KEYS[1]}';`);
 // AIR-915: a fact write does not bump and does not trip the pre-C fence; an explicit leftover bump still does
 await write(w.env,'film:a','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'b1'}));
 assert.equal(generation(w.file),7,'a fact write does not bump after G5');
 await applyFence(w,evidence,1);
 assert.equal(one(w.file,'SELECT ok FROM letterboxd_sync_fence WHERE id=1').ok,1);
 await write(w.env,'film:a','rating',await R(4.5,'2026-12-02T10:00:00.000Z','owner',{sourceRef:'b1b'}),{compatBump:true});
 assert.equal(generation(w.file),8,'explicit compatBump:true still bumps');
 await assert.rejects(applyFence(w,evidence,1));
 const fresh=await readHandoverStatus(w.env);
 assert.ok(sameHandoverEvidence(fresh.evidence,{...evidence,ratingsGeneration:8}));
 assert.ok(!sameHandoverEvidence(fresh.evidence,evidence));
 await applyFence(w,fresh.evidence,1); // fresh evidence passes; no transition happened on stale evidence above
 // stale watchlist pin and stale Stage A pin refuse in the same statement
 await assert.rejects(applyFence(w,{...fresh.evidence,watchlistGeneration:2},1));
 await assert.rejects(applyFence(w,fresh.evidence,2));
 sql(w.file,"UPDATE personal_stage SET generation=2 WHERE stage='A';"); // marker off its flip generation
 await assert.rejects(applyFence(w,fresh.evidence,1));
 // invalid evidence is null (the live no-protection refusal), never a weaker statement
 assert.equal(combinedFenceStatements(null),null);
 assert.equal(combinedFenceStatements({watchlistGeneration:3}),null);
 assert.equal(combinedFenceStatements({...evidence,keys:['x','y','z']}),null);
 assert.equal(combinedFenceStatements({...evidence,etags:['a']}),null);
 assert.equal(combinedFenceStatements(evidence,'1'),null);
}

// ---- B2  after C open: I5b revs, no document etags, fact writes do not trip ----
{
 const w=world({stageC:true});
 sql(w.file,CONTROL_SQL);
 seedWatchlist(w.file);
 sql(w.file,"UPDATE ratings_domain_authority SET generation=7 WHERE id=1;");
 sql(w.file,"INSERT INTO personal_executor (id,mode,from_mode,target_mode,epoch,rev) VALUES (1,'external',NULL,NULL,0,1);");
 const status=await readHandoverStatus(w.env);
 assert.equal(status.ok,true);
 assert.equal(status.etags,null);
 assert.deepEqual(status.keys,[]);
 assert.deepEqual(status.control,{executorRev:1,orchestrationRev:0,runId:'',runRev:0});
 assert.equal(status.personalC.state,'open');
 assert.ok(status.evidence.control);
 assert.equal(status.evidence.ratingsGeneration,undefined);
 const applyFence=async(ww,evidence,personalGeneration=null)=>{
  const statements=combinedFenceStatements(evidence,personalGeneration);
  assert.ok(statements);
  await ww.env.DB.batch(statements.map(([text,params])=>ww.env.DB.prepare(text).bind(...params)));
 };
 await applyFence(w,status.evidence,1);
 assert.equal(one(w.file,'SELECT ok FROM letterboxd_sync_fence WHERE id=1').ok,1);
 await write(w.env,'film:a','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'c-open'}));
 assert.equal(generation(w.file),7,'a fact write does not move ratings generation');
 await applyFence(w,status.evidence,1);
 assert.equal(one(w.file,'SELECT ok FROM letterboxd_sync_fence WHERE id=1').ok,1,'a fact write does not trip the C-open fence');
 sql(w.file,'UPDATE personal_executor SET rev=rev+1 WHERE id=1;');
 await assert.rejects(applyFence(w,status.evidence,1),'an I5b executor rev change trips the fence');
 const fresh=await readHandoverStatus(w.env);
 assert.equal(fresh.control.executorRev,2);
 await applyFence(w,fresh.evidence,1);
}

// ---- C  coherent capture, outcome parity with the writer, token bound to captured rows ----
{
 // one batch: marker + facts + floors are a single db.batch call
 const w=world();
 await write(w.env,'film:a','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'c1'}),{compatBump:false});
 const batchesBefore=w.env.DB.calls.batches,statementsBefore=w.env.DB.calls.statements;
 const capture=await capturePreview(w.env,['film:a','film:b']);
 assert.equal(w.env.DB.calls.batches,batchesBefore+1,'capture is one batch');
 assert.equal(w.env.DB.calls.statements,statementsBefore+3,'marker, facts and floors ride the same batch');
 assert.equal(capture.state,'captured');assert.equal(capture.generation,1);assert.equal(capture.flipGeneration,1);
 assert.equal(capture.factRows,1);assert.equal(capture.floorRows,0);assert.equal(capture.films,2);
 assert.deepEqual(await checkPreviewToken(w.env,capture),{status:'stable',changed:[]});
 // the token is bound to the captured rows: outcomes from the old capture differ from a fresh capture after a write
 const incoming=await arch(4.5,'2026-12-03T10:00:00.000Z');
 assert.equal(previewOutcomes(capture,[{filmId:'film:a',kind:'rating',observation:incoming}])[0].outcome,'replaces');
 await write(w.env,'film:a','rating',await R(5,'2026-12-05T10:00:00.000Z','owner',{sourceRef:'c2'}),{compatBump:false});
 assert.equal(previewOutcomes(capture,[{filmId:'film:a',kind:'rating',observation:incoming}])[0].outcome,'replaces','the captured rows still decide');
 const freshCapture=await capturePreview(w.env,['film:a']);
 assert.equal(previewOutcomes(freshCapture,[{filmId:'film:a',kind:'rating',observation:incoming}])[0].outcome,'older','the fresh rows decide differently');
 assert.deepEqual(await checkPreviewToken(w.env,capture),{status:'drift',changed:['personal_facts_revision']});
 // a compat bump alone (no row change) is not drift; a floor-only commit is
 sql(w.file,"UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1;");
 assert.deepEqual(await checkPreviewToken(w.env,freshCapture),{status:'stable',changed:[]});
 const revBefore=factRow(w.file,'film:a','rating').rev;
 await floor(w.env,'film:a','rating',await R(4,'2026-12-01T12:00:00.000Z','letterboxd_films_list',{sourceRef:'scan-c'}),{compatBump:false});
 assert.equal(factRow(w.file,'film:a','rating').rev,revBefore,'the floor commit left the fact rev unchanged');
 assert.deepEqual(await checkPreviewToken(w.env,freshCapture),{status:'drift',changed:['personal_facts_revision']});
 // writes outside the previewed set are not drift
 const ow=world();
 await write(ow.env,'film:a','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'o1'}),{compatBump:false});
 const ocapture=await capturePreview(ow.env,['film:a']);
 await write(ow.env,'film:b','rating',await R(2,'2026-12-01T11:00:00.000Z','owner',{sourceRef:'o2'}),{compatBump:false});
 assert.deepEqual(await checkPreviewToken(ow.env,ocapture),{status:'stable',changed:[]});
 // marker movement: reopen at a new generation drifts, leaving the flip generation is unavailable
 const mw=world();
 const mcapture=await capturePreview(mw.env,['film:a']);
 sql(mw.file,"UPDATE personal_stage SET generation=2,flip_generation=2 WHERE stage='A';");
 assert.deepEqual(await checkPreviewToken(mw.env,mcapture),{status:'drift',changed:['personal_stage_generation']});
 sql(mw.file,"UPDATE personal_stage SET generation=3 WHERE stage='A';");
 assert.deepEqual(await checkPreviewToken(mw.env,mcapture),{status:'unavailable',changed:['personal_stage_unavailable']});
 // an unproven token proves nothing, bad ids are typed refusals, and unreadable rows fail closed typed (no throw)
 assert.deepEqual(await checkPreviewToken(mw.env,{state:'unavailable',reason:'stage_not_open'}),{status:'unavailable',changed:['personal_preview_token_invalid']});
 assert.deepEqual(await checkPreviewToken(mw.env,null),{status:'unavailable',changed:['personal_preview_token_invalid']});
 await rejects(capturePreview(mw.env,['not-a-film']),'invalid_film_id');
 await rejects(capturePreview(mw.env,'film:a'),'invalid_film_id');
 assert.throws(()=>previewOutcomes({state:'unavailable',reason:'stage_not_open',detail:'schema_absent'},[]),error=>error instanceof PersonalFactsError&&error.code==='stage_not_open');
 const broken={DB:{prepare:()=>({bind:()=>({first:async()=>{throw new Error('boom');},all:async()=>{throw new Error('boom');}})}),batch:async()=>{throw new Error('boom');}}};
 assert.deepEqual(await capturePreview(broken,['film:a']),{state:'unavailable',reason:'personal_unavailable',detail:'preview_capture'});
 assert.deepEqual(await checkPreviewToken(broken,mcapture),{status:'unavailable',changed:['personal_unavailable']});
 const goodCapture=await capturePreview(ow.env,['film:a']);
 assert.deepEqual(await checkPreviewToken(broken,goodCapture),{status:'unavailable',changed:['personal_unavailable']});
 // parity: preview outcomes on captured rows equal the real writer's outcomes for the same observations
 const parity=async(name,setup,observation,expected)=>{
  const pw=world();
  await setup(pw);
  const pc=await capturePreview(pw.env,['film:a']);
  const [outcome]=previewOutcomes(pc,[{filmId:'film:a',kind:'rating',observation}]);
  assert.equal(outcome.outcome,expected,name+' preview outcome');
  const written=await write(pw.env,'film:a','rating',observation,{compatBump:false});
  assert.equal(written.outcome,expected,name+' writer outcome');
  assert.equal(outcome.outcome,written.outcome,name+' parity');
  return {pw,outcome,pc};
 };
 await parity('new',async()=>{},await arch(4,'2026-12-01T10:00:00.000Z'),'new');
 await parity('replaces',async pw=>{await write(pw.env,'film:a','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'s1'}),{compatBump:false});},await arch(5,'2026-12-02T10:00:00.000Z'),'replaces');
 await parity('older',async pw=>{await write(pw.env,'film:a','rating',await R(4,'2026-12-05T10:00:00.000Z','owner',{sourceRef:'s2'}),{compatBump:false});},await arch(5,'2026-12-02T10:00:00.000Z'),'older');
 { // unchanged: the incoming observation is the stored one (same id), decided before the tie-break
  const same=await arch(4,'2026-12-01T10:00:00.000Z','same-ref');
  const pw=world();
  await write(pw.env,'film:a','rating',same,{compatBump:false});
  const pc=await capturePreview(pw.env,['film:a']);
  const [outcome]=previewOutcomes(pc,[{filmId:'film:a',kind:'rating',observation:same}]);
  assert.equal(outcome.outcome,'unchanged','equal-id preview outcome');
  assert.equal((await write(pw.env,'film:a','rating',same,{compatBump:false})).outcome,'unchanged','equal-id writer outcome');
 }
 await parity('clear rating',async pw=>{await write(pw.env,'film:a','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'s3'}),{compatBump:false});},await arch(null,'2026-12-02T10:00:00.000Z'),'replaces');
 { // floor dominance: a newer scan floor beats an older incoming observation in preview and writer alike
  const pw=world();
  await write(pw.env,'film:a','rating',await R(5,'2026-12-10T10:00:00.000Z','owner',{sourceRef:'s4'}),{compatBump:false});
  await floor(pw.env,'film:a','rating',await R(5,'2026-12-10T10:00:00.000Z','letterboxd_films_list',{sourceRef:'scan-s4'}),{compatBump:false});
  const pc=await capturePreview(pw.env,['film:a']);
  const incoming=await arch(4,'2026-12-05T10:00:00.000Z');
  const [outcome]=previewOutcomes(pc,[{filmId:'film:a',kind:'rating',observation:incoming}]);
  assert.equal(outcome.outcome,'older','floor dominance preview outcome');
  assert.equal(outcome.current.value,5);
  assert.equal((await write(pw.env,'film:a','rating',incoming,{compatBump:false})).outcome,'older','floor dominance writer outcome');
 }
 // residual P1.2: outcomes are restricted to the captured set; the digest pins the selected set itself
 {
  const w=world();
  await write(w.env,'film:b','rating',await R(5,'2026-12-10T10:00:00.000Z','owner',{sourceRef:'x1'}),{compatBump:false});
  const onlyA=await capturePreview(w.env,['film:a']);
  const incomingB=await arch(4,'2026-12-01T10:00:00.000Z');
  assert.throws(()=>previewOutcomes(onlyA,[{filmId:'film:b',kind:'rating',observation:incomingB}]),error=>error instanceof PersonalFactsError&&error.code==='film_not_captured'&&error.detail==='film:b','an uncaptured film is rejected before the comparator, even though b has a newer rating');
  // the valid captured-empty case still decides: a is captured with no rows and reports new
  assert.equal(previewOutcomes(onlyA,[{filmId:'film:a',kind:'rating',observation:await arch(4,'2026-12-01T10:00:00.000Z')}])[0].outcome,'new');
  const empty=world();
  const ab=await capturePreview(empty.env,['film:a','film:b']);
  const ba=await capturePreview(empty.env,['film:b','film:a']);
  const justA=await capturePreview(empty.env,['film:a']);
  assert.equal(ab.digest,ba.digest,'the canonical digest is order-insensitive over the selected set');
  assert.notEqual(justA.digest,ab.digest,'the digest pins the selected set even when every row set is empty');
  assert.deepEqual(await checkPreviewToken(empty.env,ab),{status:'stable',changed:[]});
 }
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
 assert.deepEqual(report.exits.byDisposition,{'adopted-g5':4,'retired-g5':3,'i6a':5,'retained-compat':26,'ported-i6b':2,'historical-flip':3});
 const capture=await capturePreview(w.env,['film:y']);
 previewOutcomes(capture,[]);
 await checkPreviewToken(w.env,capture);
 await readHandoverStatus(w.env);
 await readStageStatus(w.env,{stage:'B'});
 assert.equal(sha(w.file),beforeHash,'operator/status/preview reads write nothing');
}

// ---- E  inventory completeness (per file) and dormancy ----
{
 const filesUnder=(root,ext)=>fs.readdirSync(root,{withFileTypes:true}).flatMap(entry=>{
  const full=path.join(root,entry.name);
  return entry.isDirectory()?filesUnder(full,ext):ext.some(suffix=>entry.name.endsWith(suffix))?[full]:[];
 });
 // src/schema-scope.js (AIR-930) names the table only in the schema footprint of an operation; it reads no generation and pins nothing.
 const excluded=new Set(['src/personal-consumer-exits.js','scripts/personal-consumer-inventory.mjs','src/schema-scope.js']);
 const scanned=new Set();
 for(const file of [...filesUnder('src',['.js']),...filesUnder('scripts',['.mjs','.js'])])
  if(/ratings_domain_authority/.test(fs.readFileSync(file,'utf8'))&&!excluded.has(file))scanned.add(file);
 const inventoried=new Set(CONSUMER_INVENTORY.map(entry=>entry.file));
 for(const file of scanned)assert.ok(inventoried.has(file),file+' pins the legacy generation but is not in CONSUMER_INVENTORY');
 for(const entry of CONSUMER_INVENTORY){
  assert.ok(fs.existsSync(entry.file),entry.file+' exists');
  if(!entry.indirect)assert.ok(/ratings_domain_authority/.test(fs.readFileSync(entry.file,'utf8')),entry.file+' names the legacy marker');
 }
 assert.equal(CONSUMER_INVENTORY.length,43);
 assert.equal(CONSUMER_INVENTORY.filter(entry=>entry.indirect).length,1,'only the archive preview reaches the marker indirectly, through ratingsGate');
 // no path literals banned by the src inventory scans appear in the src seam (the inventory data lives in scripts/)
 const seam=fs.readFileSync('src/personal-consumer-exits.js','utf8');
 for(const banned of ['canonical-letterboxd-claim','letterboxd-admission-documents-import','letterboxd-admission-cutover-production','letterboxd-admission-freeze-audit','film-aggregate','personal-claim-planner','personal-aggregate'])
  assert.ok(!seam.includes(banned),'the src seam does not name '+banned+' (inventory data lives in scripts/)');
 assert.ok(/personal-consumer-exits/.test(fs.readFileSync('build.mjs','utf8')),'the bundle includes the G5 seam');
 assert.ok(/PersonalConsumerExits/.test(fs.readFileSync('src/worker.js','utf8')),'handover wires the G5 seam');
 assert.ok(/PersonalConsumerExits/.test(fs.readFileSync('src/admin/letterboxd-archive.js','utf8')),'ZIP wires the G5 seam');
 assert.ok(!/personal-consumer-exits|capturePreview|combinedFenceStatements|previewOutcomes/.test(fs.readFileSync('src/ratings-d1.js','utf8')),'ratings-d1.js does not import the seam');
 const bundle=fs.readFileSync(workerBundle().index,'utf8');
 for(const name of ['capturePreview','previewOutcomes','combinedFenceStatements','personal_facts_revision'])
  assert.ok(bundle.includes(name),'the bundle contains '+name);
 assert.deepEqual(migrationFiles().filter(name=>/personal/i.test(name)),['0073_personal_facts_g1_candidate.sql','0089_personal_sync_run_working.sql','0090_personal_import_chunk_candidates.sql','0093_personal_stage_c_fields.sql'],'the Personal schema is the numbered G1 file plus the Stage C carriers 0089, 0090 and 0093');
 assert.equal(migrationHead(),Number(ACTIVE.at(-1).slice(0,4)),'the migration head is the active chain only');
}

console.log('personal-consumer-exits: ok');
