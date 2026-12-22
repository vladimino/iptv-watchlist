import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-864 (ADR 0245 decision 16, P18 S2): the inert change-journal producer integrated into every real legacy writer
// path (prediction-d1 main, prediction-aux-d1 aux, prediction-recovery-intent recovery) over the REAL schema of
// migration 0068. Proves: inactive mode writes no journal and serves unchanged; active mode journals reconstructible
// evidence in the same atomic batch (guard first, commit head before the mutation, events last) for fingerprint,
// pointer, lineage (incl. removals), retry_or_hold (queue diff), profile, run_record, lease (zero-event head), stage,
// source_revision, manifest, outbox (admit/settle/fail/compact) and recovery_intent; replay is classified, a
// conflicting commit head rolls the source write back, a fenced closure refuses the writers, coverage over the three
// streams is exact, and a source audit enumerates every batch-writing function in the three writer modules.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as MC from '../src/prediction-migration-control.js';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as PredictionAux from '../src/prediction-aux-d1.js';
import * as Intent from '../src/prediction-recovery-intent.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';

const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const sha=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(canonical(value)))))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
const commitExtra=extra=>({[Symbol.for('iptv.prediction.commitExtra')]:extra});

async function world({onBatch=null}={}){
 const file=migrated();
 sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 sql(file,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
 sql(file,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
 sql(file,"INSERT OR REPLACE INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','tk0',"+(Date.now()+3600000)+",'"+JSON.stringify({runId:'r1',epoch:1})+"')");
 const db=d1Standin(file,onBatch?{onBatch}:{});
 const bucket=new MemoryBucket();
 const env={DB:db,BUCKET:bucket,PREDICTION_DB_REQUIRED:'on'};
 const put=async(key,value)=>{await bucket.put(key,JSON.stringify(value));};
 // Profile v2 body + fingerprint body + two prediction version bodies for tmdb_7.
 await put('enrichment/profile/versions/2.json',{version:2,profileHash:'ph2',updatedAt:'2026-12-01T00:00:00.000Z',profile:{ratingScale:'half'}});
 const fpBody={filmId:'tmdb_7',fingerprintHash:'h1',plotMechanics:['heist'],moodLabels:['tense'],execution:{pace:'fast'}};
 await put(PredictionD1.fingerprintKey('tmdb_7','h1'),fpBody);
 const predBody=(generatedAt,rating)=>({filmId:'tmdb_7',generatedAt,fingerprintHash:'h1',tasteProfileVersion:2,tasteProfileHash:'ph2',predictedRating:rating});
 const v1=predBody('2026-12-01T01:00:00.000Z',3),v2=predBody('2026-12-02T01:00:00.000Z',4);
 const k1='enrichment/films/tmdb_7/predictions/versions/v1.json',k2='enrichment/films/tmdb_7/predictions/versions/v2.json';
 await put(k1,v1);await put(k2,v2);
 const record=async(body,key)=>({...body,r2Key:key,contentSha256:await sha(body)});
 const fingerprint={...fpBody,generatedAt:'2026-12-01T00:30:00.000Z',invalidatedAt:null,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,produced:'generated',previous:null};
 const counts=()=>({
  main:Number(sql(file,'SELECT generation AS g FROM prediction_domain_authority WHERE id=1')[0].g),
  aux:Number(sql(file,'SELECT generation AS g FROM prediction_aux_authority WHERE id=1')[0].g),
  rec:Number(sql(file,'SELECT revision AS g FROM prediction_recovery_revision WHERE id=1')[0].g),
  commits:Number(sql(file,'SELECT count(*) AS n FROM prediction_change_commit')[0].n),
  journal:Number(sql(file,'SELECT count(*) AS n FROM prediction_change_journal')[0].n),
 });
 const activate=()=>{const c=counts();sql(file,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=${c.main},aux_gen0=${c.aux},recovery_rev0=${c.rec} WHERE id=1`);};
 const journal=async()=>{const page=await MC.readJournalPage(db,{afterSeq:0,limit:500});return page.rows;};
 const eventsOf=async family=>{const rows=await journal();return rows.filter(r=>r.family===family&&r.kind!=='commit').map(r=>({kind:r.kind,commitId:r.commitId,evidence:JSON.parse(r.evidenceJson),digest:r.evidenceDigest}));};
 return {file,db,bucket,env,put,counts,activate,journal,eventsOf,fingerprint,record,v1,v2,k1,k2,fpBody};
}
const GUARD={runId:'r1',epoch:1,token:null};
const auxAuth=async(w)=>PredictionAux.readAuxAuthority(w.db,w.env);

// ---- 1. Inactive: writers serve exactly as before and journal nothing; the aux generation does not move. ----
{
 const w=await world();
 await PredictionD1.saveMutable(w.env,'enrichment/profile/current.json',{version:2,profileHash:'ph2',updatedAt:'2026-12-01T00:00:00.000Z',lineage:null});
 await PredictionD1.saveMutable(w.env,'enrichment/films/tmdb_7/fingerprint.json',w.fingerprint);
 const head=await PredictionD1.openQueue(w.env);
 await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:{tmdb_7:{attempts:2,retryAt:5,kind:'parse_error'}}});
 const aux=await auxAuth(w);
 await PredictionAux.mergeStage(w.db,aux,cur=>({items:[{filmId:'tmdb_7',itemDigest:'digest-0',origin:{runId:'r0'},body:'x'}],updatedAt:cur.updatedAt}),{measure:item=>10,guard:GUARD});
 const c=w.counts();
 assert.equal(c.commits,0,'inactive: no commit head is written');assert.equal(c.journal,0,'inactive: no journal row is written');
 assert.equal(c.aux,2,'inactive: the aux generation is unchanged');assert.ok(c.main>=3,'inactive: main writes still bump the domain generation as before');
 assert.equal((await PredictionD1.routeRead(w.env,'enrichment/films/tmdb_7/fingerprint.json')).value.fingerprintHash,'h1','inactive: serving reads are unchanged');
}

// ---- 2. Active main stream: fingerprint (same-content new generation), pointer/lineage (+removals), queue diff,
// profile, run, lease head; replay classification; exact three-stream coverage after aux + recovery below. ----
const W=await world();
{
 // Pre-activation main writes move the counters; ENABLE baselines then pin them.
 await PredictionD1.saveMutable(W.env,'enrichment/films/tmdb_7/fingerprint.json',W.fingerprint);
 W.activate();
 const base=W.counts();
 // Same-content regeneration: same value, new generation, a second reconstructible fingerprint occurrence.
 await PredictionD1.saveMutable(W.env,'enrichment/films/tmdb_7/fingerprint.json',W.fingerprint);
 await PredictionD1.saveMutable(W.env,'enrichment/films/tmdb_7/fingerprint.json',W.fingerprint);
 let fps=await W.eventsOf('fingerprint');
 assert.equal(fps.length,2);assert.equal(fps[0].evidence.row.features_json,fps[1].evidence.row.features_json);
 assert.notEqual(fps[0].evidence.generatedAt,undefined);assert.equal(fps[0].digest,MC.digestOf(fps[0].evidence.row),'the fingerprint evidence digest is of the committed row');
 const firstGen=base.main+1;
 const asEvent=e=>({family:'fingerprint',kind:e.kind,evidence:e.evidence});
 assert.equal((await MC.classifyReplay(W.db,{commitId:'p18:main:'+firstGen,stream:'main',generation:firstGen,events:[asEvent(fps[0])]})).kind,'replay_equivalent');
 assert.equal((await MC.classifyReplay(W.db,{commitId:'p18:main:'+firstGen,stream:'main',generation:firstGen,events:[{family:'fingerprint',kind:'changed',evidence:{...fps[0].evidence,row:{...fps[0].evidence.row,features_json:'different'}}}]})).kind,'conflict','a changed payload under the same commit is a conflict');
 // Pointer + lineage, then a save that drops the lineage row and the pointer.
 const cur=await W.record(W.v2,W.k2),old=await W.record(W.v1,W.k1);
 await PredictionD1.saveMutable(W.env,'enrichment/films/tmdb_7/predictions.json',{current:cur,history:[{...old,replacedAt:'2026-12-02T02:00:00.000Z'}]});
 let pointers=await W.eventsOf('pointer'),lineages=await W.eventsOf('lineage');
 assert.equal(pointers.length,1);assert.equal(pointers[0].kind,'added');assert.equal(pointers[0].evidence.row.r2_key,W.k2);
 assert.equal(lineages.length,1);assert.equal(lineages[0].evidence.row.replaced_at,'2026-12-02T02:00:00.000Z');
 await PredictionD1.saveMutable(W.env,'enrichment/films/tmdb_7/predictions.json',{current:cur,history:[]});
 lineages=await W.eventsOf('lineage');
 assert.ok(lineages.some(e=>e.kind==='removed'&&e.evidence.replacedAt==='2026-12-02T02:00:00.000Z'),'a lineage row the bundle drops is journaled as removed');
 await PredictionD1.saveMutable(W.env,'enrichment/films/tmdb_7/predictions.json',{history:[]});
 pointers=await W.eventsOf('pointer');
 assert.ok(pointers.some(e=>e.kind==='removed'),'dropping the pointer is journaled as removed');
 // Restore a pointer for the recovery section (its token names this version).
 await PredictionD1.saveMutable(W.env,'enrichment/films/tmdb_7/predictions.json',{current:cur,history:[]});
 // Queue retry diff: add, change, remove.
 let head=await PredictionD1.openQueue(W.env);
 await PredictionD1.writeQueue(W.env,head,{schemaVersion:3,pending:[],retries:{tmdb_7:{attempts:2,retryAt:100,kind:'parse_error'},tmdb_8:{attempts:10,retryAt:200,kind:'validation_error'}}});
 head=await PredictionD1.openQueue(W.env);
 await PredictionD1.writeQueue(W.env,head,{schemaVersion:3,pending:[],retries:{tmdb_7:{attempts:3,retryAt:300,kind:'parse_error'}}});
 const retries=await W.eventsOf('retry_or_hold');
 assert.deepEqual(retries.map(e=>[e.evidence.filmId,e.kind,e.evidence.state,e.evidence.until]),[
  ['tmdb_7','added','retry',100],['tmdb_8','added','held',200],['tmdb_7','changed','retry',300],['tmdb_8','removed','removed',null],
 ],'every retry record change is journaled (add/change/remove, held at the budget)');
 // Profile, run, lease.
 await PredictionD1.saveMutable(W.env,'enrichment/profile/current.json',{version:2,profileHash:'ph2',updatedAt:'2026-12-01T00:00:00.000Z',lineage:null});
 const profiles=await W.eventsOf('profile');assert.equal(profiles.length,1);assert.equal(profiles[0].evidence.row.profile_hash,'ph2');
 await PredictionD1.saveMutable(W.env,'enrichment/runs/r1.json',{runId:'r1',status:'running',protocol:'batch_v2',createdAt:'2026-12-02T03:00:00.000Z'});
 const runs=await W.eventsOf('run_record');assert.equal(runs.length,1);assert.equal(runs[0].evidence.state,'running');assert.equal(JSON.parse(runs[0].evidence.row.document_json).runId,'r1');
 await PredictionD1.writeLease(W.env,await PredictionD1.openLease(W.env,'enrichment/runner-lease.json'),{runId:'r1',epoch:1,expiresAt:Date.now()+3600000});
 const leaseCommits=sql(W.file,"SELECT generation AS g,event_count AS n,writer AS w FROM prediction_change_commit WHERE writer LIKE 'prediction-d1:saveLease%'");
 assert.equal(leaseCommits.length,1);assert.equal(Number(leaseCommits[0].n),0,'the lease head carries zero events (no journal family names a lease)');
}

// ---- 3. Active aux stream: stage hold + composed settle in a main batch, source, manifest, outbox lifecycle. ----
{
 const aux=await auxAuth(W);
 const measure=item=>new TextEncoder().encode(JSON.stringify(item.body||'')).length;
 await PredictionAux.mergeStage(W.db,aux,cur=>({items:[{filmId:'tmdb_7',itemDigest:'digest-1',origin:{runId:'r1'},body:'held'}],updatedAt:null}),{measure,guard:GUARD});
 let stages=await W.eventsOf('stage');
 assert.ok(stages.some(e=>e.kind==='added'&&e.evidence.itemDigest==='digest-1'&&e.evidence.heldByRunId==='r1'));
 assert.equal(W.counts().aux,3,'the aux generation moved exactly once for the stage write');
 // The drain settle composes into the film's prediction batch (COMMIT_EXTRA): one main group, stage event inside it.
 const aux2=await auxAuth(W);
 const cur=await W.record(W.v2,W.k2);
 await PredictionD1.saveMutable({...W.env,...commitExtra({filmId:'tmdb_7',journalActive:true,statements:PredictionAux.stageSettleStatements(aux2,'tmdb_7','digest-1','r1',Date.now,{expectDelete:true}),journal:[{family:'stage',kind:'removed',evidence:{filmId:'tmdb_7',itemDigest:'digest-1',heldByRunId:'r1',drained:true}}]})},'enrichment/films/tmdb_7/predictions.json',{current:cur,history:[]});
 assert.equal((await PredictionAux.readStage(W.db)).items.length,0,'the composed settle deleted the held row in the prediction batch');
 stages=await W.eventsOf('stage');
 assert.ok(stages.some(e=>e.kind==='removed'&&e.evidence.drained===true&&e.evidence.itemDigest==='digest-1'),'the settle is journaled in the main group');
 // Source revision + manifest (standalone aux writes).
 const aux3=await auxAuth(W);
 const written=await PredictionAux.writeSource(W.db,aux3,'r1',{tmdb_7:{genres:['drama']}},{guard:GUARD});
 assert.equal(written.written,true);
 const sources=await W.eventsOf('source_revision');
 assert.equal(sources.length,1);assert.equal(sources[0].evidence.revision,1);assert.equal(sources[0].evidence.contentSha256,written.hash);
 const aux4=await auxAuth(W);
 await PredictionAux.writeManifest(W.db,aux4,'r1',{manifestHash:'manifest-hash-1',films:[{filmId:'tmdb_7'}],profile:{v:2},contract:{}},{guard:GUARD});
 const manifests=await W.eventsOf('manifest');
 assert.equal(manifests.length,1);assert.equal(manifests[0].evidence.runId,'r1');assert.match(manifests[0].evidence.contentSha256,/^[0-9a-f]{64}$/);
 // Outbox: admit, fail, settle, compact.
 const aux5=await auxAuth(W);
 const admitted=await PredictionAux.admitOutbox(W.db,aux5,{kind:'stop',identity:'run-x',event:{id:'ev-x',at:'2026-12-02T04:00:00.000Z',type:'enrichment'},journalKey:'jk-x',runId:'run-x',guard:GUARD});
 assert.equal(admitted.admitted,true);
 let outbox=await W.eventsOf('outbox_event');
 assert.ok(outbox.some(e=>e.kind==='added'&&e.evidence.eventKey==='stop:run-x'&&e.evidence.state==='pending'));
 const aux6=await auxAuth(W);
 const row=await PredictionAux.readOutboxRow(W.db,'stop:run-x');
 assert.equal(await PredictionAux.failOutbox(W.db,aux6,row,{guard:GUARD}),'pending');
 outbox=await W.eventsOf('outbox_event');
 assert.ok(outbox.some(e=>e.kind==='changed'&&e.evidence.row.attempts===1),'the failed delivery is journaled with its row');
 // A stale fail is the documented no-op and journals nothing.
 const before=W.counts().journal;
 await PredictionAux.failOutbox(W.db,await auxAuth(W),row,{guard:GUARD});
 assert.equal(W.counts().journal,before+1,'a stale failOutbox adds only its commit marker, no outbox event');
 const aux7=await auxAuth(W);
 await PredictionAux.settleOutbox(W.db,aux7,'stop:run-x','delivered',{guard:GUARD,now:()=>Date.parse('2020-01-01T00:00:00.000Z')});
 outbox=await W.eventsOf('outbox_event');
 assert.ok(outbox.some(e=>e.evidence.state==='delivered'&&e.evidence.row.state==='delivered'));
 const aux8=await auxAuth(W);
 await PredictionAux.compactSettled(W.db,aux8,{now:()=>Date.parse('2026-12-07T00:00:00.000Z')});
 outbox=await W.eventsOf('outbox_event');
 assert.ok(outbox.some(e=>e.evidence.row?.compacted===true&&e.evidence.row?.event===null),'compaction is journaled with the nulled payload row');
 assert.equal((await PredictionAux.readOutboxRow(W.db,'stop:run-x')).event,null);
}

// ---- 4. Active recovery stream: confirm (settle old + add) and cancel, then exact coverage over all three streams. ----
{
 const T='2026-11-17T10:00:00.000Z';
 sql(W.file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1");
 sql(W.file,"UPDATE film_person_baseline SET state='verified' WHERE id=1");
 sql(W.file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");
 sql(W.file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 sql(W.file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:7',1,'tmdb:7','Orig','${T}')`);
 sql(W.file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:7','tmdb','7',1,0,NULL)");
 const planToken=Intent.predictionToken({generatedAt:W.v2.generatedAt,fingerprintHash:'h1',tasteProfileHash:'ph2'});
 assert.ok(planToken);
 const cohortId='pr_'+'a'.repeat(24);
 const plan={cohortId,scopeHash:'b'.repeat(64),requestDigest:'c'.repeat(64),idempotencyKey:'k'.repeat(20),mode:'prediction_only',ttlHours:72,revision:W.counts().rec,filmPersonGeneration:2,films:[{filmId:'tmdb_7',canonicalFilmId:'film:tmdb:7',tmdb:'7',lid:null,predictionToken:planToken,fingerprintToken:null}]};
 const nowMs=Date.parse('2026-12-03T00:00:00.000Z');
 const confirmed=await Intent.confirmCohort(W.env,plan,nowMs);
 assert.equal(confirmed.revision,plan.revision+1);
 let intents=await W.eventsOf('recovery_intent');
 assert.ok(intents.some(e=>e.kind==='added'&&e.evidence.cohortId===cohortId&&e.evidence.state==='active'&&e.evidence.tokens.prediction===planToken),'the confirmed intent is journaled');
 const cancelled=await Intent.cancelCohort(W.env,cohortId,nowMs+1000);
 assert.equal(cancelled.status,'cancelled');
 intents=await W.eventsOf('recovery_intent');
 assert.ok(intents.some(e=>e.kind==='changed'&&e.evidence.state==='cancelled'&&e.evidence.cohortId===cohortId),'the cancel is journaled per intent');

 // AIR-925 producer repair: the events carry the EXACT committed rows, so recovery history is reconstructible without the mutable tables.
 // Every persisted digest is the digest of the persisted row (no fallback); the last journaled row per identity equals the authoritative row in EVERY column.
 const recoveryEvents=async()=>(await W.eventsOf('recovery_intent'));
 const cohortKey=e=>e.evidence.cohortId,intentKey=e=>e.evidence.cohortId+'|'+e.evidence.filmId;
 const reconstruct=async()=>{
  const cohorts=new Map(),intents=new Map();
  for(const e of await recoveryEvents()){
   assert.equal(e.digest,MC.digestOf(e.evidence.row),'the persisted evidence digest is the digest of the persisted row');
   if(e.evidence.state.startsWith('cohort:')){const {scope,...row}=e.evidence.row;assert.equal(scope,'cohort');cohorts.set(cohortKey(e),row);}
   else intents.set(intentKey(e),e.evidence.row);
  }
  return {cohorts,intents};
 };
 const authoritative=()=>({
  cohorts:new Map(sql(W.file,'SELECT * FROM prediction_recovery_cohort ORDER BY cohort_id').map(r=>[r.cohort_id,{...r}])),
  intents:new Map(sql(W.file,'SELECT * FROM prediction_recovery_intent ORDER BY cohort_id,film_id').map(r=>[r.cohort_id+'|'+r.film_id,{...r}])),
 });
 const assertReconstructible=async(label)=>{
  const j=await reconstruct(),t=authoritative();
  assert.deepEqual([...j.cohorts.keys()].sort(),[...t.cohorts.keys()].sort(),label+': every cohort is journaled');
  assert.deepEqual([...j.intents.keys()].sort(),[...t.intents.keys()].sort(),label+': every intent is journaled');
  for(const [k,row] of t.cohorts)assert.deepEqual(j.cohorts.get(k),row,label+': cohort '+k+' equals its last journaled row in every column');
  for(const [k,row] of t.intents)assert.deepEqual(j.intents.get(k),row,label+': intent '+k+' equals its last journaled row in every column');
 };
 await assertReconstructible('after confirm and cancel');
 {
  const ev=await recoveryEvents();
  assert.ok(ev.some(e=>e.kind==='added'&&e.evidence.state==='cohort:active'&&e.evidence.cohortId===cohortId));
  assert.ok(ev.some(e=>e.kind==='changed'&&e.evidence.state==='cohort:cancelled'&&e.evidence.cohortId===cohortId));
  // zero-active cancellation: cohort B's only intent expires and is settled by cohort C; cancelling B still names B and its revision step.
  const planB={...plan,cohortId:'pr_'+'b'.repeat(24),idempotencyKey:'m'.repeat(20),ttlHours:1,revision:W.counts().rec};
  await Intent.confirmCohort(W.env,planB,nowMs+10000);
  const planC={...plan,cohortId:'pr_'+'c'.repeat(24),idempotencyKey:'n'.repeat(20),ttlHours:1,revision:W.counts().rec};
  await Intent.confirmCohort(W.env,planC,nowMs+10000+2*3600000);
  assert.equal(sql(W.file,`SELECT state FROM prediction_recovery_intent WHERE cohort_id='${planB.cohortId}'`)[0].state,'settled','the intent of B was settled by C');
  await assertReconstructible('after settle');
  const before=W.counts();
  const zero=await Intent.cancelCohort(W.env,planB.cohortId,nowMs+10000+3*3600000);
  assert.equal(zero.status,'cancelled');
  assert.equal(zero.revision,before.rec+1);
  assert.equal(W.counts().rec,before.rec+1,'the zero-active cancellation moves the revision exactly once');
  assert.equal(sql(W.file,`SELECT count(*) AS n FROM prediction_recovery_intent WHERE cohort_id='${planB.cohortId}' AND state='active'`)[0].n,0,'no intent of B was active');
  const group=(await recoveryEvents()).filter(e=>e.commitId==='p18:recovery:'+zero.revision);
  assert.equal(group.length,1,'exactly one event in the group: the cohort');
  assert.equal(group[0].evidence.state,'cohort:cancelled');
  assert.equal(group[0].evidence.cohortId,planB.cohortId,'the group identifies the cohort it closed');
  assert.equal(group[0].digest,MC.digestOf(group[0].evidence.row));
  assert.equal(group[0].evidence.row.cancelled_at,zero.cancelledAt);
  await assertReconstructible('after zero-active cancel');
 }

 // Exact coverage: every counter step since activation has exactly its commit group, in all three streams.
 const control=await MC.readControl(W.db);
 const coverage=await MC.verifyCoverage(W.db,control);
 assert.ok(coverage.ok&&coverage.complete,'coverage complete over main/aux/recovery: '+JSON.stringify(coverage.problems)+' counters='+JSON.stringify(control.counters)+' baselines='+JSON.stringify(control.baselines));

 // Atomicity: a colliding recovery commit head aborts the whole confirmation (no cohort, no intent, no journal row, revision unchanged).
 {
  const c0=W.counts(),tables=()=>JSON.stringify([sql(W.file,'SELECT * FROM prediction_recovery_cohort ORDER BY cohort_id'),sql(W.file,'SELECT * FROM prediction_recovery_intent ORDER BY cohort_id,film_id')]);
  const frozen=tables();
  sql(W.file,`INSERT INTO prediction_change_commit VALUES ('p18:recovery:${c0.rec+1}','recovery',${c0.rec+1},'deadbeef',0,'conflicting-writer','2026-12-02T00:00:00.000Z')`);
  const planD={...plan,cohortId:'pr_'+'d'.repeat(24),idempotencyKey:'p'.repeat(20),ttlHours:1,revision:c0.rec};
  await assert.rejects(()=>Intent.confirmCohort(W.env,planD,nowMs+20*3600000),'the colliding confirmation is refused');
  assert.equal(W.counts().rec,c0.rec,'the revision did not move');
  assert.equal(W.counts().journal,c0.journal,'no journal row of the refused write');
  assert.equal(tables(),frozen,'no cohort or intent row of the refused write');
  // the commit table is append-only: the colliding row stays, so this is the LAST use of this world's recovery stream
 }
}

// ---- 5. Fence: every writer refuses in its own batch; nothing is journaled; reopen restores service. ----
{
 const w=await world();
 await PredictionD1.saveMutable(w.env,'enrichment/films/tmdb_7/fingerprint.json',w.fingerprint);
 w.activate();
 await PredictionD1.saveMutable(w.env,'enrichment/films/tmdb_7/fingerprint.json',w.fingerprint);
 const before=w.counts();
 const batch=statements=>w.db.batch(statements.map(([s,p])=>w.db.prepare(s).bind(...p)));
 await batch(MC.fenceStatements(0));
 await assert.rejects(()=>PredictionD1.saveMutable(w.env,'enrichment/films/tmdb_7/fingerprint.json',w.fingerprint));
 await assert.rejects(()=>batch([MC.writerGuardStatement()]),/prediction_domain_cas|CHECK/i);
 const aux=await PredictionAux.readAuxAuthority(w.db,w.env).catch(e=>e);
 assert.equal(aux.code,'prediction_aux_unavailable','the fenced aux marker refuses aux reads and writes closed');
 const after=w.counts();
 assert.deepEqual([after.main,after.journal,after.commits],[before.main,before.journal,before.commits],'under the fence a late writer changes nothing and journals nothing');
 await batch(MC.reopenStatements(1));
 await PredictionD1.saveMutable(w.env,'enrichment/films/tmdb_7/fingerprint.json',w.fingerprint);
 assert.ok(w.counts().journal>after.journal,'after reopen the journal continues');
}

// ---- 6. Atomic rollback: a colliding commit head aborts the batch BEFORE the source write. ----
{
 const w=await world();
 w.activate();
 const next=w.counts().main+1;
 sql(w.file,`INSERT INTO prediction_change_commit VALUES ('p18:main:${next}','main',${next},'deadbeef',0,'conflicting-writer','2026-12-02T00:00:00.000Z')`);
 const before=w.counts();
 await assert.rejects(()=>PredictionD1.saveMutable(w.env,'enrichment/films/tmdb_7/fingerprint.json',w.fingerprint),error=>error.code==='prediction_domain_cas');
 assert.equal(w.counts().main,before.main,'the source generation did not move');
 assert.equal(Number(sql(w.file,"SELECT count(*) AS n FROM prediction_fingerprint WHERE film_id='tmdb_7'")[0].n),0,'the source row was not written');
}

// ---- 7b. AIR-925 producer repair: a retry or hold change journals the EXACT committed ADR 0152 record, atomically, chunked source-legally, inert while the activation bit is off. ----
{
 const w=await world();
 w.activate();
 const exact={attempts:3,retryAt:300,failedAt:'2026-12-01T00:00:00.000Z',kind:'submit_failure',lastRunId:'run-9',validationSummary:{reason:'schema',fields:['a','b'],nested:{z:1,a:2}}};
 let head=await PredictionD1.openQueue(w.env);
 await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:{tmdb_7:exact}});
 let rows=await w.eventsOf('retry_or_hold');
 assert.equal(rows.length,1);
 assert.deepEqual([rows[0].kind,rows[0].evidence.filmId,rows[0].evidence.state,rows[0].evidence.until],['added','tmdb_7','retry',300],'the descriptor identity is unchanged');
 assert.equal(rows[0].evidence.row.film_id,'tmdb_7');
 assert.deepEqual(JSON.parse(rows[0].evidence.row.record_json),canonical(exact),'the committed record travels exactly: attempts, retryAt, failedAt, kind, lastRunId and the validation summary');
 assert.equal(rows[0].digest,MC.digestOf(rows[0].evidence.row),'the evidence digest is the digest of the committed content, not of a descriptor');
 // a changed record is journaled as changed with the new exact record; an unchanged record writes no event
 head=await PredictionD1.openQueue(w.env);
 await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:{tmdb_7:exact}});
 assert.equal((await w.eventsOf('retry_or_hold')).length,1,'an unchanged record journals nothing');
 const next={...exact,attempts:10,retryAt:400,lastRunId:'run-10'};
 head=await PredictionD1.openQueue(w.env);
 await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:{tmdb_7:next}});
 rows=await w.eventsOf('retry_or_hold');
 assert.deepEqual([rows[1].kind,rows[1].evidence.state,JSON.parse(rows[1].evidence.row.record_json).attempts],['changed','held',10]);
 // a removal carries the identity only (there is no committed content to preserve)
 head=await PredictionD1.openQueue(w.env);
 await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:{}});
 rows=await w.eventsOf('retry_or_hold');
 assert.deepEqual([rows[2].kind,rows[2].evidence.state,rows[2].evidence.row],['removed','removed',undefined]);
 assert.equal(rows[2].digest,MC.digestOf(null));
 // a record longer than the evidence chunk is split by the same source-legal chunking and reassembles exactly
 const big={...exact,validationSummary:{pad:'x'.repeat(70000)}};
 head=await PredictionD1.openQueue(w.env);
 await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:{tmdb_8:big}});
 const pieces=(await w.eventsOf('retry_or_hold')).filter(r=>r.evidence.filmId==='tmdb_8');
 assert.ok(pieces.length>=3,'a 70 KB record is split into pieces');
 assert.deepEqual(pieces.map(r=>r.evidence.row.record_json_piece),pieces.map((_,i)=>i));
 assert.ok(pieces.every(r=>r.evidence.row.record_json_pieces===pieces.length&&r.commitId===pieces[0].commitId),'every piece belongs to the same atomic commit');
 assert.deepEqual(JSON.parse(pieces.map(r=>r.evidence.row.record_json).join('')),canonical(big),'the pieces reassemble to the exact record');
 assert.ok(pieces.every(r=>new TextEncoder().encode(r.evidenceJson??JSON.stringify(r.evidence)).length<=60000),'each piece is within the source-legal evidence size');
}
{
 // atomicity: a colliding commit head aborts the queue write before it, with no journal row and the queue unchanged
 const w=await world();
 w.activate();
 const before=w.counts();
 sql(w.file,`INSERT INTO prediction_change_commit VALUES ('p18:main:${before.main+1}','main',${before.main+1},'deadbeef',0,'conflicting-writer','2026-12-02T00:00:00.000Z')`);
 const head=await PredictionD1.openQueue(w.env);
 const refused=await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:{tmdb_7:{attempts:1,retryAt:1,kind:'parse_error'}}}).then(r=>r,e=>({threw:e}));
 assert.ok(refused===null||refused?.threw,'the colliding write is refused (CAS null or typed throw), never committed');
 assert.equal(w.counts().journal,before.journal,'no journal row of the refused write');
 assert.equal((await PredictionD1.openQueue(w.env)).queue?.retries?.tmdb_7??null,null,'the queue document is unchanged');
 // inert while the activation bit is off: the same write constructs no retry event and the document is written as before
 const wi=await world();
 const h=await PredictionD1.openQueue(wi.env);
 await PredictionD1.writeQueue(wi.env,h,{schemaVersion:3,pending:[],retries:{tmdb_7:{attempts:1,retryAt:1,kind:'parse_error'}}});
 assert.equal(wi.counts().journal,0);
}

