// AIR-881 / ADR 0251: the `prior_generation_settled` recovery proof at the D1 layer. Local sqlite stand-in over the full migration chain; nothing
// here calls Cloudflare, TMDB or production. Covers the coherent snapshot, the evidence predicate on real rows, the atomic pins of the two writes
// (hold clear and hop opening) and the writer inventory the pins rely on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import {candidateOwedDay} from '../src/domain/epg-priority-pause.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

// The FULL migration chain, in order, as production applies it (not a prefix).
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>name.replace(/\.sql$/,''));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-prior-generation-'));
let databases=0;
const migrated=()=>{
 const file=path.join(root,'p-'+(databases++)+'.sqlite');
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name+'.sql','utf8')).join('\n'),encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'migration failed');
 return d1Standin(file);
};
const evidenceSource=fs.readFileSync('src/discovery.js','utf8');
const slice=evidenceSource.slice(evidenceSource.indexOf('const PRIOR_GENERATION_TRANSIENT'),evidenceSource.indexOf('function assessInterruptedRecovery('));
const {priorGenerationEvidence}=new Function(slice+';return {priorGenerationEvidence};')();

const P='bc11a1c5-1a16-4be7-a60d-b8b5387f0021',C='11bfd05f-3981-4f6c-8a48-bfa7aa64cb46',STATUS_HOP='b21468b8-6f75-4659-817f-1871ab3068d2',DEAD_HOP='7de140be-ae4b-4428-896c-0e963561f626';
const NOW=Date.parse('2026-12-09T09:00:00.000Z');
const statusRecord={programmeRunId:P,hopId:STATUS_HOP,startedAt:'2026-12-08T03:10:55.665Z',finishedAt:'2026-12-08T03:12:05.783Z',stage:'complete'};
const continuationRecord={stage:'paused',reason:'interrupted',at:'2026-12-08T16:23:08.215Z',hopId:DEAD_HOP,remainingChunks:12,nextCatchUpAt:null,retryAt:null,programmeRunId:C,interruptions:2};
const workflowRecord=(over={})=>({instanceId:'discovery_x_1',programmeRunId:C,series:1,phase:'stopped',reason:'interrupted',recovery:{attempts:1,reason:'interrupted',at:'2026-12-08T16:26:02.753Z',dueAt:null,quarantined:false,hold:'owner_investigation',checkpoint:{hopId:DEAD_HOP,interruptions:2,at:'2026-12-08T16:23:08.215Z'}},...over});
const lit=text=>"'"+String(text).replace(/'/g,"''")+"'";
function seed({status=statusRecord,pubP={phase:'published',published:'2026-12-07T16:00:57.006Z',created:'2026-12-07T16:02:39.249Z'},pubC={phase:'published',published:'2026-12-08T16:17:05.170Z',created:'2026-12-08T16:18:41.480Z'},workflow=workflowRecord()}={}){
 const db=migrated(),text=JSON.stringify(status);
 db.sql("UPDATE discovery_epg_priority SET state='clear', owed_day_key=NULL, override_day_key=NULL WHERE id=1");
 // The pointer carries the run day and its certificate, as production does once the day's run is published and sealed (the priority pause admits it).
 db.sql(`UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id=${lit(C)}, published_programme_run_id=${lit(C)}, generation=405047 WHERE id=1`);
 db.sql(`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id=${lit(C)}, generation=9, madrid_run_key=${lit(candidateOwedDay(Date.now()))}, finalized_run_id=${lit(C)} WHERE id=1`);
 for(const [id,row] of [[P,pubP],[C,pubC]])if(row)db.sql(`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES (${lit(id)}, ${lit(row.phase)}, ${lit(row.published)}, 'x', ${lit(row.created)})`);
 db.sql(`UPDATE discovery_status SET programme_run_id=${lit(P)}, generation=404844, payload_json=${lit(text)} WHERE id=1`);
 db.sql(`UPDATE discovery_checkpoint SET programme_run_id=${lit(P)}, generation=404844, hop_id=${lit(status.hopId)}, payload_json=${lit(text)} WHERE id=1`);
 db.sql(`UPDATE discovery_continuation SET revision=3, programme_run_id=${lit(C)}, payload_json=${lit(JSON.stringify(continuationRecord))} WHERE id=1`);
 db.sql(`UPDATE discovery_workflow SET revision=5, instance_id=${lit(workflow.instanceId)}, programme_run_id=${lit(C)}, series=${workflow.series}, payload_json=${lit(JSON.stringify(workflow))} WHERE id=1`);
 return db;
}
const envOf=db=>({DB:db,BUCKET:new MemoryBucket(),discoveryLease:null});
const held={kind:'held',now:NOW},gate={kind:'gate',now:NOW,owner:{instanceId:'discovery_x_1',series:1}};
const evaluate=async(db,admission=held,record=continuationRecord)=>priorGenerationEvidence(await Authority.readRecoveryProofSnapshot(envOf(db)),record,admission);

// 1. The snapshot: one batch, fixed statement plan, both publication rows chosen inside the batch.
{
 const db=seed(),env=envOf(db);
 const before=db.calls.batches;
 const snapshot=await Authority.readRecoveryProofSnapshot(env);
 assert.equal(db.calls.batches-before,1,'one batch');
 assert.ok(snapshot.statements===11||snapshot.statements===10);
 assert.equal(snapshot.prior.programmeRunId,P);assert.equal(snapshot.current.programmeRunId,C);
 assert.equal(snapshot.pointer.generation,9);assert.equal(snapshot.authority.generation,405047);
 assert.equal(snapshot.workflow.revision,5);assert.equal(snapshot.continuation.revision,3);assert.equal(snapshot.lease,null);
 const evidence=await evaluate(db);
 assert.equal(evidence.ok,true,JSON.stringify(evidence));
 assert.deepEqual(evidence.pins,{generation:405047,pointer:{programmeRunId:C,generation:9},workflowRevision:5,continuationRevision:3,noLiveLease:true});
 // A non-D1 authority is refused by the gate read itself (the caller only asks when the authority it read is D1, and treats a throw as unavailable).
 const r2=seed();r2.sql("UPDATE discovery_authority SET mode='r2' WHERE id=1");
 await assert.rejects(()=>Authority.readRecoveryProofSnapshot(envOf(r2)),/discovery_unavailable/);
}

// 2. Evidence refusals, each with its own cause, and the admission contexts.
{
 const cases=[
  ['status of an unpublished generation',seed({pubP:null}),held,'status_generation_unpublished'],
  ['status of a withheld generation',seed({pubP:{phase:'withheld',published:null,created:'2026-12-07T16:02:39.249Z'}}),held,'status_generation_unpublished'],
  ['a generation later than C',seed({pubP:{phase:'published',published:'2026-12-09T01:00:00.000Z',created:'2026-12-09T01:01:00.000Z'}}),held,'publication_order'],
  ['orders that disagree',seed({pubP:{phase:'published',published:'2026-12-07T16:00:57.006Z',created:'2026-12-09T01:01:00.000Z'}}),held,'publication_order'],
  ['contradictory C stamps',seed({pubC:{phase:'published',published:'2026-12-08T16:17:05.170Z',created:'2026-12-08T10:00:00.000Z'}}),held,'publication_contradictory'],
  ['status finished after the current publication',seed({status:{...statusRecord,finishedAt:'2026-12-08T16:17:06.000Z'}}),held,'status_after_publication'],
  ['unfinished foreign status',seed({status:{...statusRecord,finishedAt:null}}),held,'status_malformed'],
  ['status of the same hop',seed({status:{...statusRecord,hopId:DEAD_HOP}}),held,'status_finished'],
  ['no owner for a live-owner context',seed(),{kind:'gate',now:NOW},'owner_required'],
  ['a different owner',seed(),{kind:'gate',now:NOW,owner:{instanceId:'discovery_x_2',series:2}},'not_owner'],
  ['a held record at the owner gate',seed(),gate,'workflow_state'],
  ['an unheld record at the held re-evaluation',seed({workflow:workflowRecord({recovery:{attempts:1,reason:'interrupted',at:'2026-12-08T16:26:02.753Z',dueAt:null,quarantined:false,checkpoint:{hopId:DEAD_HOP,interruptions:2,at:'2026-12-08T16:23:08.215Z'}}})}),held,'workflow_state'],
  ['a quarantined series',seed({workflow:workflowRecord({recovery:{attempts:4,reason:'recovery_exhausted',at:'2026-12-08T16:26:02.753Z',dueAt:null,quarantined:true}})}),held,'quarantined'],
 ];
 for(const [name,db,admission,cause] of cases){const evidence=await evaluate(db,admission);assert.equal(evidence.ok,false,name);assert.equal(evidence.cause,cause,name);}
 // A continuation that moved since the caller's read.
 assert.equal((await evaluate(seed(),held,{...continuationRecord,interruptions:3})).cause,'continuation_changed');
 // Status and checkpoint that disagree.
 const split=seed();split.sql("UPDATE discovery_checkpoint SET payload_json=payload_json||' ' WHERE id=1");
 assert.equal((await evaluate(split)).cause,'status_checkpoint_disagree');
 // A payload whose identity disagrees with its row.
 const row=seed();row.sql(`UPDATE discovery_checkpoint SET programme_run_id=${lit(C)} WHERE id=1`);
 assert.notEqual((await evaluate(row)).ok,true);
 // The unheld owner context, with the busy `waiting` phase admitted and a plain `waiting` refused.
 const unheld={attempts:1,reason:'interrupted',at:'2026-12-08T16:26:02.753Z',dueAt:'2026-12-09T08:00:00.000Z',quarantined:false,checkpoint:{hopId:DEAD_HOP,interruptions:2,at:continuationRecord.at}};
 for(const [phase,reason,ok] of [['starting',null,true],['running',null,true],['waiting','busy',true],['waiting','timer',false],['stopped','interrupted',false]]){
  const evidence=await evaluate(seed({workflow:workflowRecord({phase,reason,recovery:unheld})}),gate);
  assert.equal(evidence.ok,ok,phase+'/'+reason+' '+JSON.stringify(evidence));
 }
 // A not-yet-due backoff is retryable, not a hold.
 const notDue=await evaluate(seed({workflow:workflowRecord({phase:'running',reason:null,recovery:{...unheld,dueAt:'2026-12-09T09:30:00.000Z'}})}),gate);
 assert.equal(notDue.cause,'backoff');
}


// 2b. ADR 0251 review: checkpoint identity against the snapshot, malformed continuation identity, lease singleton, report separate from admission,
// and the unavailable coherent batch.
{
 const moved=seed({workflow:workflowRecord({recovery:{...workflowRecord().recovery,checkpoint:{hopId:'older',interruptions:1,at:'2026-12-01T00:00:00.000Z'}}})});
 assert.equal((await evaluate(moved)).cause,'continuation_changed','a held note that is not the snapshot continuation');
 const nohop=seed();nohop.sql("UPDATE discovery_continuation SET payload_json=json_remove(payload_json,'$.hopId') WHERE id=1");
 assert.equal((await evaluate(nohop,held,{...continuationRecord,hopId:undefined})).cause,'continuation_malformed','two missing hops are not equal');
 const badInterruptions=seed();badInterruptions.sql("UPDATE discovery_continuation SET payload_json=json_set(payload_json,'$.interruptions','x') WHERE id=1");
 assert.equal((await evaluate(badInterruptions,held,{...continuationRecord,interruptions:'x'})).cause,'continuation_malformed');
 const noLease=seed();noLease.sql('DELETE FROM discovery_lease');
 assert.equal((await evaluate(noLease)).cause,'lease_malformed','a missing lease singleton is not a free lease');
 const badLease=seed();
 // The schema may reject a non-numeric expiry; either outcome must not read the lease as free.
 let badWritten=true;try{badLease.sql("UPDATE discovery_lease SET lease_id='l', expires_at='not-a-number' WHERE id=1");}catch{badWritten=false;}
 if(badWritten)assert.equal((await evaluate(badLease)).cause,'lease_malformed','a malformed expiry is not a free lease');
 // The report-only kind reports the evidence and applies no admission condition: a live lease, a quarantine and a hold do not change it.
 const reportDb=seed({workflow:workflowRecord({recovery:{attempts:4,reason:'recovery_exhausted',at:'x',dueAt:null,quarantined:true}})});
 reportDb.sql(`UPDATE discovery_lease SET lease_id='live', expires_at=${NOW+60000} WHERE id=1`);
 const reported=await evaluate(reportDb,{kind:'report',now:NOW});
 assert.equal(reported.ok,true,JSON.stringify(reported));
 // No coherent batch, no snapshot: sequential SELECTs are never an equivalent.
 const real=seed(),noBatch={prepare:(...args)=>real.prepare(...args)};
 await assert.rejects(()=>Authority.readRecoveryProofSnapshot({DB:noBatch,BUCKET:new MemoryBucket(),discoveryLease:null}),/discovery_unavailable/);
 // A pin set whose evaluated revision is not the write's own compare-and-swap revision is a conflict, never carried unused.
 const db=seed(),pins=(await evaluate(db)).pins;
 assert.equal((await Authority.writeWorkflow(envOf(db),workflowRecord(),'d1:workflow:5',{recoveryPins:{...pins,workflowRevision:4}})).pinConflict,true);
 assert.equal((await Authority.writeContinuation(envOf(db),continuationRecord,'d1:3',{recoveryPins:{...pins,continuationRevision:2}})).pinConflict,true);
}

// 3. The lease condition is scoped to the admission point.
{
 const db=seed({workflow:workflowRecord({phase:'running',reason:null,recovery:{attempts:1,reason:'interrupted',at:'x',dueAt:null,quarantined:false}})});
 db.sql(`UPDATE discovery_lease SET lease_id='lease-1', expires_at=${NOW+60000} WHERE id=1`);
 assert.equal((await evaluate(db,gate)).cause,'lease_live');
 const post=await evaluate(db,{kind:'advance_post',now:NOW,owner:gate.owner,leaseId:'lease-1'});
 assert.equal(post.ok,true,JSON.stringify(post));assert.equal(post.pins.leaseId,'lease-1');assert.equal(post.pins.noLiveLease,undefined);
 assert.equal((await evaluate(db,{kind:'advance_post',now:NOW,owner:gate.owner,leaseId:'lease-2'})).cause,'lease_lost');
 db.sql(`UPDATE discovery_lease SET expires_at=${NOW-1} WHERE id=1`);
 assert.equal((await evaluate(db,gate)).ok,true,'an expired lease is not a pre-lease blocker');
}

// 4. The pins of the two writes: each failing as a pinConflict that writes nothing.
{
 const record={...workflowRecord(),recovery:{attempts:1,reason:'interrupted',at:'x',dueAt:'2026-12-09T09:01:00.000Z',quarantined:false}};
 const pinsOf=async db=>(await evaluate(db)).pins;
 const attempt=async(db,pins,expected='d1:workflow:5')=>Authority.writeWorkflow(envOf(db),record,expected,{recoveryPins:pins});
 const fresh=()=>seed();
 { // success moves the record and the discovery generation together
  const db=fresh(),pins=await pinsOf(db),result=await attempt(db,pins);
  assert.equal(result.saved,true);assert.equal(db.sql('SELECT generation FROM discovery_authority WHERE id=1')[0].generation,405048);
  assert.equal(JSON.parse(db.sql('SELECT payload_json FROM discovery_workflow WHERE id=1')[0].payload_json).recovery.hold,undefined);
 }
 const refused=async(name,mutate)=>{
  const db=fresh(),pins=await pinsOf(db);mutate(db);
  const result=await attempt(db,pins);
  assert.equal(result.saved,false,name);assert.equal(result.pinConflict,true,name);
  assert.equal(JSON.parse(db.sql('SELECT payload_json FROM discovery_workflow WHERE id=1')[0].payload_json).recovery.hold,'owner_investigation','nothing written: '+name);
 };
 await refused('a status write (generation moved)',db=>db.sql("UPDATE discovery_authority SET generation=generation+1 WHERE id=1"));
 await refused('a pointer-only publication move',db=>db.sql("UPDATE published_epg_authority SET generation=generation+1 WHERE id=1"));
 await refused('a different pointer run',db=>db.sql("UPDATE published_epg_authority SET programme_run_id='zzz' WHERE id=1"));
 await refused('a live foreign lease at the commit',db=>db.sql("UPDATE discovery_lease SET lease_id='other', expires_at=CAST(strftime('%s','now') AS INTEGER)*1000+600000 WHERE id=1"));
 { // a lease acquired and released before the commit is not detected and not a blocker
  const db=fresh(),pins=await pinsOf(db);
  db.sql("UPDATE discovery_lease SET lease_id='other', expires_at=CAST(strftime('%s','now') AS INTEGER)*1000+600000 WHERE id=1");
  db.sql("UPDATE discovery_lease SET lease_id=NULL, expires_at=0 WHERE id=1");
  assert.equal((await attempt(db,pins)).saved,true);
 }
 { // a lost revision compare-and-swap
  const db=fresh(),pins=await pinsOf(db);
  assert.equal((await attempt(db,pins,'d1:workflow:4')).saved,false);
 }
 { // a missing or malformed pin set never writes
  const db=fresh();
  assert.equal((await attempt(db,{generation:405047})).pinConflict,true);
  assert.equal((await attempt(db,{generation:1,pointer:{programmeRunId:C,generation:9},noLiveLease:true})).pinConflict,true);
 }
 // hop opening: exact lease and owner identity
 const running=workflowRecord({phase:'running',reason:null,recovery:{attempts:1,reason:'interrupted',at:'x',dueAt:null,quarantined:false}});
 const open=async(mutate,leaseId='lease-1')=>{
  const db=seed({workflow:running});db.sql("UPDATE discovery_lease SET lease_id='lease-1', expires_at=CAST(strftime('%s','now') AS INTEGER)*1000+600000 WHERE id=1");
  const snapshot=await Authority.readRecoveryProofSnapshot(envOf(db));
  const evidence=priorGenerationEvidence(snapshot,continuationRecord,{kind:'advance_post',now:Date.now(),owner:gate.owner,leaseId});
  assert.equal(evidence.ok,true,JSON.stringify(evidence));
  if(mutate)mutate(db);
  return {db,result:await Authority.writeContinuation(envOf(db),{...continuationRecord,stage:'running',reason:null,hopId:'new-hop'},'d1:3',{recoveryPins:evidence.pins})};
 };
 assert.equal((await open()).result.saved,true);
 assert.equal((await open(db=>db.sql("UPDATE discovery_lease SET lease_id='other' WHERE id=1"))).result.pinConflict,true,'another lease holder');
 assert.equal((await open(db=>db.sql("UPDATE discovery_lease SET expires_at=1 WHERE id=1"))).result.pinConflict,true,'an expired lease');
 assert.equal((await open(db=>db.sql("UPDATE discovery_workflow SET instance_id='discovery_x_2' WHERE id=1"))).result.pinConflict,true,'a foreign owner');
 assert.equal((await open(db=>db.sql("UPDATE discovery_workflow SET payload_json=json_set(payload_json,'$.recovery.hold','x') WHERE id=1"))).result.pinConflict,true,'a hold installed');
 assert.equal((await open(db=>db.sql("UPDATE discovery_workflow SET payload_json=json_set(payload_json,'$.recovery.quarantined',json('true')) WHERE id=1"))).result.pinConflict,true,'quarantine');
 assert.equal((await open(db=>db.sql("UPDATE published_epg_authority SET generation=generation+1 WHERE id=1"))).result.pinConflict,true,'a publication');
 // Writes without pins are byte for byte what they were.
 {
  const db=seed(),result=await Authority.writeContinuation(envOf(db),{...continuationRecord,remainingChunks:11},'d1:3');
  assert.equal(result.saved,true);assert.equal(result.pinConflict,undefined);
 }
}

// 5. Writer inventory: every statement that writes a pinned record sits in a batch that advances the discovery generation, so the evaluated
// generation covers it. A new writer that does not is a failure of this test, not an assumption.
{
 // Every file of src/ (recursively) that can write a pinned record. A writer outside discovery-authority.js is itself a failure: the evaluated generation
 // would not cover it. The runtime counterpart (every real batch of the end-to-end scenario) is in discovery-prior-generation-e2e.mjs.
 const files=[];const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const full=path.join(dir,entry.name);if(entry.isDirectory())walk(full);else if(/\.(js|mjs)$/.test(entry.name))files.push(full);}};walk('src');
 const pattern=/(UPDATE|INSERT INTO|REPLACE INTO|DELETE FROM)\s+(discovery_status|discovery_checkpoint|discovery_continuation|discovery_workflow)\b/g;
 const found=[];
 for(const file of files){
  const source=fs.readFileSync(file,'utf8');let match;
  while((match=pattern.exec(source))){
   const window=source.slice(Math.max(0,match.index-900),match.index+1500);
   found.push({file,verb:match[1],table:match[2],line:source.slice(0,match.index).split('\n').length,advances:/UPDATE discovery_authority SET generation=generation\+1/.test(window)||/\bfence\(current,/.test(window)});
  }
 }
 assert.ok(found.length>=4,'the inventory found the writers');
 assert.ok(found.every(item=>item.file.endsWith('src/discovery-authority.js')||item.file.endsWith('src\\discovery-authority.js')),'no writer of a pinned record outside the authority module: '+JSON.stringify(found.filter(item=>!item.file.includes('discovery-authority'))));
 const source=fs.readFileSync('src/discovery-authority.js','utf8');
 assert.match(source.slice(source.indexOf('function fence('),source.indexOf('function fence(')+400),/SET generation=generation\+1/,'the fence helper advances the generation');
 const uncovered=found.filter(item=>!item.advances);
 assert.deepEqual(uncovered,[],'writers that do not advance the discovery generation: '+JSON.stringify(uncovered));
 // The lease writers must NOT be assumed to advance it (the reason the lease is its own pin).
 assert.doesNotMatch(source.slice(source.indexOf('export async function acquireLease'),source.indexOf('export async function acquireLease')+2500),/UPDATE discovery_authority SET generation/);
}
console.log('discovery-prior-generation-proof: ok');
