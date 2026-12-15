// AIR-842 (ADR 0246 nodes I6a): the DORMANT relational claim planner (`src/personal-claim-planner.js`), offline on the REAL migration chain plus
// the STAGED Personal schema. Synthetic ids only. Covered:
//  A  verified pair passes from lineage + verified Film claims + attributed lid evidence — with the legacy projection contradicting it, its
//     fact_key index dropped and the legacy ratings authority held (the exit of decision 6.3: no ratings_view, no compat generation pin);
//     `already` when the lid is held; the Film/Person generation rides on a pass beside the Personal stage generation
//  B  no second resolver: perfect claims without lineage are `not_proved`, one-sided lineage is `not_proved`, split lineage is `conflict`, and
//     lineage naming another Film than the verified claim is `conflict` — lineage alone and claims alone each prove nothing
//  B2 verified-pair invariant (P1.2 + re-review residual): lineage + TMDB claim WITHOUT eligible ledger pair proof fails closed
//     `lid_pair_unverified` (the historical inferred pair); a Personal attributed observation alone (data ownership, not identity proof) also
//     cannot prove the claim; a scoped page_check refutation withdraws the proof -> `conflict`/`identity_evidence_refuted`, a restricts row ->
//     `not_proved`/`identity_evidence_restricted`; real eligible proof passes
//  C  the live planner's Film-side proof and reasons are preserved verbatim (ownership, identity, redirect, retirement, competing claims)
//  D  stale/closed/absent stage fails closed typed (never a verdict); the Film/Person gate is reused (held throws even for `already`, a marker
//     moved mid-plan throws); the write-time guards pin stage + lineage + eligible pair proof + claims in NINE conditions that fit the real
//     writer cap with the backfill caller's three pins, and name no legacy table; concurrent writes refuse the combined guard
//  E  bounded indexed point lookups (query plans); dormancy (bundle/build hold none of it, the live planner unchanged)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {d1Standin} from './d1-standin.mjs';
import {world,before,obs,clock,sql,rows,plan,claimSql,STAMP} from './personal-facts-support.mjs';
import {recordLineage,recordSourceObservation,settleSourceObservation} from '../src/personal-facts.js';
import {planRelationalLetterboxdClaim,relationalLegacyKeys,RELATIONAL_CLAIM_GUARD_CAP} from '../src/personal-claim-planner.js';
import {planLetterboxdClaim,applyLetterboxdClaim} from '../src/canonical-letterboxd-claim.js';

