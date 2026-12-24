// AIR-840 (ADR 0246 node I5a): the shared cross-stage guards and slice fences. Every guard is exercised as an ACTUAL
// statement in an ACTUAL batch against the real active migration chain plus the staged Personal schema
// (tests/personal-facts-support.mjs): the reservation effectGuard over the Stage C Diary-identity row, the admission operation-history and owned-attempt assertions, the Sync mode epoch, the executor etag/revision
// fence and the letterboxd producer fence ride in the NEW fact writer's batch in their exact legacy shapes; the slice fence
// rides in the REAL legacy writer (`putOwned`/`projectView` of ratings-d1) and refuses a slice's keys only after that slice
// flips. Synthetic data only; nothing here reads or writes production, applies a schema or activates a writer.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {STAMP,after,before,clock,factRow,generation,history,markerSql,obs,one,root,rows,sql,world as baseWorld} from './personal-facts-support.mjs';
import {CONTROL_SQL} from './personal-g1-numbered.mjs';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {importRatingHistory,writeObservation} from '../src/personal-facts.js';
import * as Guards from '../src/personal-guards.js';
import {putOwned,projectView,readOwned,sliceFenceStatement,sliceStageOfKey} from '../src/ratings-d1.js';
import {guardOf,releaseSql,reserveSql} from './reservation-guard-fixture.mjs';
import {operationHistoryCondition} from '../src/canonical-receipts.js';
import {historyGuard,ownedAttemptCondition} from '../src/receipt-operation-key.js';
import {fenced} from '../src/canonical-mutations.js';
import {lidOnlyRowFence,lidOnlySettlementGuard} from '../src/letterboxd-admission-d1.js';
import {FENCE_GUARD_SQL,SCAN_GUARD_SQL} from '../src/letterboxd-sync.js';
import {fenceStatements} from '../src/canonical-producer-fence.js';

const {
 admissionGuardStatement,admissionGuardStatements,effectGuardStatement,executorFenceStatements,guardsFromEnv,
 producerFenceStatements,ratingsFenceStatements,reservationGuard,scanEpochStatement,sliceFenceStatement:pSlice,
 syncEpochStatement,validateGuardStatements,
}=Guards;
const sha=text=>createHash('sha256').update(text).digest('hex');
const ORIGIN='rated_admission',OKEY='admission:lid:AbC123';
const rejects=async(promise,code)=>{let error;try{await promise;}catch(e){error=e;}assert.ok(error,'expected rejection '+code);assert.equal(error.code,code,'expected '+code+' got '+error.code+' ('+error.message+')');};
const throwsCode=(fn,code)=>{let error;try{fn();}catch(e){error=e;}assert.ok(error,'expected throw '+code);assert.equal(error.code,code);};

// The facts schema plus the I5b Stage C objects (the reservation row lives there).
const control=path.join(root,'after-control.sqlite');fs.copyFileSync(after,control);sql(control,CONTROL_SQL);
const world=(options={})=>baseWorld({...options,template:options.template===undefined||options.template===after?control:options.template});