// ---- 8. Review P1.4: inactive writers construct no journal payloads — a near-budget run payload and a large
// queue retry diff that were legal before stay legal and write no journal rows. ----
{
 const w=await world();
 const bigRun={runId:'big-run',status:'running',createdAt:'2026-12-02T03:00:00.000Z',pad:'x'.repeat(92000)};
 await PredictionD1.saveMutable(w.env,'enrichment/runs/big-run.json',bigRun);
 assert.equal(w.counts().journal,0,'inactive near-budget run: no journal rows (and no budget refusal)');
 const retriesOf=n=>Object.fromEntries(Array.from({length:n},(_,i)=>['tmdb_'+(i+1),{attempts:1,retryAt:i,kind:'parse_error'}]));
 let head=await PredictionD1.openQueue(w.env);
 await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:retriesOf(600)});
 head=await PredictionD1.openQueue(w.env);
 const changed=retriesOf(600);for(const k of Object.keys(changed))changed[k]={...changed[k],attempts:2,retryAt:999};
 await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:changed});
 assert.equal(w.counts().commits,0,'inactive large queue diff: no commit heads constructed');
 assert.equal(w.counts().journal,0);
}

// ---- 9. Review P1.3: a legal >500-row commit group (600-record queue prune) is written atomically and can be
// fully consumed in bounded pages; acknowledgement stays boundary-only. ----
{
 const w=await world();
 w.activate();
 const cp=MC.startPass(await MC.readControl(w.db));
 const retriesOf=n=>Object.fromEntries(Array.from({length:n},(_,i)=>['tmdb_'+(i+1),{attempts:1,retryAt:1,kind:'parse_error'}]));
 let head=await PredictionD1.openQueue(w.env);
 await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:retriesOf(600)});
 head=await PredictionD1.openQueue(w.env);
 await PredictionD1.writeQueue(w.env,head,{schemaVersion:3,pending:[],retries:{}});
 const c=w.counts();assert.equal(c.journal,1202,'two 601-row groups journalled atomically');
 // Accumulate bounded pages to the first boundary; a mid-group ack is refused.
 const p1=await MC.readJournalPage(w.db,{afterSeq:cp.afterSeq,limit:500});
 assert.equal(p1.boundary,false);
 assert.throws(()=>MC.advance(cp,p1,{passId:cp.passId,appliedSeq:p1.nextSeq,lastCommitId:p1.rows.at(-1).commitId}),/ack_not_on_group_boundary/);
 const p2=await MC.readJournalPage(w.db,{afterSeq:p1.nextSeq,limit:500});
 assert.equal(p2.boundary,false,'the second page ends inside the second group (row 1000 of 1202)');
 const merged={afterSeq:cp.afterSeq,rows:[...p1.rows,...p2.rows],nextSeq:p2.nextSeq,boundary:false,full:false};
 assert.equal(merged.rows.at(-1).family,'retry_or_hold','sanity: rows are retry_or_hold events');
 const p3=await MC.readJournalPage(w.db,{afterSeq:p2.nextSeq,limit:500});
 assert.equal(p3.boundary,true);assert.equal([...merged.rows,...p3.rows].length,1202);
 const span={afterSeq:cp.afterSeq,rows:[...p1.rows,...p2.rows,...p3.rows],nextSeq:p3.nextSeq,boundary:true,full:false};
 const ack={passId:cp.passId,appliedSeq:span.nextSeq,lastCommitId:span.rows.at(-1).commitId};
 const advanced=MC.advance(cp,span,ack);
 assert.equal(advanced.appliedSeq,span.nextSeq,'the accumulated span acks at the group boundary');
 const control=await MC.readControl(w.db);
 const coverage=await MC.verifyCoverage(w.db,control);
 assert.ok(coverage.ok&&coverage.complete,'coverage exact over the oversized groups: '+JSON.stringify(coverage.problems));
}