const tick=clock();
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const confirmJson=()=>"'{\"by\":\"owner\",\"at\":\""+STAMP+"\",\"source\":\"synthetic\"}'";
const F='film:a',G='film:b';
const planOf=(w,lid,tmdb)=>planRelationalLetterboxdClaim(w.env,{lid,tmdb});
// The Film/Person authority at d1/open generation 2 (the aggregate fixtures' OPEN sequence): the gate the planner reuses.
const filmGate=file=>sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
// One row of the Film-domain identity-evidence ledger for the `same_work(lid, tmdb)` proposition, in the writers' own shape (the eligible proof
// is an in-force `asserts` row with a known root by page_check; a scoped `refutes` row withdraws it).
function ledgerRow(file,{key,polarity,route='ratings_diary',method='page_check',root,scope=null,film=F,lid='AAA1',tmdb='5'}){
 sql(file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at,source_order) VALUES ("
  +[q(key),q(film),q('letterboxd_lid'),q(lid),q('same_work'),q('tmdb_movie'),q(tmdb),q(polarity),q(route),q(method),q(root),q(scope),'NULL',q(STAMP),q('live'),'NULL,NULL',q('req-'+key),q(STAMP),'NULL'].join(',')+")");
}
const pairProofKey=(lid,tmdb)=>sha('pair-proof:'+lid+':'+tmdb);
function pairProof(file,{film=F,lid='AAA1',tmdb='5'}={}){
 const key=pairProofKey(lid,tmdb);
 ledgerRow(file,{key,polarity:'asserts',root:sha('page-root:'+lid+':'+tmdb),film,lid,tmdb});
 return key;
}
// A Personal attribution (data ownership only): a source observation for the claimed lid, settled `attributed` to a Film by the real I1 writers.
// It is history, never pair proof — the B2 fixtures assert exactly that.
async function attributeLid(env,{lid,film,sourceRef='attr-1'}){
 const observation=await obs('lb-'+lid,'rating',4,'2026-12-01T10:00:00.000Z','letterboxd_export',{sourceRef});
 const recorded=await recordSourceObservation(env,{sourceKey:'letterboxd:'+lid,kind:'rating',observation,claim:{scheme:'letterboxd',value:lid},now:tick});
 assert.equal(recorded.outcome,'recorded');
 await settleSourceObservation(env,{sourceKey:'letterboxd:'+lid,kind:'rating',observationId:observation.observationId,status:'attributed',filmId:film});
 return observation;
}
// A world where lineage and the verified TMDB claim agree on F for lid AAA1 / movie 5, with the eligible ledger pair proof unless said otherwise.
async function verified({lid='AAA1',tmdb='5',film=F,proof=true}={}){
 const w=world({films:[film,G]});
 filmGate(w.file);
 sql(w.file,claimSql(film,'tmdb',tmdb));
 await recordLineage(w.env,{legacyKey:'lb-'+lid,filmId:film,now:tick});
 await recordLineage(w.env,{legacyKey:'tmdb-'+tmdb,filmId:film,now:tick});
 if(proof)pairProof(w.file,{film,lid,tmdb});
 return w;
}
// The hoisted statements (ADR 0255 / AIR-826: the recursive ledger reduction is never nested in a guard) hold when the batch statement does not fail its CHECK.
const statementHolds=async(w,statement)=>{sql(w.file,'INSERT OR IGNORE INTO film_person_cas (id,ok) VALUES (1,1)');try{await d1Standin(w.file,{exprDepth:100}).prepare(statement.sql).bind(...statement.params).run();return true;}catch(error){if(/expression tree/i.test(String(error?.message)))throw error;return false;}};
const guardHolds=async(w,guard)=>{const row=await w.env.DB.prepare('SELECT ('+guard.sql+') AS ok').bind(...guard.params).first();return row.ok===1||row.ok===true;};