// ---- seeding helpers (real tables of the active chain) ----
const esc=text=>String(text).replace(/'/g,"''");
// The reservation is the fixture's one Stage C check row (opening Stage C when it is not recorded), replacing whatever held it.
function seedReservation(file,checkId){sql(file,reserveSql(checkId,STAMP));}
function releaseReservation(file){sql(file,releaseSql);}
const EXECUTOR_KEY='letterboxd/ratings/executor.json';
function seedExecutor(file,body=JSON.stringify({mode:'cloudflare',epoch:3})){
 const etag=sha(body);
 sql(file,`DELETE FROM ratings_document WHERE key='${EXECUTOR_KEY}';INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('${EXECUTOR_KEY}',0,'${esc(body)}','${etag}','${STAMP}');`);
 return etag;
}
function seedSyncMode(file,{mode='cloudflare',epoch=3,revision=7,drain=null}={}){
 sql(file,`DELETE FROM letterboxd_sync_mode WHERE id=1;INSERT INTO letterboxd_sync_mode (id,mode,target,from_mode,epoch,drain,quarantine_reason,quarantined_at,changed_at,revision,write_id) VALUES (1,'${mode}',${mode==='switching'?"'cloudflare'":'NULL'},NULL,${epoch},${drain?`'${drain}'`:'NULL'},NULL,NULL,'${STAMP}',${revision},'seed-${epoch}-${revision}');`);
}
const fpGeneration=file=>Number(one(file,'SELECT generation FROM film_person_authority WHERE id=1').generation);
const baselineSeeded=new Set();
function seedBaseline(file){
 if(baselineSeeded.has(file))return;
 baselineSeeded.add(file);
 const empty='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
 sql(file,`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'${STAMP}');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'${empty}','${empty}','${STAMP}');`);
}
function seedReceipt(file,{id,key=OKEY,origin=ORIGIN,state='pending',next='2999-01-01T00:00:00.000Z'}={}){
 seedBaseline(file);
 sql(file,`INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,settled_at,operation_key) VALUES ('${id}','film_admission','${origin}','film','film:tmdb:1','${'a'.repeat(64)}',0,${fpGeneration(file)},'pending',1,'${next}','${STAMP}','${STAMP}',NULL,'${key}');`);
 if(state==='applied')sql(file,`UPDATE canonical_write_receipt SET state='applied',applied_revision=0,next_attempt_at=NULL,settled_at='${STAMP}',error_class=NULL WHERE request_id='${id}';`);
 if(state==='abandoned')sql(file,`UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,settled_at='${STAMP}' WHERE request_id='${id}';`);
}
const historyStatement=(fingerprint)=>admissionGuardStatement(operationHistoryCondition({origin:ORIGIN,operationKey:OKEY,fingerprint}));

// ---- A  exact-shape pins against the legacy builders ----
{
 assert.deepEqual(reservationGuard('c-live-0001'),guardOf('c-live-0001'));
 assert.equal(reservationGuard('bad id'),null);
 assert.equal(reservationGuard('short'),null);
 assert.deepEqual(syncEpochStatement(3),[FENCE_GUARD_SQL,[3]]);
 assert.deepEqual(scanEpochStatement(3),[SCAN_GUARD_SQL,[3]]);
 assert.deepEqual(producerFenceStatements({kind:'letterboxd',epoch:3}),fenceStatements({kind:'letterboxd',epoch:3}));
 assert.equal(Guards.assertSql('x=?'),fenced.assertSql('x=?'));
 assert.deepEqual(effectGuardStatement(guardOf('c-live-0001'))[1],guardOf('c-live-0001').params);
 assert.deepEqual(validateGuardStatements([effectGuardStatement(guardOf('c-live-0001')),syncEpochStatement(1),scanEpochStatement(1),...producerFenceStatements({kind:'letterboxd',epoch:1}),...executorFenceStatements({key:'k',etag:'e'})]).length,5);
 // the admission shapes ride accepted; the bound-now test variant does not (exactly as the legacy carrier refuses it)
 const cond=operationHistoryCondition({origin:ORIGIN,operationKey:OKEY,fingerprint:{count:0,applied:0}});
 assert.equal(validateGuardStatements([admissionGuardStatement(cond)]).length,1);
 assert.equal(validateGuardStatements(admissionGuardStatements([historyGuard({origin:ORIGIN,operationKey:OKEY,fingerprint:{count:0,applied:0}})])).length,1);
 throwsCode(()=>admissionGuardStatement(ownedAttemptCondition({origin:ORIGIN,operationKey:OKEY,requestId:'r1',attempt:1,now:'2999-01-01T00:00:00.000Z'})),'invalid_guard');
 throwsCode(()=>producerFenceStatements({kind:'chain',programmeRunId:'r',inputGeneration:1,epoch:1,nonce:'n'}),'invalid_guard');
 const rowsForm=reservationGuard('c-live-0001');
 assert.equal(rowsForm.sql,Guards.RESERVATION_ROWS_SQL);
 assert.deepEqual(rowsForm.params,['c-live-0001']);
 assert.equal(effectGuardStatement(rowsForm)[0],Guards.RESERVATION_ROWS_WRAPPER);
 assert.deepEqual(Guards.documentGuardsCondition([effectGuardStatement(rowsForm)]),[]);
 // the retired document form of the reservation is refused whole (AIR-1039)
 const retired={sql:'(EXISTS (SELECT 1 FROM ratings_document WHERE key=? AND instr(body,?)>0))',params:['letterboxd/facts/scans/diary-identity.json','needle']};
 throwsCode(()=>effectGuardStatement(retired),'invalid_guard');
 throwsCode(()=>validateGuardStatements([['DELETE FROM personal_fact',[]]]),'invalid_guard');
 throwsCode(()=>validateGuardStatements([['UPDATE ratings_domain_cas SET ok=CASE WHEN 1=1 THEN 1 ELSE 0 END WHERE id=1',[]]]),'invalid_guard');
 // the three `personal_guard` assertions callers pass as extra guards: exact texts and parameter counts, nothing else (ADR 0246 decision 6.2)
 const pinned=[
  ["UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM personal_stage WHERE stage=? AND state='open' AND generation=flip_generation AND generation=?) THEN 1 ELSE 0 END WHERE id=1",['A',1]],
  ["UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM film_external_id WHERE scheme='letterboxd' AND value=? AND film_id=? AND trusted=1 AND conflicting=0) THEN 1 ELSE 0 END WHERE id=1",['x','film:a']],
  ["UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND trusted=1 AND conflicting=0) THEN 1 ELSE 0 END WHERE id=1",['film:a','tmdb','1']],
 ];
 assert.deepEqual(validateGuardStatements(pinned),pinned);
 for(const [sql,params] of pinned){
  for(const variant of [[sql,params.slice(1)],[sql,[...params,1]],[sql.replace(' THEN 1',' OR 1=1 THEN 1'),params],[sql+' ',params]])throwsCode(()=>validateGuardStatements([variant]),'invalid_guard');
 }
 throwsCode(()=>validateGuardStatements([['UPDATE personal_guard SET ok=CASE WHEN 1=1 THEN 1 ELSE 0 END WHERE id=1',[]]]),'invalid_guard');
 throwsCode(()=>validateGuardStatements(Array(65).fill(syncEpochStatement(1))),'invalid_guard');
 throwsCode(()=>validateGuardStatements([[effectGuardStatement(guardOf('c-live-0001'))[0],guardOf('c-live-0001').params.slice(0,0)]]),'invalid_guard');
 throwsCode(()=>syncEpochStatement(1.5),'invalid_guard');
 throwsCode(()=>executorFenceStatements({key:'k',etag:5}),'invalid_guard');
 throwsCode(()=>ratingsFenceStatements({guard:['UPDATE ratings_domain_cas SET ok=1 WHERE id=1',[]]}),'invalid_guard');
 assert.deepEqual(guardsFromEnv({}),[]);
 assert.deepEqual(guardsFromEnv({ratingsFence:{guard:[FENCE_GUARD_SQL,[2]]}}),[[FENCE_GUARD_SQL,[2]]]);
 // the lid-only settlement (AIR-1004): the ownership texts and the row revision of one archive's candidate, exactly as src/letterboxd-admission-d1.js builds them
 const own={lid:'AbC1',filmId:'film:lb:AbC1'},proof={...own,proofDigest:'a'.repeat(64),replay:true},candidates='letterboxd/imports/'+'b'.repeat(64)+'/rated-candidates.json';
 const owned=[await lidOnlySettlementGuard(own),await lidOnlySettlementGuard(proof),await lidOnlySettlementGuard({...proof,requestId:'r1'})];
 assert.deepEqual(validateGuardStatements(owned),owned);
 assert.deepEqual(Guards.documentGuardsCondition(owned),[],'claims and receipts do not depend on Stage C');
 // the retired document version of the candidate document is refused, whatever it claims
 for(const fence of [{key:candidates,parts:0,etag:null},{key:candidates,parts:2,etag:'e'},{revs:{},key:'letterboxd/facts/links.json',code:'wr1'}]){
  throwsCode(()=>lidOnlyRowFence(fence),'film_person_invalid');
 }
 for(const [sql,params] of owned){
  throwsCode(()=>validateGuardStatements([[sql,params.slice(1)]]),'invalid_guard');
  throwsCode(()=>validateGuardStatements([[sql.replace('trusted=1','trusted=0'),params]]),'invalid_guard');
 }
 for(const stage of ['A','B','C'])assert.deepEqual(pSlice(stage),sliceFenceStatement(stage));
 throwsCode(()=>pSlice('D'),'invalid_guard');
 throwsCode(()=>pSlice('A','film_person_cas'),'invalid_guard');
}

// ---- B  reservation effectGuard in the new fact batch (the Stage C check row) ----
{
 const w=world({films:['film:a','film:b']});
 const now=clock();
 seedReservation(w.file,'check-live-01');
 const guard=[effectGuardStatement(reservationGuard('check-live-01'))];
 const first=await writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-x','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-x',guards:guard,now});
 assert.equal(first.outcome,'new');
 assert.equal(factRow(w.file,'film:a','rating').value,4);
 assert.equal(history(w.file,'film:a').length,1);
 // the reservation is released to another holder: the same guard now refuses the whole batch, nothing partial
 seedReservation(w.file,'check-other-02');
 const g0=generation(w.file);
 await rejects(writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-x','rating',5,'2026-12-06T11:00:00.000Z','letterboxd_export'),sourceKey:'lb-x',guards:guard,now,attempts:2}),'write_contention');
 assert.equal(factRow(w.file,'film:a','rating').value,4);
 assert.equal(history(w.file,'film:a').length,1);
 assert.equal(generation(w.file),g0);
 // released: refused; taken back by the same holder: committed
 releaseReservation(w.file);
 await rejects(writeObservation(w.env,{filmId:'film:b',kind:'rating',observation:await obs('lb-y','rating',3,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-y',guards:guard,now}),'write_contention');
 seedReservation(w.file,'check-live-01');
 const second=await writeObservation(w.env,{filmId:'film:b',kind:'rating',observation:await obs('lb-y','rating',3,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-y',guards:guard,now,attempts:2});
 assert.equal(second.outcome,'new');
}

// ---- C  admission operation-history guard in the new fact batch ----
{
 const w=world({films:['film:a']});
 const now=clock();
 seedReceipt(w.file,{id:'hist-pending-1'}); // unresolved: the condition's third clause refuses
 await rejects(writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-h','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-h',guards:[historyStatement({count:1,applied:0})],now,attempts:2}),'write_contention');
 assert.equal(factRow(w.file,'film:a','rating'),undefined);
 sql(w.file,`UPDATE canonical_write_receipt SET state='applied',applied_revision=0,next_attempt_at=NULL,settled_at='${STAMP}',error_class=NULL WHERE request_id='hist-pending-1';`);
 const ok=await writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-h','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-h',guards:guardsFromEnv({admissionGuards:[historyGuard({origin:ORIGIN,operationKey:OKEY,fingerprint:{count:1,applied:1}})]}),now});
 assert.equal(ok.outcome,'new');
 // the history moves (a second applied receipt): the observed fingerprint is stale and refuses whole
 seedReceipt(w.file,{id:'hist-applied-2',state:'applied'});
 const g0=generation(w.file);
 await rejects(writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-h','rating',5,'2026-12-06T11:00:00.000Z','letterboxd_export'),sourceKey:'lb-h',guards:[historyStatement({count:1,applied:1})],now,attempts:2}),'write_contention');
 assert.equal(factRow(w.file,'film:a','rating').value,4);
 assert.equal(history(w.file,'film:a').length,1);
 assert.equal(generation(w.file),g0);
}

// ---- D  owned-attempt guard in the new fact batch ----
{
 const w=world({films:['film:a']});
 const now=clock();
 seedReceipt(w.file,{id:'owned-req-1'});
 const owned=attempt=>admissionGuardStatement(ownedAttemptCondition({origin:ORIGIN,operationKey:OKEY,requestId:'owned-req-1',attempt}));
 const ok=await writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-o','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-o',guards:[owned(1)],now});
 assert.equal(ok.outcome,'new');
 // a different attempt number than the pending receipt holds refuses
 await rejects(writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-o','rating',5,'2026-12-06T11:00:00.000Z','letterboxd_export'),sourceKey:'lb-o',guards:[owned(2)],now,attempts:2}),'write_contention');
 // the window has passed (database time): the expired attempt can never land its late effect
 seedReceipt(w.file,{id:'owned-req-2',key:'admission:lid:Exp999',next:'2000-01-01T00:00:00.000Z'});
 const expired=[admissionGuardStatement(ownedAttemptCondition({origin:ORIGIN,operationKey:'admission:lid:Exp999',requestId:'owned-req-2',attempt:1}))];
 const g0=generation(w.file);
 await rejects(writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-o','rating',5,'2026-12-06T11:00:00.000Z','letterboxd_export'),sourceKey:'lb-o',guards:expired,now,attempts:2}),'write_contention');
 assert.equal(factRow(w.file,'film:a','rating').value,4);
 assert.equal(generation(w.file),g0);
 // abandoned is terminal: still refused
 sql(w.file,`UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,settled_at='${STAMP}' WHERE request_id='owned-req-1';`);
 await rejects(writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-o','rating',5,'2026-12-06T11:00:00.000Z','letterboxd_export'),sourceKey:'lb-o',guards:[owned(1)],now,attempts:2}),'write_contention');
}

// ---- E  sync epoch, producer fence and executor fence ----
{
 const w=world({films:['film:a','film:b','film:c']});
 const now=clock();
 seedSyncMode(w.file,{epoch:3,revision:7});
 const write=async(film,value,at,guards)=>writeObservation(w.env,{filmId:film,kind:'rating',observation:await obs('lb-'+film,'rating',value,at,'letterboxd_export'),sourceKey:'lb-'+film,guards,now,attempts:2});
 assert.equal((await write('film:a',4,'2026-12-06T10:00:00.000Z',[syncEpochStatement(3)])).outcome,'new');
 await rejects(write('film:a',5,'2026-12-06T11:00:00.000Z',[syncEpochStatement(2)]),'write_contention');
 await rejects(write('film:a',5,'2026-12-06T11:00:00.000Z',[scanEpochStatement(4)]),'write_contention');
 assert.equal((await write('film:b',3,'2026-12-06T10:00:00.000Z',producerFenceStatements({kind:'letterboxd',epoch:3}))).outcome,'new');
 await rejects(write('film:b',4,'2026-12-06T11:00:00.000Z',producerFenceStatements({kind:'letterboxd',epoch:9})),'write_contention');
 // the mode leaves cloudflare: both epoch forms refuse
 seedSyncMode(w.file,{mode:'external',epoch:3,revision:8});
 await rejects(write('film:c',3,'2026-12-06T10:00:00.000Z',[syncEpochStatement(3)]),'write_contention');
 assert.equal(factRow(w.file,'film:c','rating'),undefined);
}
{
 const w=world({films:['film:a','film:b']});
 const now=clock();
 const etag1=seedExecutor(w.file);
 const write=async(film,value,at,guards)=>writeObservation(w.env,{filmId:film,kind:'rating',observation:await obs('lb-'+film,'rating',value,at,'letterboxd_export'),sourceKey:'lb-'+film,guards,now,attempts:2});
 assert.equal((await write('film:a',4,'2026-12-06T10:00:00.000Z',executorFenceStatements({key:EXECUTOR_KEY,etag:etag1}))).outcome,'new');
 // the executor document moves (an owner mode switch): the admitted etag refuses, in the legacy writer and the new one alike
 const legacyEnv={...w.env,ratingsFence:{key:EXECUTOR_KEY,etag:etag1}};
 seedExecutor(w.file,JSON.stringify({mode:'external',epoch:4}));
 assert.equal((await putOwned(legacyEnv,'letterboxd/facts/films/tmdb-9.json',null,{x:1})).refused,true);
 await rejects(write('film:b',3,'2026-12-06T10:00:00.000Z',executorFenceStatements({key:EXECUTOR_KEY,etag:etag1})),'write_contention');
 assert.equal(factRow(w.file,'film:b','rating'),undefined);
 // revision form: the mode row moved past the admitted revision (the legacy executor fences the still-external mode row)
 seedSyncMode(w.file,{mode:'external',epoch:3,revision:7});
 const etag2=seedExecutor(w.file);
 assert.equal((await write('film:b',3,'2026-12-06T10:00:00.000Z',executorFenceStatements({key:EXECUTOR_KEY,etag:etag2,letterboxdRevision:7}))).outcome,'new');
 await rejects(write('film:b',4,'2026-12-06T11:00:00.000Z',executorFenceStatements({key:EXECUTOR_KEY,etag:etag2,letterboxdRevision:6})),'write_contention');
 // absent executor document: etag null asserts exactly that (the initial default)
 const w2=world({films:['film:a']});
 assert.equal((await writeObservation(w2.env,{filmId:'film:a',kind:'watched',observation:await obs('lb-z','watched',true,'2026-12-06T10:00:00.000Z','owner'),sourceKey:'lb-z',guards:executorFenceStatements({key:EXECUTOR_KEY,etag:null}),now:clock()})).outcome,'new');
}

// ---- F  every guard at once, mixed state: A and C rows, B still documents ----
{
 const w=world({films:['film:a']});
 const now=clock();
 seedSyncMode(w.file,{epoch:3,revision:7});
 seedReservation(w.file,'check-live-01');
 seedReceipt(w.file,{id:'mix-applied-1',state:'applied'});
 const etag=seedExecutor(w.file);
 const env={ratingsFence:{guard:[FENCE_GUARD_SQL,[3]]},effectGuard:reservationGuard('check-live-01'),admissionGuards:[historyStatement({count:1,applied:1})],producerFence:{kind:'letterboxd',epoch:3}};
 const ok=await writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-m','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-m',guards:guardsFromEnv(env),now});
 assert.equal(ok.outcome,'new');
 assert.equal(generation(w.file),0); // AIR-915: a fact write no longer bumps the legacy generation
 // one guard goes stale (the epoch): the whole batch refuses, no fact, no history, no bump
 seedSyncMode(w.file,{epoch:4,revision:8});
 await rejects(writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-m','rating',5,'2026-12-06T11:00:00.000Z','letterboxd_export'),sourceKey:'lb-m',guards:guardsFromEnv(env),now,attempts:2}),'write_contention');
 assert.equal(factRow(w.file,'film:a','rating').value,4);
 assert.equal(history(w.file,'film:a').length,1);
 assert.equal(generation(w.file),0);
}

// ---- G  concurrency on separate connections (two stand-ins, one file) ----
{
 // a competing writer commits between the slow writer's read and its batch: the row guard refuses the slow batch, and the
 // retry decides on the new effective state (older), exactly one history entry
 const w=world({films:['film:a']});
 const now=clock();
 const envA={DB:d1Standin(w.file)};
 let injected=false;
 const envB={DB:d1Standin(w.file,{onBatch:async(statements)=>{
  if(injected||!statements.some(s=>/INSERT INTO personal_fact|UPDATE personal_fact/.test(s.text)))return;
  injected=true;
  await writeObservation(envA,{filmId:'film:a',kind:'rating',observation:await obs('lb-fast','rating',5,'2026-12-06T10:00:50.000Z','owner'),sourceKey:'lb-fast',now});
 }})};
 const slow=await writeObservation(envB,{filmId:'film:a',kind:'rating',observation:await obs('lb-slow','rating',3,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-slow',now,attempts:3});
 assert.equal(injected,true);
 assert.equal(slow.outcome,'older');
 assert.equal(factRow(w.file,'film:a','rating').value,5);
 assert.equal(history(w.file,'film:a').length,1);
}
{
 // the reservation is voided between the slow writer's read and its batch: the guard re-checks at commit and refuses whole
 const w=world({films:['film:a']});
 const now=clock();
 seedReservation(w.file,'check-live-01');
 let injected=false;
 const envB={DB:d1Standin(w.file,{onBatch:async(statements)=>{
  if(injected||!statements.some(s=>/INSERT INTO personal_fact|UPDATE personal_fact/.test(s.text)))return;
  injected=true;
  seedReservation(w.file,'check-other-02');
 }})};
 await rejects(writeObservation(envB,{filmId:'film:a',kind:'rating',observation:await obs('lb-slow','rating',3,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-slow',guards:[effectGuardStatement(reservationGuard('check-live-01'))],now,attempts:2}),'write_contention');
 assert.equal(factRow(w.file,'film:a','rating'),undefined);
 assert.equal(generation(w.file),0);
}

// ---- H  lost response and replay under a guard ----
{
 const w=world({films:['film:a']});
 const now=clock();
 seedReservation(w.file,'check-live-01');
 const base=d1Standin(w.file);
 let lose=true;
 const env={DB:{prepare:sqlText=>base.prepare(sqlText),batch:async(list)=>{
  const out=await base.batch(list);
  if(lose&&list.some(s=>/INSERT INTO personal_fact|UPDATE personal_fact/.test(s.text))){lose=false;throw new Error('response lost');}
  return out;
 }}};
 const guards=[effectGuardStatement(reservationGuard('check-live-01'))];
 const first=await writeObservation(env,{filmId:'film:a',kind:'rating',observation:await obs('lb-l','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-l',guards,now});
 assert.equal(first.outcome,'unchanged');
 assert.equal(first.replay,true);
 assert.equal(first.written,false);
 assert.equal(history(w.file,'film:a').length,1);
 assert.equal(generation(w.file),0); // AIR-915: the committed batch no longer bumps; the retry wrote nothing
 const again=await writeObservation(env,{filmId:'film:a',kind:'rating',observation:await obs('lb-l','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-l',guards,now});
 assert.equal(again.outcome,'unchanged');
 assert.equal(again.written,false);
 assert.equal(history(w.file,'film:a').length,1);
}

// ---- I  history import under an admission guard ----
{
 const w=world({films:['film:a']});
 seedReceipt(w.file,{id:'imp-pending-1'});
 const entries=[{kind:'first_observed',value:4,observedAt:'2026-12-06T10:00:00.000Z',source:'letterboxd_export',sourceRef:null,recordedAt:'2026-12-06T10:00:01.000Z',observationId:'b'.repeat(64)}];
 await rejects(importRatingHistory(w.env,{filmId:'film:a',entries,guards:[historyStatement({count:1,applied:0})]}),'write_contention');
 assert.equal(rows(w.file,`SELECT * FROM personal_rating_history WHERE film_id='film:a'`).length,0);
 sql(w.file,`UPDATE canonical_write_receipt SET state='applied',applied_revision=0,next_attempt_at=NULL,settled_at='${STAMP}',error_class=NULL WHERE request_id='imp-pending-1';`);
 assert.equal((await importRatingHistory(w.env,{filmId:'film:a',entries,guards:[historyStatement({count:1,applied:1})]})).planned,1);
 assert.equal(history(w.file,'film:a').length,1);
}

// ---- J  the slice fence on the real legacy writers ----
{
 // exhaustive mapping over the owned key universe (the ratingsMutableKey patterns plus the admission documents)
 for(const key of ['letterboxd/facts/links.json','letterboxd/facts/conflicts.json','letterboxd/diary/history.json','letterboxd/diary/state.json','letterboxd/ratings/run.json','letterboxd/ratings/migration.json','letterboxd/ratings/executor.json','letterboxd/ratings/orchestration.json','enrichment/removal-rating-lookups.json','letterboxd/facts/films/tmdb-1.json','letterboxd/facts/films/lb-Ab1.json','letterboxd/facts/scans/films-list.json','letterboxd/facts/scans/watchlist.json','letterboxd/facts/scans/films-list.pending.json','letterboxd/facts/scans/diary-identity.json'])
  assert.ok(sliceStageOfKey(key),key+' must map to a slice');
 assert.equal(sliceStageOfKey('letterboxd/facts/scans/diary-identity.json'),'C');
 assert.equal(sliceStageOfKey('letterboxd/facts/scans/films-list.pending.json'),'A');
 assert.equal(sliceStageOfKey('letterboxd/imports/'+'a'.repeat(64)+'/rated-candidates.json',true),'C');
 assert.equal(sliceStageOfKey('letterboxd/facts/films/x.txt'),null);
 assert.equal(sliceStageOfKey(null),null);
}
{
 // absent schema (today's production shape): the probe finds no table and the legacy batch is unchanged
 const w=world({template:before,films:['film:a']});
 sql(w.file,"UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=0 WHERE id=1;");
 const saved=await putOwned(w.env,'letterboxd/facts/films/tmdb-1.json',null,{x:1});
 assert.ok(saved.saved);
 assert.equal(generation(w.file),1);
}
{
 const w=world({template:after,films:['film:a'],stageA:false});
 const stage=(s,over={})=>sql(w.file,`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${s}','${over.state??'open'}',${over.generation??1},${over.flip===null?'NULL':(over.flip??1)},'${STAMP}');`);
 const put=async(key,value={x:1},opts)=>{const cur=await readOwned(w.env,key,opts);return putOwned(w.env,key,cur.owned?cur.etag:null,value,opts);};
 // schema applied, no slice open: every legacy writer passes, with its legacy guards riding (epoch + history)
 seedSyncMode(w.file,{epoch:3});
 seedReceipt(w.file,{id:'slice-applied-1',state:'applied'});
 const guardedEnv={...w.env,ratingsFence:{guard:[FENCE_GUARD_SQL,[3]]},admissionGuards:[historyStatement({count:1,applied:1})]};
 // the reservation is a Stage C row: before C opens it refuses the whole batch
 assert.equal((await putOwned({...guardedEnv,effectGuard:reservationGuard('check-live-01')},'letterboxd/facts/films/tmdb-1.json',null,{x:1})).refused,true);
 assert.ok((await putOwned(guardedEnv,'letterboxd/facts/films/tmdb-1.json',null,{x:1})).saved);
 // A flips: A keys refuse whole (document and generation untouched), B and C keys still commit
 stage('A');
 const g0=generation(w.file);
 assert.equal((await put('letterboxd/facts/films/tmdb-2.json')).refused,true);
 assert.equal((await put('letterboxd/facts/links.json')).refused,true);
 assert.equal((await put('letterboxd/facts/scans/films-list.json')).refused,true);
 assert.equal((await readOwned(w.env,'letterboxd/facts/films/tmdb-2.json')).value,null);
 assert.equal(generation(w.file),g0);
 assert.deepEqual(await projectView(w.env,[{factKey:'tmdb-3',links:{tmdb:'3'},rating:{value:4}}]),{owned:true,changed:0},'AIR-905: projectView is retired while Stage A is open');
 assert.equal(generation(w.file),g0);
 assert.ok((await put('letterboxd/diary/history.json')).saved);
 assert.ok((await put('enrichment/removal-rating-lookups.json')).saved);
 assert.ok((await put('letterboxd/facts/scans/diary-identity.json')).saved);
 assert.ok((await put('letterboxd/ratings/run.json')).saved);
 // B flips: B-key writes refuse; B G5 (AIR-909) does not serve leftover B documents either; C still commits
 stage('B');
 await rejects(readOwned(w.env,'letterboxd/diary/history.json'),'ratings_domain_unavailable');
 assert.equal((await putOwned(w.env,'letterboxd/diary/history.json',null,{x:2})).refused,true);
 assert.equal((await putOwned(w.env,'letterboxd/diary/state.json',null,{x:1})).refused,true);
 assert.equal((await putOwned(w.env,'enrichment/removal-rating-lookups.json',null,{x:1})).refused,true);
 assert.ok((await put('letterboxd/ratings/executor.json')).saved);
 // C flips: C-key writes refuse; G5 does not serve leftover C documents (readOwned fails closed, no ratings_document fallback)
 stage('C');
 await rejects(readOwned(w.env,'letterboxd/facts/scans/diary-identity.json'),'ratings_domain_unavailable');
 await rejects(readOwned(w.env,'letterboxd/ratings/run.json'),'ratings_domain_unavailable');
 assert.equal((await putOwned(w.env,'letterboxd/facts/scans/diary-identity.json',null,{x:2})).refused,true);
 assert.equal((await putOwned(w.env,'letterboxd/ratings/run.json',null,{x:2})).refused,true);
 assert.equal((await putOwned(w.env,'letterboxd/imports/'+'b'.repeat(64)+'/rated-candidates.json',null,{x:1},{admission:true})).refused,true);
 // P1.1: a recorded flip never permits the legacy writer again, in any later marker state (roll-forward only)
 sql(w.file,`UPDATE personal_stage SET state='held' WHERE stage='A';`);
 assert.equal((await put('letterboxd/facts/films/tmdb-4.json')).refused,true);
 let heldViewError;try{await projectView(w.env,[{factKey:'tmdb-6',links:{tmdb:'6'},rating:{value:3}}]);}catch(error){heldViewError=error;}
 assert.equal(heldViewError?.code,'ratings_domain_fence');
 sql(w.file,`UPDATE personal_stage SET state='closed' WHERE stage='A';`);
 assert.equal((await put('letterboxd/facts/films/tmdb-5.json')).refused,true);
 sql(w.file,`UPDATE personal_stage SET state='open',generation=9,flip_generation=1 WHERE stage='A';`);
 assert.equal((await put('letterboxd/facts/films/tmdb-7.json')).refused,true);
}
{
 // P1.1 permits: no flip recorded yet (absent row, closed with flip_generation NULL, held with flip_generation NULL)
 const w=world({template:after,films:['film:a'],stageA:false});
 const put=async(key)=>{const cur=await readOwned(w.env,key);return putOwned(w.env,key,cur.owned?cur.etag:null,{x:1});};
 assert.ok((await put('letterboxd/facts/films/tmdb-1.json')).saved);
 sql(w.file,`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','closed',0,NULL,'${STAMP}');`);
 assert.ok((await put('letterboxd/facts/films/tmdb-2.json')).saved);
 sql(w.file,`UPDATE personal_stage SET state='held' WHERE stage='A';`);
 assert.ok((await put('letterboxd/facts/films/tmdb-3.json')).saved);
}

// ---- K  dormancy: neither module is named by the bundle or the Worker ----
{
 const build=fs.readFileSync('build.mjs','utf8'),worker=fs.readFileSync('src/worker.js','utf8');
 assert.match(build,/personal-guards\.js/);
 assert.match(build,/personal-facts\.js/);
 assert.doesNotMatch(worker,/personal-guards|personal-facts/);
}

// ---- L  P1.2 the executor document guard fails closed after C flips (A open throughout); the reservation row only holds from then on ----
{
 const w=world({films:['film:a','film:b','film:c','film:d']});
 const now=clock();
 seedSyncMode(w.file,{epoch:3});
 const etag=seedExecutor(w.file);
 const reservation=[effectGuardStatement(reservationGuard('check-live-01'))];
 assert.deepEqual(Guards.documentGuardsCondition([]),[]);
 assert.deepEqual(Guards.documentGuardsCondition(reservation),[]);
 assert.deepEqual(Guards.documentGuardsCondition(executorFenceStatements({key:EXECUTOR_KEY,etag})),[pSlice('C','personal_guard')]);
 assert.deepEqual(Guards.documentGuardsCondition([syncEpochStatement(3)]),[]);
 // before C opens the reservation cannot hold, so nothing commits under it
 await rejects(writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-a','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-a',guards:reservation,now}),'write_contention');
 assert.equal((await writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:await obs('lb-a','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-a',now,attempts:2})).outcome,'new');
 assert.equal((await writeObservation(w.env,{filmId:'film:b',kind:'rating',observation:await obs('lb-b','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-b',guards:executorFenceStatements({key:EXECUTOR_KEY,etag}),now})).outcome,'new');
 // C flips while the executor document is retained unchanged: its fence now fails closed, atomically
 sql(w.file,markerSql('C'));
 seedReservation(w.file,'check-live-01');
 const g0=generation(w.file);
 await rejects(writeObservation(w.env,{filmId:'film:d',kind:'rating',observation:await obs('lb-d','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-d',guards:executorFenceStatements({key:EXECUTOR_KEY,etag}),now,attempts:2}),'write_contention');
 assert.equal(factRow(w.file,'film:d','rating'),undefined);
 assert.equal(history(w.file,'film:a').length,1);
 assert.equal(generation(w.file),g0);
 // history import under the document guard refuses whole too
 await rejects(importRatingHistory(w.env,{filmId:'film:a',entries:[{kind:'first_observed',value:5,observedAt:'2026-12-06T11:00:00.000Z',source:'letterboxd_export',sourceRef:null,recordedAt:'2026-12-06T11:00:01.000Z',observationId:'c'.repeat(64)}],guards:executorFenceStatements({key:EXECUTOR_KEY,etag})}),'write_contention');
 assert.equal(history(w.file,'film:a').length,1);
 // guards over active independent tables are unaffected by the C flip
 assert.equal((await writeObservation(w.env,{filmId:'film:c',kind:'rating',observation:await obs('lb-c','rating',4,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-c',guards:[syncEpochStatement(3),...reservation],now})).outcome,'new');
}

// ---- M  P1.3 the stage generation is pinned for the whole write (separate connections) ----
{
 const w=world({films:['film:a']});
 const now=clock();
 const envA={DB:d1Standin(w.file)};
 let injected=false;
 const envB={DB:d1Standin(w.file,{onBatch:async(statements)=>{
  if(injected||!statements.some(s=>/INSERT INTO personal_fact|UPDATE personal_fact/.test(s.text)))return;
  injected=true;
  await writeObservation(envA,{filmId:'film:a',kind:'rating',observation:await obs('lb-fast','rating',5,'2026-12-06T10:00:50.000Z','owner'),sourceKey:'lb-fast',now});
  sql(w.file,`UPDATE personal_stage SET generation=2,flip_generation=2 WHERE stage='A';`);
 }})};
 // the marker moves to a new open generation between the slow writer's read and its retry: pinned refusal, never a silent
 // re-admission at generation 2; the competing fact at the pinned generation stands alone
 await rejects(writeObservation(envB,{filmId:'film:a',kind:'rating',observation:await obs('lb-slow','rating',3,'2026-12-06T10:00:00.000Z','letterboxd_export'),sourceKey:'lb-slow',now,attempts:3}),'marker_generation_moved');
 assert.equal(injected,true);
 assert.equal(factRow(w.file,'film:a','rating').value,5);
 assert.equal(history(w.file,'film:a').length,1);
}

// AIR-1007: the candidate row fence is one pinned text with three parameters.
{
 const [guard]=Guards.validateGuardStatements([lidOnlyRowFence({revs:{wr1:2},key:'letterboxd/imports/'+'a'.repeat(64)+'/rated-candidates.json',code:'wr1',
  rowCondition:"EXISTS (SELECT 1 FROM personal_rated_candidate WHERE archive_sha256=? AND code=? AND rev=?) AND EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND state='open' AND generation=flip_generation)"})]);
 assert.deepEqual(guard[1],['a'.repeat(64),'wr1',2]);
 for(const variant of [[guard[0],guard[1].slice(1)],[guard[0],[...guard[1],1]],[guard[0].replace("state='open'","state<>''"),guard[1]]]){
  assert.throws(()=>Guards.validateGuardStatements([variant]),error=>error.code==='invalid_guard');
 }
}

console.log('personal-guards: all sections passed');