// ---- 10. Review P1.1: only actual changes are journalled — replay admissions (different payload, after
// compaction), stale stage drops and a supersession flipped between read and batch. ----
{
 const w=await world({onBatch:async statements=>{
  if(w.armFlip&&statements.some(s=>/prediction_event_outbox SET state/.test(s.text))){w.armFlip=false;sql(w.file,"UPDATE prediction_run SET document_json='"+JSON.stringify({runId:'run-y',recoveredByRunId:'run-z'}).replace(/'/g,"''")+"' WHERE run_id='run-y'");}
 }});
 w.activate();
 const ev1={id:'ev-y',at:'2026-12-02T04:00:00.000Z',type:'enrichment',stage:'partial'};
 const ev2={id:'ev-y',at:'2026-12-02T04:00:00.000Z',type:'enrichment',stage:'DIFFERENT'};
 const a1=await PredictionAux.admitOutbox(w.db,await auxAuth(w),{kind:'stop',identity:'run-y',event:ev1,journalKey:'jk-y',runId:'run-y',guard:GUARD});
 assert.equal(a1.admitted,true);
 assert.equal(a1.row.event.stage,'partial');
 let added=(await w.eventsOf('outbox_event')).filter(e=>e.kind==='added');
 assert.equal(added.length,1);assert.equal(added[0].evidence.row.event.stage,'partial','the admission evidence is the full committed row, not a mutable reference');
 const a2=await PredictionAux.admitOutbox(w.db,await auxAuth(w),{kind:'stop',identity:'run-y',event:ev2,journalKey:'jk-y2',runId:'run-y',guard:GUARD});
 assert.equal(a2.admitted,false);assert.equal(a2.row.event.stage,'partial','the preserved first row still wins');
 added=(await w.eventsOf('outbox_event')).filter(e=>e.kind==='added');
 assert.equal(added.length,1,'a replay with a different payload journals no new admission');
 // Settle aged + compact, then replay again: still no event, payload stays destroyed in source but intact in journal.
 await PredictionAux.settleOutbox(w.db,await auxAuth(w),'stop:run-y','delivered',{guard:GUARD,now:()=>Date.parse('2020-01-01T00:00:00.000Z')});
 await PredictionAux.compactSettled(w.db,await auxAuth(w),{now:()=>Date.parse('2026-12-07T00:00:00.000Z')});
 assert.equal((await PredictionAux.readOutboxRow(w.db,'stop:run-y')).event,null,'source payload compacted away');
 const a3=await PredictionAux.admitOutbox(w.db,await auxAuth(w),{kind:'stop',identity:'run-y',event:ev2,journalKey:'jk-y3',runId:'run-y',guard:GUARD});
 assert.equal(a3.row.compacted,true);
 added=(await w.eventsOf('outbox_event')).filter(e=>e.kind==='added');
 assert.equal(added.length,1,'admission after compaction claims nothing new');
 assert.equal(added[0].evidence.row.event.stage,'partial','the journalled evidence is immutable across compaction');
 // Stale stage drop: wrong digest deletes nothing and journals nothing; the exact triple does.
 const measure=item=>new TextEncoder().encode(JSON.stringify(item.body||'')).length;
 await PredictionAux.mergeStage(w.db,await auxAuth(w),cur=>({items:[{filmId:'tmdb_7',itemDigest:'digest-9',origin:{runId:'r1'},body:'held'}],updatedAt:null}),{measure,guard:GUARD});
 const dropped=await PredictionAux.dropStageRows(w.db,await auxAuth(w),[{filmId:'tmdb_7',itemDigest:'digest-stale',heldByRunId:'r1'}],{guard:GUARD});
 assert.equal(dropped,1,'the caller-visible no-op semantics are preserved');
 let stages=await w.eventsOf('stage');
 assert.ok(!stages.some(e=>e.evidence.itemDigest==='digest-stale'),'a stale drop journals no drain');
 assert.equal((await PredictionAux.readStage(w.db)).items.length,1,'the held row survived the stale drop');
 await PredictionAux.dropStageRows(w.db,await auxAuth(w),[{filmId:'tmdb_7',itemDigest:'digest-9',heldByRunId:'r1'}],{guard:GUARD});
 stages=await w.eventsOf('stage');
 assert.ok(stages.some(e=>e.kind==='removed'&&e.evidence.itemDigest==='digest-9'),'the exact observed triple is journalled as drained');
 // Supersession flipped between the settle pre-read and its batch: the postcondition refuses, retry settles honestly.
 const w2=await world({onBatch:async statements=>{
  if(w2.armFlip&&statements.some(s=>/prediction_event_outbox SET state/.test(s.text))){w2.armFlip=false;sql(w2.file,"UPDATE prediction_run SET document_json='"+JSON.stringify({runId:'run-y',recoveredByRunId:'run-z'}).replace(/'/g,"''")+"' WHERE run_id='run-y'");}
 }});
 w2.activate();
 await PredictionAux.admitOutbox(w2.db,await auxAuth(w2),{kind:'stop',identity:'run-y',event:ev1,journalKey:'jk-y',runId:'run-y',guard:GUARD});
 sql(w2.file,"INSERT INTO prediction_run (run_id,latest,updated_at,document_json) VALUES ('run-y',0,'"+'2026-12-02T00:00:00.000Z'+"','"+JSON.stringify({runId:'run-y'})+"')");
 w2.armFlip=true;
 await assert.rejects(async()=>PredictionAux.settleOutbox(w2.db,await auxAuth(w2),'stop:run-y','superseded',{guard:GUARD,supersededRun:'run-y'}),error=>error.code==='prediction_aux_cas');
 assert.equal((await PredictionAux.readOutboxRow(w2.db,'stop:run-y')).state,'pending','the flipped settle wrote nothing');
 assert.ok(!(await w2.eventsOf('outbox_event')).some(e=>e.evidence.state==='superseded'),'and claimed no supersession');
 await PredictionAux.settleOutbox(w2.db,await auxAuth(w2),'stop:run-y','superseded',{guard:GUARD,supersededRun:'run-y'});
 assert.equal((await PredictionAux.readOutboxRow(w2.db,'stop:run-y')).state,'superseded','the retry settles honestly');
 assert.ok((await w2.eventsOf('outbox_event')).some(e=>e.evidence.state==='superseded'),'and journals it once');
}

// ---- 11. Review P1.2: run/profile evidence is the actual committed row, including demotions. ----
{
 const w=await world();
 w.activate();
 await PredictionD1.saveMutable(w.env,'enrichment/latest-run.json',{runId:'run-a',status:'running',createdAt:'2026-12-02T03:00:00.000Z'});
 await PredictionD1.saveMutable(w.env,'enrichment/runs/run-a.json',{runId:'run-a',status:'complete',createdAt:'2026-12-02T03:00:00.000Z'});
 await PredictionD1.saveMutable(w.env,'enrichment/latest-run.json',{runId:'run-b',status:'running',createdAt:'2026-12-02T04:00:00.000Z'});
 const runs=await w.eventsOf('run_record');
 const aEvents=runs.filter(e=>e.evidence.runId==='run-a'),bEvents=runs.filter(e=>e.evidence.runId==='run-b');
 assert.equal(aEvents[0].evidence.row.latest,1);
 assert.equal(aEvents[1].evidence.row.latest,1,'a non-elect update of the latest run keeps latest=1 in evidence (not a fabricated 0)');
 assert.equal(aEvents[1].evidence.state,'complete');
 assert.equal(bEvents.length,1);assert.equal(bEvents[0].evidence.row.latest,1);
 // The elect of B demoted A after A's second event: a third A event (latest=0) precedes B in commit order.
 const aAll=runs.filter(e=>e.evidence.runId==='run-a');
 assert.equal(aAll.length,3,'electing B journals A’s demotion as its own actual row change');
 assert.equal(aAll[2].evidence.row.latest,0);
 assert.equal(aAll[2].evidence.row.document_json,JSON.stringify({runId:'run-a',status:'complete',createdAt:'2026-12-02T03:00:00.000Z'}));
 assert.equal(Number(sql(w.file,"SELECT latest AS n FROM prediction_run WHERE run_id='run-a'")[0].n),0);
 assert.equal(Number(sql(w.file,"SELECT latest AS n FROM prediction_run WHERE run_id='run-b'")[0].n),1);
 // Profile demotion.
 await PredictionD1.saveMutable(w.env,'enrichment/profile/current.json',{version:2,profileHash:'ph2',updatedAt:'2026-12-01T00:00:00.000Z',lineage:null});
 await w.put('enrichment/profile/versions/3.json',{version:3,profileHash:'ph3',updatedAt:'2026-12-03T00:00:00.000Z',profile:{ratingScale:'half'}});
 await PredictionD1.saveMutable(w.env,'enrichment/profile/current.json',{version:3,profileHash:'ph3',updatedAt:'2026-12-03T00:00:00.000Z',lineage:null});
 const profiles=await w.eventsOf('profile');
 const v2=profiles.filter(e=>e.evidence.version===2),v3=profiles.filter(e=>e.evidence.version===3);
 assert.equal(v2.length,2,'v2 is journalled active then demoted');
 assert.equal(v2[0].evidence.row.active,1);assert.equal(v2[1].evidence.row.active,0);
 assert.equal(v2[1].evidence.row.profile_hash,'ph2');
 assert.equal(v3.length,1);assert.equal(v3[0].evidence.row.active,1);
 assert.equal(Number(sql(w.file,"SELECT active AS n FROM prediction_profile WHERE version=2")[0].n),0);
}

// ---- 12. Review residuals: activation-state CAS in the guard (main, aux, recovery), chunked active run
// evidence, and the composed stage settle's observed no-op. ----
{
 // Main: a batch prepared inactive that executes after ENABLE flips fails the guard CAS, then retries journalled.
 const flipOn=(w,needle)=>{w.armFlip=true;};
 const w=await world({onBatch:async statements=>{
  if(w.armFlip&&statements.some(s=>/INSERT INTO prediction_fingerprint/.test(s.text))){w.armFlip=false;sql(w.file,'UPDATE prediction_migration_control SET journal_active=1 WHERE id=1');}
 }});
 flipOn(w);
 await assert.rejects(()=>PredictionD1.saveMutable(w.env,'enrichment/films/tmdb_7/fingerprint.json',w.fingerprint),error=>error.code==='prediction_domain_cas');
 assert.equal(Number(sql(w.file,"SELECT count(*) AS n FROM prediction_fingerprint WHERE film_id='tmdb_7'")[0].n),0,'the stale inactive batch wrote nothing');
 await PredictionD1.saveMutable(w.env,'enrichment/films/tmdb_7/fingerprint.json',w.fingerprint);
 assert.equal(w.counts().commits,1,'the retry through the CAS path journals properly');
 // Aux: same flip against mergeStage.
 const wa=await world({onBatch:async statements=>{
  if(wa.armFlip&&statements.some(s=>/INSERT INTO prediction_batch_stage /.test(s.text))){wa.armFlip=false;sql(wa.file,'UPDATE prediction_migration_control SET journal_active=1 WHERE id=1');}
 }});
 wa.armFlip=true;
 const measure=item=>new TextEncoder().encode(JSON.stringify(item.body||'')).length;
 await assert.rejects(async()=>PredictionAux.mergeStage(wa.db,await auxAuth(wa),cur=>({items:[{filmId:'tmdb_7',itemDigest:'digest-f',origin:{runId:'r1'},body:'x'}],updatedAt:null}),{measure,guard:GUARD}),/Stored JSON changed during write/);
 assert.equal((await PredictionAux.readStage(wa.db)).items.length,0,'the flipped aux batch wrote nothing');
 await PredictionAux.mergeStage(wa.db,await auxAuth(wa),cur=>({items:[{filmId:'tmdb_7',itemDigest:'digest-f',origin:{runId:'r1'},body:'x'}],updatedAt:null}),{measure,guard:GUARD});
 assert.equal((await PredictionAux.readStage(wa.db)).items.length,1,'the retry journals and holds');
 // Recovery: same flip against confirmCohort (its own CAS failure class).
 {
  const wr=await world({onBatch:async statements=>{
   if(wr.armFlip&&statements.some(s=>/prediction_recovery_revision SET revision/.test(s.text))){wr.armFlip=false;sql(wr.file,'UPDATE prediction_migration_control SET journal_active=1 WHERE id=1');}
  }});
  await PredictionD1.saveMutable(wr.env,'enrichment/films/tmdb_7/predictions.json',{current:await wr.record(wr.v2,wr.k2),history:[]});
  const T='2026-11-17T10:00:00.000Z';
  sql(wr.file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1");
  sql(wr.file,"UPDATE film_person_baseline SET state='verified' WHERE id=1");
  sql(wr.file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");
  sql(wr.file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
  sql(wr.file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:7',1,'tmdb:7','Orig','${T}')`);
  sql(wr.file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:7','tmdb','7',1,0,NULL)");
  const plan={cohortId:'pr_'+'d'.repeat(24),scopeHash:'b'.repeat(64),requestDigest:'c'.repeat(64),idempotencyKey:'k'.repeat(20),mode:'prediction_only',ttlHours:72,revision:Number(sql(wr.file,'SELECT revision AS g FROM prediction_recovery_revision WHERE id=1')[0].g),filmPersonGeneration:2,films:[{filmId:'tmdb_7',canonicalFilmId:'film:tmdb:7',tmdb:'7',lid:null,predictionToken:Intent.predictionToken({generatedAt:wr.v2.generatedAt,fingerprintHash:'h1',tasteProfileHash:'ph2'}),fingerprintToken:null}]};
  const nowMs=Date.parse('2026-12-03T00:00:00.000Z');
  wr.armFlip=true;
  await assert.rejects(async()=>Intent.confirmCohort(wr.env,plan,nowMs),error=>error.code==='recovery_cas');
  assert.equal(Number(sql(wr.file,"SELECT count(*) AS n FROM prediction_recovery_cohort WHERE state='active'")[0].n),0,'the flipped recovery batch wrote nothing');
  const confirmed=await Intent.confirmCohort(wr.env,plan,nowMs);
  assert.equal(confirmed.revision,plan.revision+1,'the retry through the CAS path confirms and journals');
  assert.ok((await wr.eventsOf('recovery_intent')).some(e=>e.kind==='added'),'the recovery intent is journalled after the flip retry');
 }
 // AIR-925: while the activation bit is off the recovery writers write exactly as before and build no event: confirm, a settle by expiry and a zero-active cancel journal nothing.
 {
  const wn=await world();
  await PredictionD1.saveMutable(wn.env,'enrichment/films/tmdb_7/predictions.json',{current:await wn.record(wn.v2,wn.k2),history:[]});
  const T='2026-11-17T10:00:00.000Z';
  for(const text of ["UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1","UPDATE film_person_baseline SET state='verified' WHERE id=1","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:7',1,'tmdb:7','Orig','${T}')`,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:7','tmdb','7',1,0,NULL)"])sql(wn.file,text);
  const token=Intent.predictionToken({generatedAt:wn.v2.generatedAt,fingerprintHash:'h1',tasteProfileHash:'ph2'});
  const base={scopeHash:'b'.repeat(64),requestDigest:'c'.repeat(64),mode:'prediction_only',ttlHours:1,filmPersonGeneration:2,films:[{filmId:'tmdb_7',canonicalFilmId:'film:tmdb:7',tmdb:'7',lid:null,predictionToken:token,fingerprintToken:null}]};
  const t0=Date.parse('2026-12-03T00:00:00.000Z'),before=wn.counts();
  const a=await Intent.confirmCohort(wn.env,{...base,cohortId:'pr_'+'e'.repeat(24),idempotencyKey:'q'.repeat(20),revision:before.rec},t0);
  const b=await Intent.confirmCohort(wn.env,{...base,cohortId:'pr_'+'f'.repeat(24),idempotencyKey:'r'.repeat(20),revision:a.revision},t0+2*3600000);
  const z=await Intent.cancelCohort(wn.env,'pr_'+'e'.repeat(24),t0+3*3600000);
  assert.equal(z.status,'cancelled');
  assert.equal(wn.counts().rec,before.rec+3,'the three inactive recovery writes still move the revision');
  assert.equal(wn.counts().journal,0,'inactive: no journal row');assert.equal(wn.counts().commits,0,'inactive: no commit head');
  assert.deepEqual(sql(wn.file,"SELECT cohort_id,state FROM prediction_recovery_cohort ORDER BY cohort_id").map(r=>r.state),['cancelled','active'],'inactive writes keep their authoritative rows');
 }
 // Chunked active run evidence: a document whose nested evidence would double past the statement budget.
 const wc=await world();
 wc.activate();
 const bigRun={runId:'bigq',status:'running',createdAt:'2026-12-02T03:00:00.000Z',pad:'"'.repeat(30000)};
 await PredictionD1.saveMutable(wc.env,'enrichment/runs/bigq.json',bigRun);
 const stored=sql(wc.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='bigq'")[0].d;
 assert.ok(stored.length>30000,'the source document itself is the near-budget legal payload');
 const pieces=(await wc.eventsOf('run_record')).filter(e=>e.evidence.runId==='bigq');
 assert.equal(pieces.length,Math.ceil(stored.length/30000),'the long document field is chunked across sibling events');
 assert.equal(pieces[0].evidence.row.document_json_pieces,pieces.length);
 assert.equal(pieces.map(e=>e.evidence.row.document_json).join(''),stored,'pieces reassemble to the committed document');
 // Composed settle: observed-absent keeps the benign no-op with no event; observed-present-but-replaced aborts.
 const ws=await world();
 ws.activate();
 await PredictionAux.mergeStage(ws.db,await auxAuth(ws),cur=>({items:[{filmId:'tmdb_7',itemDigest:'digest-9',origin:{runId:'r1'},body:'held'}],updatedAt:null}),{measure,guard:GUARD});
 const cur2=await ws.record(ws.v2,ws.k2);
 const genBefore=ws.counts().main;
 await PredictionD1.saveMutable({...ws.env,...commitExtra({filmId:'tmdb_7',statements:PredictionAux.stageSettleStatements(await auxAuth(ws),'tmdb_7','digest-absent','r1',Date.now,{expectDelete:false}),journal:[]})},'enrichment/films/tmdb_7/predictions.json',{current:cur2,history:[]});
 assert.ok(!(await ws.eventsOf('stage')).some(e=>e.evidence.itemDigest==='digest-absent'),'an observed-absent composed settle journals no drain');
 assert.equal((await PredictionAux.readStage(ws.db)).items.length,1,'the held row is untouched by the no-op settle');
 await assert.rejects(async()=>PredictionD1.saveMutable({...ws.env,...commitExtra({filmId:'tmdb_7',statements:PredictionAux.stageSettleStatements(await auxAuth(ws),'tmdb_7','digest-absent','r1',Date.now,{expectDelete:true}),journal:[{family:'stage',kind:'removed',evidence:{filmId:'tmdb_7',itemDigest:'digest-absent',heldByRunId:'r1',drained:true}}]})},'enrichment/films/tmdb_7/predictions.json',{current:cur2,history:[]}),error=>error.code==='prediction_domain_cas');
 assert.equal(ws.counts().main,genBefore+1,'the expectDelete miss aborts (only the earlier no-op save moved the generation)');
 assert.ok(!(await ws.eventsOf('stage')).some(e=>e.evidence.itemDigest==='digest-absent'),'and claims no drain');
}

// ---- 13. Review residuals through the REAL composed writer (saveRun/savePredictions batches), not only the
// standalone aux functions: preserved-row admission replays stay successful no-ops with no event in both modes,
// a claimed insert against a preserved different row aborts, and an absence-to-match stage transition aborts
// under expectNoDelete while an observed-absent settle stays a benign no-op. ----
{
 const ev1={id:'ev-y',at:'2026-12-02T04:00:00.000Z',type:'enrichment',stage:'partial'};
 const ev2={id:'ev-y',at:'2026-12-02T04:00:00.000Z',type:'enrichment',stage:'DIFFERENT'};
 const runDoc={runId:'run-y',status:'complete',completedAt:'2026-12-02T05:00:00.000Z',createdAt:'2026-12-02T03:00:00.000Z',protocol:'batch_v2'};
 const compose=async(w,event,expectInsert)=>{
  const admission=await PredictionAux.outboxAdmission(await auxAuth(w),{kind:'stop',identity:'run-y',event,journalKey:'jk-y',runId:'run-y',writer:null},{expectInsert});
  return {...commitExtra({runId:'run-y',pre:[PredictionAux.runNotSupersededGuard('run-y')],statements:admission.statements,journal:expectInsert?[{family:'outbox_event',kind:'added',evidence:{eventKey:admission.eventKey,state:'pending',row:{eventKey:admission.eventKey,kind:'stop',eventId:String(event.id),at:admission.at,journalKey:'jk-y',runId:'run-y',state:'pending',attempts:0,since:admission.stamp,lastAttemptAt:null,settledAt:null,payloadDigest:admission.digest,compacted:false,event}}}]:[]}),admission};
 };
 // Active, preserved settled+compacted row: replay composition is a successful no-op with no event.
 const w=await world();w.activate();
 await PredictionAux.admitOutbox(w.db,await auxAuth(w),{kind:'stop',identity:'run-y',event:ev1,journalKey:'jk-y',runId:'run-y',guard:GUARD});
 await PredictionAux.settleOutbox(w.db,await auxAuth(w),'stop:run-y','delivered',{guard:GUARD,now:()=>Date.parse('2020-01-01T00:00:00.000Z')});
 await PredictionAux.compactSettled(w.db,await auxAuth(w),{now:()=>Date.parse('2026-12-07T00:00:00.000Z')});
 const beforeAdded=(await w.eventsOf('outbox_event')).filter(e=>e.kind==='added').length;
 const c1=await compose(w,ev2,false);
 await PredictionD1.saveMutable({...w.env,...c1},'enrichment/runs/run-y.json',runDoc);
 assert.equal((await w.eventsOf('outbox_event')).filter(e=>e.kind==='added').length,beforeAdded,'a preserved-row replay through the composed writer journals no new admission');
 assert.equal((await PredictionAux.readOutboxRow(w.db,'stop:run-y')).compacted,true,'and the preserved row is untouched');
 // Active, claimed insert against the preserved different-payload row: the composing batch aborts, run unwritten.
 const c2=await compose(w,ev2,true);
 await assert.rejects(async()=>PredictionD1.saveMutable({...w.env,...c2},'enrichment/runs/run-y.json',{...runDoc,status:'partial'}),error=>error.code==='prediction_domain_cas');
 assert.equal(JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_run WHERE run_id='run-y'")[0].d).status,'complete','the aborted composed batch did not transition the run');
 // Inactive: the same different-payload composition is the original no-op (legacy statements, no CAS).
 const wi=await world();
 await PredictionAux.admitOutbox(wi.db,await auxAuth(wi),{kind:'stop',identity:'run-y',event:ev1,journalKey:'jk-y',runId:'run-y',guard:GUARD});
 const c3=await compose(wi,ev2,false);
 await PredictionD1.saveMutable({...wi.env,...c3},'enrichment/runs/run-y.json',runDoc);
 assert.equal(wi.counts().journal,0,'inactive composition journals nothing and succeeds as the original no-op');
 assert.equal((await PredictionAux.readOutboxRow(wi.db,'stop:run-y')).event.stage,'partial','the preserved row still wins while inactive');
 // Composed settle absence-to-match: observed absent (expectNoDelete) but the row appears before the batch.
 const ws=await world();ws.activate();
 const measure=item=>new TextEncoder().encode(JSON.stringify(item.body||'')).length;
 await PredictionAux.mergeStage(ws.db,await auxAuth(ws),cur=>({items:[{filmId:'tmdb_7',itemDigest:'digest-late',origin:{runId:'r1'},body:'held'}],updatedAt:null}),{measure,guard:GUARD});
 const cur3=await ws.record(ws.v2,ws.k2);
 const genBefore=ws.counts().main;
 await assert.rejects(async()=>PredictionD1.saveMutable({...ws.env,...commitExtra({filmId:'tmdb_7',statements:PredictionAux.stageSettleStatements(await auxAuth(ws),'tmdb_7','digest-late','r1',Date.now,{expectNoDelete:true}),journal:[]})},'enrichment/films/tmdb_7/predictions.json',{current:cur3,history:[]}),error=>error.code==='prediction_domain_cas');
 assert.equal(ws.counts().main,genBefore,'the absence-to-match transition aborts instead of deleting unjournalled');
 assert.equal((await PredictionAux.readStage(ws.db)).items.length,1,'the late row survives the aborted batch');
 assert.ok(!(await ws.eventsOf('stage')).some(e=>e.kind==='removed'),'and no drain was claimed');
}

// ---- 14. Review residual (split observation): extras composed inactive, ENABLE flips before the composing
// writer reads authority — the carried bit mismatches and the writer refuses BEFORE any mutation; the retry
// recomposes from fresh reads and journals. Covers both composed paths through the real writers. ----
{
 const measure=item=>new TextEncoder().encode(JSON.stringify(item.body||'')).length;
 const w=await world();
 await PredictionAux.mergeStage(w.db,await auxAuth(w),cur=>({items:[{filmId:'tmdb_7',itemDigest:'digest-9',origin:{runId:'r1'},body:'held'}],updatedAt:null}),{measure,guard:GUARD});
 const cur=await w.record(w.v2,w.k2);
 const genBefore=w.counts().main;
 const staleSettle={filmId:'tmdb_7',journalActive:false,statements:PredictionAux.stageSettleStatements(await auxAuth(w),'tmdb_7','digest-9','r1',Date.now,{expectDelete:false,expectNoDelete:false}),journal:[]};
 sql(w.file,'UPDATE prediction_migration_control SET journal_active=1 WHERE id=1');
 await assert.rejects(async()=>PredictionD1.saveMutable({...w.env,...commitExtra(staleSettle)},'enrichment/films/tmdb_7/predictions.json',{current:cur,history:[]}),error=>error.code==='prediction_domain_cas');
 assert.equal(w.counts().main,genBefore,'the stale inactive settle wrote no pointer');
 assert.equal((await PredictionAux.readStage(w.db)).items.length,1,'and did not drain the stage row');
 assert.ok(!(await w.eventsOf('stage')).some(e=>e.kind==='removed'),'and claimed no drain');
 await PredictionD1.saveMutable({...w.env,...commitExtra({filmId:'tmdb_7',journalActive:true,statements:PredictionAux.stageSettleStatements(await auxAuth(w),'tmdb_7','digest-9','r1',Date.now,{expectDelete:true}),journal:[{family:'stage',kind:'removed',evidence:{filmId:'tmdb_7',itemDigest:'digest-9',heldByRunId:'r1',drained:true}}]})},'enrichment/films/tmdb_7/predictions.json',{current:cur,history:[]});
 assert.equal((await PredictionAux.readStage(w.db)).items.length,0,'the recomposed retry drains');
 assert.ok((await w.eventsOf('stage')).some(e=>e.kind==='removed'&&e.evidence.itemDigest==='digest-9'),'and journals the drain');
 // Admission: prepared inactive (no postcondition, no descriptor), flip, then the real saveRun writer.
 const wa=await world();
 const ev={id:'ev-y',at:'2026-12-02T04:00:00.000Z',type:'enrichment',stage:'partial'};
 const runDoc={runId:'run-y',status:'complete',completedAt:'2026-12-02T05:00:00.000Z',createdAt:'2026-12-02T03:00:00.000Z',protocol:'batch_v2'};
 const staleAdmission=await PredictionAux.outboxAdmission(await auxAuth(wa),{kind:'stop',identity:'run-y',event:ev,journalKey:'jk-y',runId:'run-y',writer:null},{expectInsert:false});
 const staleExtra={runId:'run-y',journalActive:false,pre:[PredictionAux.runNotSupersededGuard('run-y')],statements:staleAdmission.statements,journal:[]};
 sql(wa.file,'UPDATE prediction_migration_control SET journal_active=1 WHERE id=1');
 await assert.rejects(async()=>PredictionD1.saveMutable({...wa.env,...commitExtra(staleExtra)},'enrichment/runs/run-y.json',runDoc),error=>error.code==='prediction_domain_cas');
 assert.equal(Number(sql(wa.file,"SELECT count(*) AS n FROM prediction_run WHERE run_id='run-y'")[0].n),0,'the stale inactive admission wrote no run row');
 assert.equal(Number(sql(wa.file,"SELECT count(*) AS n FROM prediction_event_outbox WHERE event_key='stop:run-y'")[0].n),0,'and inserted no outbox row');
 const freshAdmission=await PredictionAux.outboxAdmission(await auxAuth(wa),{kind:'stop',identity:'run-y',event:ev,journalKey:'jk-y',runId:'run-y',writer:null},{expectInsert:true});
 await PredictionD1.saveMutable({...wa.env,...commitExtra({runId:'run-y',journalActive:true,pre:[PredictionAux.runNotSupersededGuard('run-y')],statements:freshAdmission.statements,journal:[{family:'outbox_event',kind:'added',evidence:{eventKey:freshAdmission.eventKey,state:'pending',row:{eventKey:freshAdmission.eventKey,kind:'stop',eventId:String(ev.id),at:freshAdmission.at,journalKey:'jk-y',runId:'run-y',state:'pending',attempts:0,since:freshAdmission.stamp,lastAttemptAt:null,settledAt:null,payloadDigest:freshAdmission.digest,compacted:false,event:ev}}}]})},'enrichment/runs/run-y.json',runDoc);
 assert.ok((await wa.eventsOf('outbox_event')).some(e=>e.kind==='added'),'the recomposed retry inserts and journals the admission');
}

// ---- 7. Source audit: every batch-writing function in the three writer modules carries the journal producer. ----
{
 const audit=(file,marker)=>{
  const source=fs.readFileSync(file,'utf8');
  const starts=[...source.matchAll(/(?:^|\n)(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(/g)].map(m=>({name:m[1],at:m.index}));
  const hits=[];
  starts.forEach((fn,i)=>{
   if(fn.name==='runBatch'||fn.name==='fenced')return;
   const slice=source.slice(fn.at,starts[i+1]?.at??source.length);
   if(/runBatch\(db|fenced\(env\.DB/.test(slice))hits.push({name:fn.name,journaled:marker.test(slice)});
  });
  return hits;
 };
 const main=audit('src/prediction-d1.js',/journalHead\(|journalTail\(/);
 assert.deepEqual(main.map(h=>h.name).sort(),['saveFingerprint','saveLease','savePredictions','saveProfile','saveQueueDocument','saveRun']);
 assert.ok(main.every(h=>h.journaled),'every main fenced writer carries guard+head+events: '+JSON.stringify(main));
 // AIR-786: `settleOutbox` composes the journal producer through the ONE settle plan (`planSettleOutbox` builds the group and its tail), so the plan call counts as the producer.
 const aux=audit('src/prediction-aux-d1.js',/journalGroup\(|journalTail\(|planSettleOutbox\(/);
 assert.deepEqual(aux.map(h=>h.name).sort(),['admitOutbox','compactSettled','dropStageRows','failOutbox','mergeStage','noteCapRefusal','settleOutbox','writeManifest','writeSourceAt']);
 assert.ok(aux.every(h=>h.journaled),'every aux runBatch writer carries guard+head+events: '+JSON.stringify(aux));
 const recovery=audit('src/prediction-recovery-intent.js',/journalHead\(|eventStatements\(/);
 assert.deepEqual(recovery.map(h=>h.name).sort(),['cancelCohort','confirmCohort']);
 assert.ok(recovery.every(h=>h.journaled),'every recovery writer carries guard+head+events: '+JSON.stringify(recovery));
 // The composed-statement builders journal through their main-batch compositions in enrichment (COMMIT_EXTRA.journal).
 const enrichment=fs.readFileSync('src/enrichment.js','utf8');
 assert.ok((enrichment.match(/journal:/g)||[]).length>=5,'every COMMIT_EXTRA composition site (source x2, stage settle, outbox x2) names its journal events');
 for(const token of ["family:'source_revision'","family:'stage'",'family:\'outbox_event\''])assert.ok(enrichment.includes(token),'enrichment names '+token);
 // No other module writes the prediction stream counters or the aux/recovery tables at runtime.
 const offenders=[];
 const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const full=path.join(dir,entry.name);if(entry.isDirectory())walk(full);else if(entry.name.endsWith('.js')&&/prediction_(domain|aux)_authority SET generation|prediction_recovery_revision SET revision/.test(fs.readFileSync(full,'utf8')))offenders.push(full);}};
 walk('src');
 assert.deepEqual(offenders.sort(),['src/prediction-aux-d1.js','src/prediction-d1.js','src/prediction-recovery-intent.js'],'the counter writers are exactly the audited modules (the migration-control module only fences)');
}

console.log('prediction P18 S2 journal writers: inactive inert, active main/aux/recovery journaled atomically with reconstructible evidence, replay classified, rollback and fence refuse, coverage exact, source audit complete');