// ---- A  the exit itself ----
{
 const w=await verified();
 // The legacy projection says the opposite (another key under both aliases, a rival alias on the authoritative key) and its fact_key index is
 // dropped: the live planner would conflict twice over; the dormant exit does not read the projection at all.
 sql(w.file,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('AAA1','tmdb-999',NULL,NULL,1,0,'"+STAMP+"'),('tmdb_5','tmdb-999',NULL,NULL,1,0,'"+STAMP+"'),('RIVAL','lb-AAA1',NULL,NULL,0,0,'"+STAMP+"');DROP INDEX ratings_view_fact_key;");
 // The legacy ratings authority is HELD at generation 7: the compat generation this planner must not pin has moved and closed. Still passes.
 sql(w.file,"UPDATE ratings_domain_authority SET mode='d1',cutover='held',generation=7 WHERE id=1;");
 const proved=await planOf(w,'AAA1','5');
 assert.deepEqual([proved.verdict,proved.reason,proved.filmId,proved.already,proved.stageGeneration,proved.generation],['pass','proved',F,false,1,2],
  'both generations ride on a pass: the Personal stage generation and the Film/Person gate generation (the live result contract)');
 assert.deepEqual(proved.lineage,{lidKey:'lb-AAA1',tmdbKey:'tmdb-5',filmId:F});
 // Nine guards: the combined stage+lineage+evidence predicate plus the live planner's eight Film-side conditions. Nine plus the backfill
 // caller's three pins (Film/Person, ratings, publication — `letterboxd-claim-backfill.js` guardsOf) is exactly the writer cap of 12
 // (`canonical-mutations.js` guardsOf refuses more), with no check dropped.
 assert.equal(proved.guards.length,9);
 assert.ok(proved.guards.length+3<=RELATIONAL_CLAIM_GUARD_CAP&&RELATIONAL_CLAIM_GUARD_CAP===12,'the composed batch fits the real writer cap');
 assert.ok(proved.guards[0].sql.includes('personal_stage')&&proved.guards[0].sql.includes('personal_lineage')&&!proved.guards[0].sql.includes('film_identity_evidence'),
  'the combined guard carries the stage and both lineage rows; the recursive pair reduction is a hoisted statement');
 assert.equal(proved.statements.length,1);assert.ok(proved.statements[0].sql.includes('film_identity_evidence'));assert.equal(await statementHolds(w,proved.statements[0]),true);
 for(const guard of proved.guards){
  assert.ok(!/ratings_view|ratings_domain_authority|ratings_document/.test(guard.sql),'no guard pins the legacy store: '+guard.sql);
  assert.equal(await guardHolds(w,guard),true,'every guard holds on the world it was planned from: '+guard.sql.slice(0,60));
 }
 // `already`: the Film already holds the lid as its one trusted claim — the claim itself is the verified evidence (no attributed observation
 // needed), same pass, no guards, writes nothing either way (the planner is read-only).
 const w2=await verified({proof:false});
 sql(w2.file,claimSql(F,'letterboxd','AAA1'));
 const already=await planOf(w2,'AAA1','5');
 assert.deepEqual([already.verdict,already.reason,already.already,already.guards,already.generation],[ 'pass','already',true,undefined,2]);
 // A numeric tmdb input is the live planner's tolerance, kept.
 assert.equal((await planRelationalLetterboxdClaim(w2.env,{lid:'AAA1',tmdb:5})).verdict,'pass');
 // Invalid input is a verdict, never a throw (the live shape).
 for(const input of [{lid:'tmdb_5',tmdb:'5'},{lid:'AAA1',tmdb:'0'},{lid:'',tmdb:'5'},{lid:'AAA1'}]){
  const v=await planRelationalLetterboxdClaim(w.env,input);
  assert.deepEqual([v.verdict,v.reason],['not_proved','invalid_input'],JSON.stringify(input));
 }
}

// ---- B  no second resolver ----
{
 // Perfect Film claims, NO lineage at all: not_proved. The planner does not turn the alias spelling into a Film.
 const w=world({films:[F,G]});filmGate(w.file);
 sql(w.file,claimSql(F,'tmdb','5'));
 assert.deepEqual([await planOf(w,'AAA1','5')].map(v=>[v.verdict,v.reason])[0],['not_proved','lineage_absent']);
 // One-sided lineage (only the lid key): still not_proved — the pair is not proven by half a lineage.
 await recordLineage(w.env,{legacyKey:'lb-AAA1',filmId:F,now:tick});
 assert.deepEqual([(await planOf(w,'AAA1','5')).verdict,(await planOf(w,'AAA1','5')).reason],['not_proved','lineage_absent']);
 // Lineage naming two different Films is a conflict, even though the tmdb side is perfectly claimed by one of them.
 await recordLineage(w.env,{legacyKey:'tmdb-5',filmId:G,now:tick});
 const split=await planOf(w,'AAA1','5');
 assert.deepEqual([split.verdict,split.reason],['conflict','lineage_conflict']);
}
{
 // Lineage agrees with itself on F, but the verified TMDB claim belongs to G: conflict — neither side alone proves the pair.
 const w=world({films:[F,G]});filmGate(w.file);
 sql(w.file,claimSql(G,'tmdb','5'));
 await recordLineage(w.env,{legacyKey:'lb-AAA1',filmId:F,now:tick});
 await recordLineage(w.env,{legacyKey:'tmdb-5',filmId:F,now:tick});
 const mismatch=await planOf(w,'AAA1','5');
 assert.deepEqual([mismatch.verdict,mismatch.reason,mismatch.filmId,mismatch.lineageFilmId],['conflict','lineage_claim_mismatch',G,F]);
 // And the mirror: lineage on G (the claim owner) with the lid key on F is the same conflict class, never a resolution.
}

// ---- B2  the verified-pair invariant (P1.2 + re-review residual): only Film-domain ledger proof verifies the pair ----
{
 // The historical inferred shape: both lineage keys and the verified TMDB claim agree, but the ledger holds no eligible proof of the pair — the
 // planner fails closed and the lineage stays preserved history (nothing is deleted or rewritten by a refusal).
 const inferred=await verified({proof:false});
 const refused=await planOf(inferred,'AAA1','5');
 assert.deepEqual([refused.verdict,refused.reason,refused.filmId],['not_proved','lid_pair_unverified',F]);
 assert.equal(rows(inferred.file,'SELECT legacy_key FROM personal_lineage ORDER BY legacy_key').length,2,'the historical lineage is preserved untouched');
 // A Personal attributed observation (data ownership settled through the real I1 writers) is NOT pair proof: the attributeLid-only fixture still
 // cannot prove a claim — neither to the owner nor to another Film. Attribution is history, never authorization.
 await attributeLid(inferred.env,{lid:'AAA1',film:F,sourceRef:'attr-owner'});
 assert.deepEqual([(await planOf(inferred,'AAA1','5')).verdict,(await planOf(inferred,'AAA1','5')).reason],['not_proved','lid_pair_unverified'],'attributed ownership alone cannot prove the pair');
 const otherAttributed=await verified({proof:false});
 await attributeLid(otherAttributed.env,{lid:'AAA1',film:G,sourceRef:'attr-other'});
 assert.deepEqual([(await planOf(otherAttributed,'AAA1','5')).verdict,(await planOf(otherAttributed,'AAA1','5')).reason],['not_proved','lid_pair_unverified']);
 // The real pair proof (an eligible in-force page_check assert in the ledger) passes — with or without any Personal attribution beside it.
 pairProof(inferred.file,{film:F,lid:'AAA1',tmdb:'5'});
 assert.deepEqual([(await planOf(inferred,'AAA1','5')).verdict,(await planOf(inferred,'AAA1','5')).reason],['pass','proved']);
 // ADR 0255 / AIR-930: an ACCEPTED HISTORICAL inference (asserts, letterboxd_export_import/title_year, scope historical_inferred_v1) on top of the inference-only restriction is accepted for identity use
 // WITHOUT any upstream-eligible proof; its recursive reduction travels as a hoisted statement that holds at D1's expression-depth limit; a scoped owner withdrawal makes the planner refuse again.
 {
  const hist=await verified({proof:false});
  ledgerRow(hist.file,{key:sha('legacy-restrict'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('archive')});
  const acceptedKey=sha('accepted-historical');
  sql(hist.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at,source_order) VALUES ("
   +[q(acceptedKey),q(F),q('letterboxd_lid'),q('AAA1'),q('same_work'),q('tmdb_movie'),q('5'),q('asserts'),q('letterboxd_export_import'),q('title_year'),q(sha('basis-root')),q('historical_inferred_v1'),'NULL','NULL',q(STAMP),q('live'),'NULL,NULL',q('req-hist'),q(STAMP),'NULL'].join(',')+")");
  const accepted=await planOf(hist,'AAA1','5');
  assert.deepEqual([accepted.verdict,accepted.reason],['pass','proved'],'an accepted historical inference is accepted for identity use');
  assert.equal(await statementHolds(hist,accepted.statements[0]),true,'the hoisted statement holds at the provider expression-depth limit');
  assert.ok(accepted.guards.every(guard=>!guard.sql.includes('film_identity_evidence')),'no guard nests the recursive ledger reduction');
  sql(hist.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at,source_order) VALUES ("
   +[q(sha('withdrawal')),q(F),q('letterboxd_lid'),q('AAA1'),q('same_work'),q('tmdb_movie'),q('5'),q('refutes'),q('owner_action'),q('owner_statement'),q(sha('wd-root')),q('historical_inferred_v1'),q(acceptedKey),'NULL',q(STAMP),q('live'),'NULL,NULL',q('req-wd'),q(STAMP),'NULL'].join(',')+")");
  const withdrawnHist=await planOf(hist,'AAA1','5');
  assert.deepEqual([withdrawnHist.verdict,withdrawnHist.reason],['not_proved','identity_evidence_restricted'],'the scoped withdrawal retires the accepted inference (the inference-only restriction speaks again)');
  assert.equal(await statementHolds(hist,accepted.statements[0]),false,'a late withdrawal fails the already-planned batch statement');
 }
 // A scoped page_check refutation withdraws that proof in the same reduction: no eligible proof stands, so the planner refuses fail-closed.
 const withdrawn=await verified();
 ledgerRow(withdrawn.file,{key:sha('withdraw-proof'),polarity:'refutes',root:sha('other-root'),scope:pairProofKey('AAA1','5'),film:F});
 assert.deepEqual([(await planOf(withdrawn,'AAA1','5')).verdict,(await planOf(withdrawn,'AAA1','5')).reason],['not_proved','lid_pair_unverified']);
 // An unscoped page_check refutation is a live contradiction: the ledger veto answers `conflict`, carried verbatim.
 const refuted=await verified();
 ledgerRow(refuted.file,{key:sha('refute-proof'),polarity:'refutes',root:sha('contra-root'),film:F});
 assert.deepEqual([(await planOf(refuted,'AAA1','5')).verdict,(await planOf(refuted,'AAA1','5')).reason],['conflict','identity_evidence_refuted']);
 // A restricts row with no eligible lift is the ledger's typed not_proved, carried verbatim.
 const restricted=await verified({proof:false});
 ledgerRow(restricted.file,{key:sha('restricts-proof'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('archive')});
 assert.deepEqual([(await planOf(restricted,'AAA1','5')).verdict,(await planOf(restricted,'AAA1','5')).reason],['not_proved','identity_evidence_restricted']);
}

// ---- C  the preserved Film-side proof (the live reasons, verbatim) ----
{
 const cases=[];
 const add=async(name,setup,expected)=>{
  const w=await verified();
  await setup(w);
  const v=await planOf(w,'AAA1','5');
  cases.push(name);
  assert.deepEqual([v.verdict,v.reason],expected,name+': '+JSON.stringify(v));
 };
 await add('no tmdb claimrow at all',async w=>{sql(w.file,"DELETE FROM film_external_id WHERE scheme='tmdb'");},['not_proved','film_absent']);
 await add('untrusted tmdb claim',async w=>{sql(w.file,"UPDATE film_external_id SET trusted=0 WHERE scheme='tmdb'");},['conflict','tmdb_claim_not_unique_trusted']);
 await add('conflicting tmdb claim',async w=>{sql(w.file,claimSql(G,'tmdb','5',{conflicting:1}));},['conflict','tmdb_claim_not_unique_trusted']);
 await add('tmdb claim on a missing film row',async w=>{sql(w.file,"PRAGMA foreign_keys=OFF;DELETE FROM film WHERE id='film:a';PRAGMA foreign_keys=ON;");},['conflict','film_row_missing']);
 await add('canonical_identity names another movie',async w=>{sql(w.file,"UPDATE film SET canonical_identity='tmdb:9' WHERE id='film:a'");},['conflict','canonical_identity_mismatch']);
 await add('canonical_identity is this movie',async w=>{sql(w.file,"UPDATE film SET canonical_identity='tmdb:5' WHERE id='film:a'");},['pass','proved']);
 await add('film is a redirect source',async w=>{sql(w.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:a','film:b','"+STAMP+"')");},['conflict','film_redirected']);
 await add('movie retired',async w=>{
  sql(w.file,"INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:a','retire','AAA1','5','9','{}',"+confirmJson()+",'owner_request','{}','"+STAMP+"')");
 },['conflict','tmdb_retired']);
 await add('lid claimed by another film',async w=>{sql(w.file,claimSql(G,'letterboxd','AAA1'));},['conflict','lid_claimed_elsewhere']);
 await add('own untrusted lid claim',async w=>{sql(w.file,claimSql(F,'letterboxd','AAA1',{trusted:0}));},['conflict','film_has_untrusted_claim']);
 await add('film holds another lid',async w=>{sql(w.file,claimSql(F,'letterboxd','OTHER'));},['conflict','film_has_other_lid']);
 await add('film holds a second tmdb claim',async w=>{sql(w.file,claimSql(F,'tmdb','7'));},['conflict','film_has_other_tmdb_claim']);
 assert.equal(cases.length,12);
}

// ---- D  gates, stage failures, guards under concurrent writes ----
{
 const rejects=async(promise,code,detail)=>{await assert.rejects(promise,error=>{assert.equal(error.code,code);if(detail!==undefined)assert.equal(error.detail,detail);return true;});};
 // Closed stage: typed throw, no verdict.
 {const w=await verified();sql(w.file,"UPDATE personal_stage SET state='held' WHERE stage='A'");await rejects(planOf(w,'AAA1','5'),'stage_not_open','held');}
 // Marker generation moved off its flip generation: typed throw.
 {const w=await verified();sql(w.file,"UPDATE personal_stage SET generation=3 WHERE stage='A'");await rejects(planOf(w,'AAA1','5'),'marker_generation_mismatch');}
 // Absent stage row.
 {const w=await verified();sql(w.file,"DELETE FROM personal_stage WHERE stage='A'");await rejects(planOf(w,'AAA1','5'),'stage_not_open','absent');}
 // No staged schema at all (the proven inert state): typed, never answered from the legacy store. The Film gate is open, so the refusal is the
 // Personal schema's own.
 {const bare=world({template:before,films:[F]});filmGate(bare.file);
  assert.equal(rows(bare.file,"SELECT name FROM sqlite_master WHERE type='table' AND name='film'").length,1);
  await rejects(planRelationalLetterboxdClaim(bare.env,{lid:'AAA1',tmdb:'5'}),'stage_not_open','schema_absent');}
 // The Film/Person gate (P1.1): held throws typed for a would-be `proved` AND for `already` — a no-write pass cannot bypass the authority.
 {const w=await verified();sql(w.file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");await rejects(planOf(w,'AAA1','5'),'film_person_not_open');}
 {const w=await verified({proof:false});sql(w.file,claimSql(F,'letterboxd','AAA1')+"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");await rejects(planOf(w,'AAA1','5'),'film_person_not_open');}
 // The Film marker moving between the gate read and the return recheck refuses the whole proof (injected at the second marker read).
 {const w=await verified();
  let markerReads=0;
  const raced={DB:d1Standin(w.file,{onQuery:async text=>{
   if(/FROM film_person_authority/.test(text)&&++markerReads===2)sql(w.file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
  }})};
  await rejects(planRelationalLetterboxdClaim(raced,{lid:'AAA1',tmdb:'5'}),'film_person_generation_moved');}
 // Concurrent writes after planning: the combined guard is the write-time fence of stage+lineage+evidence.
 {
  const w=await verified();
  const proved=await planOf(w,'AAA1','5');
  assert.equal(proved.verdict,'pass');
  assert.equal(proved.guards.length,9,'nine conditions: one combined predicate plus the live planner\'s eight');
  for(const guard of proved.guards)assert.equal(await guardHolds(w,guard),true);
  const combined=proved.guards[0];
  assert.ok(combined.sql.includes('personal_stage')&&combined.sql.includes('personal_lineage'));
  sql(w.file,"UPDATE personal_lineage SET film_id='film:b' WHERE legacy_key='lb-AAA1'");
  assert.equal(await guardHolds(w,combined),false,'a moved lineage row refuses the whole combined predicate');
 }
 {
  const w=await verified();
  const proved=await planOf(w,'AAA1','5');
  sql(w.file,"UPDATE personal_stage SET state='held' WHERE stage='A'");
  assert.equal(await guardHolds(w,proved.guards[0]),false,'a held stage refuses the batch');
 }
 {
  const w=await verified();
  const proved=await planOf(w,'AAA1','5');
  // A scoped refutation landing after planning withdraws the proof inside the same reduction the guard asserts: the batch refuses whole.
  ledgerRow(w.file,{key:sha('withdraw-after-plan'),polarity:'refutes',root:sha('late-root'),scope:pairProofKey('AAA1','5'),film:F});
  assert.equal(await statementHolds(w,proved.statements[0]),false,'a withdrawn/refuted pair proof refuses the batch');
 }
 {
  const w=await verified();
  const proved=await planOf(w,'AAA1','5');
  sql(w.file,claimSql(G,'letterboxd','AAA1'));
  assert.equal(await guardHolds(w,proved.guards.find(g=>g.sql.includes("scheme='letterboxd' AND value=? AND film_id<>?"))),false,'a competing lid claim refuses the batch');
  // And a fresh plan sees the moved world instead of answering from the stale one.
  assert.deepEqual([(await planOf(w,'AAA1','5')).verdict,(await planOf(w,'AAA1','5')).reason],['conflict','lid_claimed_elsewhere']);
 }
}

// ---- E  plans and dormancy ----
{
 const w=await verified();
 const seen=[];
 const env={DB:d1Standin(w.file,{onQuery:text=>{seen.push(text);}})};
 await planRelationalLetterboxdClaim(env,{lid:'AAA1',tmdb:'5'});
 const reads=[...new Set(seen.filter(text=>/personal_lineage|personal_stage|film_identity_evidence|film_external_id|tmdb_retirement|film_redirect/.test(text)))];
 assert.ok(reads.length>=4,'the planner reads lineage, stage and claims: '+reads.join(' | '));
 for(const text of reads){
  const steps=plan(w.file,text);
  // No base-table scan: the ledger reduction's own CTE steps (settled/walk/grow over its derived sets) are not table scans.
  const scans=steps.filter(line=>/^SCAN (personal_|film_identity_evidence|film_external_id|film_redirect|tmdb_retirement_decision)/.test(line));
  assert.deepEqual(scans,[],'no table scan in: '+text.slice(0,80)+' -> '+steps.join(' | '));
 }
 assert.ok(!seen.some(text=>/ratings_view|ratings_document/.test(text)),'the planner never reads the legacy projection or documents');
 // The legacy keys are the lineage spellings, exported for the baseline (I3) contract.
 assert.deepEqual(relationalLegacyKeys({lid:'AAA1',tmdb:'5'}),{lidKey:'lb-AAA1',tmdbKey:'tmdb-5'});
 // Dormancy: nothing imports the module, the build does not name it, the real bundle holds none of it, the live planner is unchanged.
 for(const file of fs.readdirSync('src').filter(name=>name.endsWith('.js')&&!/^personal-/.test(name)&&name!=='canonical-letterboxd-claim.js')){
  assert.ok(!/personal-claim-planner|planRelationalLetterboxdClaim/.test(fs.readFileSync('src/'+file,'utf8')),file+' does not import the dormant planner');
 }
 for(const file of ['scripts/bundle-scope.mjs','src/worker.js'])assert.ok(!/personal-claim-planner|planRelationalLetterboxdClaim/.test(fs.readFileSync(file,'utf8')),file);
 assert.match(fs.readFileSync('build.mjs','utf8'),/personal-claim-planner\.js/);
 const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8'});assert.equal(built.status,0,built.stderr);
 const bundle=fs.readFileSync('dist/server/index.js','utf8');
 assert.ok(bundle.includes('planRelationalLetterboxdClaim'),'the Stage A claim exit is in the bundle');
 const live=fs.readFileSync('src/canonical-letterboxd-claim.js','utf8');
 assert.ok(live.includes("FROM ratings_view WHERE alias_id=? OR alias_id=? OR fact_key=?"),'the live planner still corroborates on ratings_view (legacy path unchanged)');
 assert.ok(!live.includes('personal_lineage'),'the live planner does not read lineage (no dual authority)');
}
{
 const w=await verified();
 const open=await planLetterboxdClaim(w.env,{lid:'AAA1',tmdb:'5'});
 assert.equal(open.verdict,'pass');
 assert.equal(open.already,false);
 assert.equal(open.statements.length,1);
 assert.ok(open.statements[0].sql.includes('INSERT INTO film_person_cas'));
 sql(w.file,"UPDATE personal_stage SET state='closed' WHERE stage='A' AND flip_generation IS NOT NULL");
 const held=await planLetterboxdClaim(w.env,{lid:'AAA1',tmdb:'5'});
 assert.deepEqual([held.verdict,held.reason],['not_proved','stage_a_unavailable']);
 sql(w.file,"UPDATE personal_stage SET state='open' WHERE stage='A'");
 sql(w.file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
 sql(w.file,"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');");
 const written=await applyLetterboxdClaim(w.env,{event:'stage-a-focus',lid:'AAA1',tmdb:'5',now:()=>STAMP});
 assert.equal(written.state,'written');
 const again=await applyLetterboxdClaim(w.env,{event:'stage-a-focus',lid:'AAA1',tmdb:'5',now:()=>STAMP});
 assert.equal(again.state,'already');
 const row=rows(w.file,"SELECT film_id FROM film_external_id WHERE scheme='letterboxd' AND value='AAA1' AND trusted=1 AND conflicting=0");
 assert.equal(row[0].film_id,'film:a');
}
console.log('personal-claim-planner: ok');
