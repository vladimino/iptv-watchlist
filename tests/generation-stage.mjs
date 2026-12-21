import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createEpgRepository} from '../src/epg-repository.js';
import {DEFAULT_CHUNK_BYTES,DEFAULT_CHUNK_STATEMENTS,MAX_ROW_STATEMENT_BYTES,STAGE_CLAIM_TTL_MS,STAGE_TABLES,StageStop,chunkStatements,claimStage,commitStage,discardStage,failStage,openStage,planGeneration,publishStaged,readStage,renderedBytes,stageChunk,validateStage} from '../src/generation-stage.js';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {expectedStatements,measureGenerationUnit,syntheticGeneration} from '../scripts/d1-generation-size.mjs';
import {DAY,FINAL,PRODUCTION,SCALED,adapter,at,cleanup,context,database,dump,filmIds,ok,one,openSqlite,openSqliteStreaming,root,rows,schema,seedAttempts,sha256,sqlite,stopReason,withPrior} from './generation-stage-lib.mjs';
import {nonFunctional} from './suite-gate.mjs';

// AIR-418: part one of three (see tests/generation-stage-lib.mjs): the published generation at 1.25x. The withheld generation is generation-stage-withheld.mjs,
// the fault matrix generation-stage-faults.mjs.
// ADR-0021 implemented: a generation staged in bounded chunks and published by one commit writes exactly the final rows the
// legacy publishGeneration writes, at 1.25x the production order of magnitude, and every interruption, refusal or mismatch
// leaves the final tables as the previous commit left them.
try{
 // The legacy unit size stays measurable and its count formula holds; the migration adds staging tables and nothing else.
 for(const shape of [{films:3,showsPerFilm:2,candidates:7,showsPerCandidate:3},{films:0,showsPerFilm:1,candidates:5,showsPerCandidate:0},{films:4,showsPerFilm:0,candidates:0,showsPerCandidate:1}])assert.equal((await measureGenerationUnit(shape)).statements,expectedStatements(shape),JSON.stringify(shape));
 assert.deepEqual([...fs.readFileSync('migrations/0002_generation_stage.sql','utf8').matchAll(/CREATE TABLE ([a-z_]+)/g)].map(match=>match[1]),STAGE_TABLES);
 assert.doesNotMatch(fs.readFileSync('migrations/0002_generation_stage.sql','utf8'),/DROP|ALTER|CREATE VIEW|DELETE/);
 assert.equal(one(database('version'),'SELECT version FROM schema_contract;').version,2);
 for(const file of ['src/worker.js','build.mjs','wrangler.jsonc'])assert.doesNotMatch(fs.readFileSync(file,'utf8'),/generation-stage|0002_generation_stage/,file);

 // A published generation, at a caller-chosen cardinality and chunk cap: equality with the legacy write, a lost response, resume, replay and a refused second commit.
 async function provePublished(label,shape,limits,prefix=''){
  const capStatements=limits.maxStatements??DEFAULT_CHUNK_STATEMENTS,capBytes=limits.maxBytes??DEFAULT_CHUNK_BYTES;
  const generation=withPrior(syntheticGeneration({...shape,showsPerFilm:2,showsPerCandidate:2,runId:'run-2',previousRunId:'run-1'}));
  let planRows,chunkDigests;
  {
   const plan=planGeneration(generation,{sha256,...limits});
   assert.equal(plan.rows.length,shape.films*3+shape.candidates*3,label);
   assert.ok(plan.chunks.length>=2,label+' is more than one chunk');
   assert.ok(plan.chunks.every(chunk=>chunk.statements.length+3<=capStatements&&chunk.bytes+4096<=capBytes),label);
   for(const chunk of plan.chunks){const statements=chunkStatements(plan,chunk,context());assert.ok(statements.length<=capStatements);assert.ok(statements.reduce((sum,item)=>sum+renderedBytes(item.sql,item.params),0)<=capBytes);}
   planRows=plan.rows.length;chunkDigests=plan.chunks.map(chunk=>chunk.sha256);
  }
  {
   const again=planGeneration(generation,{sha256,...limits});
   assert.deepEqual(again.chunks.map(chunk=>chunk.sha256),chunkDigests,label+' plan is deterministic');
  }
  const chunkCount=chunkDigests.length;
  const legacy=database(prefix+'legacy',{films:shape.films,staged:false}),staged=database(prefix+'staged',{films:shape.films});
  const priorShape=shape===SCALED?PRODUCTION:shape;
  {
   const prior=syntheticGeneration({...priorShape,showsPerFilm:2,showsPerCandidate:2,runId:'run-1'});
   await createEpgRepository(openSqliteStreaming(legacy)).publishGeneration(prior);
   await publishStaged(adapter(staged),prior,{...context(),limits,report:[]});
  }
  assert.deepEqual(dump(staged),dump(legacy),label+' first generation equals the legacy write');
  for(const file of [legacy,staged])seedAttempts(file);
  const before=dump(staged);
  await createEpgRepository(openSqliteStreaming(legacy)).publishGeneration(generation);
  const middle=Math.floor(chunkCount/2);
  const interrupted=adapter(staged,{[1+middle]:'lost'});
  assert.equal(await stopReason(publishStaged(interrupted,generation,{...context(),limits,report:[]})),'error:injected lost response');
  assert.equal(interrupted.log.attempts.filter(item=>item.fault==='lost').length,1,label+' sent the uncertain write once');
  assert.deepEqual(dump(staged),before,label+' writes nothing to the final tables before the commit');
  assert.equal(one(staged,"SELECT state FROM generation_stage WHERE programme_run_id='run-2';").state,'loading');
  const resumed=[];
  await publishStaged(adapter(staged),generation,{...context(),limits,report:resumed});
  assert.equal(resumed[0].outcome,'committed');
  assert.equal(resumed[0].chunks.alreadyReceived,middle,label+' resumes at the first chunk without a receipt');
  assert.equal(resumed[0].chunks.sent,chunkCount-middle);
  assert.deepEqual(dump(staged),dump(legacy),label+' staged import equals publishGeneration');
  assert.equal(resumed[0].commit.statements,12);
  assert.ok(resumed[0].commit.bytes<6000);
  assert.equal(resumed[0].readback.rows,planRows);
  const replay=[];
  assert.equal((await publishStaged(adapter(staged),generation,{...context(),limits,report:replay})).replay,true);
  assert.equal(replay[0].outcome,'replay');
  await assert.rejects(commitStage(openSqlite(staged),planGeneration(generation,{sha256,...limits}),context()));
  assert.deepEqual(dump(staged),dump(legacy));
  return {rows:resumed[0].rows,chunks:chunkCount,bytes:resumed[0].bytes};
 }
 // Core keeps a small multi-chunk generation. The 1.25x cardinality (2,300 films, 27,749 candidates) is the nightly workload.
 const COMPACT={films:12,candidates:40};
 const compactLimits={maxStatements:40,maxBytes:200000};
 await provePublished('compact',COMPACT,compactLimits);
 {
  const withheld={...syntheticGeneration({...COMPACT,showsPerFilm:2,showsPerCandidate:2,runId:'run-w'}),phase:'withheld'};delete withheld.expectedProgrammeRunId;
  const prior=syntheticGeneration({...COMPACT,showsPerFilm:2,showsPerCandidate:2,runId:'run-1'});
  const legacyW=database('legacy-w',{films:COMPACT.films,staged:false}),stagedW=database('staged-w',{films:COMPACT.films});
  await createEpgRepository(openSqliteStreaming(legacyW)).publishGeneration(prior);
  await createEpgRepository(openSqliteStreaming(stagedW)).publishGeneration(prior);
  for(const file of [legacyW,stagedW])seedAttempts(file);
  await createEpgRepository(openSqliteStreaming(legacyW)).publishGeneration(withheld);
  const entry=[];
  await publishStaged(adapter(stagedW),withheld,{...context(),limits:compactLimits,report:entry});
  assert.equal(entry[0].commit.statements,8);
  assert.deepEqual(dump(stagedW),dump(legacyW),'compact withheld staged import equals publishGeneration');
  assert.equal(one(stagedW,'SELECT programme_run_id FROM published_generation;').programme_run_id,'run-1');
 }
 await nonFunctional('generation-stage-scaled',async()=>{
  // Memory (CI incident 2026-11-25): the plan and both generations are each hundreds of MB at this cardinality.
  const measured=await provePublished('1.25x',SCALED,{},'scaled-');
  console.log('1.25x staged generation (local SQLite):',JSON.stringify(measured));
 });
}finally{cleanup();}
console.log('Generation stage (published): compact multi-chunk equality, a lost response, resume, replay and a refused repeated commit; the 1.25x cardinality is nightly');
