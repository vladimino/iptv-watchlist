// AIR-842 (ADR 0246 nodes I6a): the DORMANT relational claim planner (`src/personal-claim-planner.js`), offline on the REAL migration chain plus
// the STAGED Personal schema. Synthetic ids only. Covered:
//  A  verified pair passes from lineage + verified Film claims alone — with the legacy projection contradicting it, its fact_key index dropped and
//     the legacy ratings authority held (the exit of decision 6.3: no ratings_view, no compat generation pin); `already` when the lid is held
//  B  no second resolver: perfect claims without lineage are `not_proved`, one-sided lineage is `not_proved`, split lineage is `conflict`, and
//     lineage naming another Film than the verified claim is `conflict` — lineage alone and claims alone each prove nothing
//  C  the live planner's Film-side proof and reasons are preserved verbatim (ownership, identity, redirect, retirement, competing claims)
//  D  stale/closed/absent stage fails closed typed (never a verdict); the write-time guards pin stage + lineage + claims and name no legacy table;
//     a moved lineage row or claim after planning refuses every affected guard (concurrent write)
//  E  bounded indexed point lookups (query plans); dormancy (bundle/build hold none of it, the live planner unchanged)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {d1Standin} from './d1-standin.mjs';
import {world,before,clock,sql,rows,plan,claimSql,STAMP} from './personal-facts-support.mjs';
import {recordLineage} from '../src/personal-facts.js';
import {planRelationalLetterboxdClaim,relationalLegacyKeys} from '../src/personal-claim-planner.js';

const tick=clock();
const confirmJson=()=>"'{\"by\":\"owner\",\"at\":\""+STAMP+"\",\"source\":\"synthetic\"}'";
const F='film:a',G='film:b';
const planOf=(w,lid,tmdb)=>planRelationalLetterboxdClaim(w.env,{lid,tmdb});
// A world where lineage and the verified TMDB claim agree on F for lid AAA1 / movie 5.
async function verified({lid='AAA1',tmdb='5',film=F}={}){
 const w=world({films:[film,G]});
 sql(w.file,claimSql(film,'tmdb',tmdb));
 await recordLineage(w.env,{legacyKey:'lb-'+lid,filmId:film,now:tick});
 await recordLineage(w.env,{legacyKey:'tmdb-'+tmdb,filmId:film,now:tick});
 return w;
}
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
 assert.deepEqual([proved.verdict,proved.reason,proved.filmId,proved.already,proved.stageGeneration],['pass','proved',F,false,1]);
 assert.deepEqual(proved.lineage,{lidKey:'lb-AAA1',tmdbKey:'tmdb-5',filmId:F});
 assert.equal(proved.guards.length,11);
 for(const guard of proved.guards){
  assert.ok(!/ratings_view|ratings_domain_authority|ratings_document/.test(guard.sql),'no guard pins the legacy store: '+guard.sql);
  assert.equal(await guardHolds(w,guard),true,'every guard holds on the world it was planned from: '+guard.sql.slice(0,60));
 }
 // `already`: the Film already holds the lid as its one trusted claim — same pass, no guards, writes nothing either way (the planner is read-only).
 const w2=await verified();
 sql(w2.file,claimSql(F,'letterboxd','AAA1'));
 const already=await planOf(w2,'AAA1','5');
 assert.deepEqual([already.verdict,already.reason,already.already,already.guards],[ 'pass','already',true,undefined]);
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
 const w=world({films:[F,G]});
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
 const w=world({films:[F,G]});
 sql(w.file,claimSql(G,'tmdb','5'));
 await recordLineage(w.env,{legacyKey:'lb-AAA1',filmId:F,now:tick});
 await recordLineage(w.env,{legacyKey:'tmdb-5',filmId:F,now:tick});
 const mismatch=await planOf(w,'AAA1','5');
 assert.deepEqual([mismatch.verdict,mismatch.reason,mismatch.filmId,mismatch.lineageFilmId],['conflict','lineage_claim_mismatch',G,F]);
 // And the mirror: lineage on G (the claim owner) with the lid key on F is the same conflict class, never a resolution.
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

// ---- D  stage failures, guards under concurrent writes ----
{
 const rejects=async(promise,code,detail)=>{await assert.rejects(promise,error=>{assert.equal(error.code,code);if(detail!==undefined)assert.equal(error.detail,detail);return true;});};
 // Closed stage: typed throw, no verdict.
 {const w=await verified();sql(w.file,"UPDATE personal_stage SET state='held' WHERE stage='A'");await rejects(planOf(w,'AAA1','5'),'stage_not_open','held');}
 // Marker generation moved off its flip generation: typed throw.
 {const w=await verified();sql(w.file,"UPDATE personal_stage SET generation=3 WHERE stage='A'");await rejects(planOf(w,'AAA1','5'),'marker_generation_mismatch');}
 // Absent stage row.
 {const w=await verified();sql(w.file,"DELETE FROM personal_stage WHERE stage='A'");await rejects(planOf(w,'AAA1','5'),'stage_not_open','absent');}
 // No staged schema at all (the proven inert state): typed, never answered from the legacy store.
 {const bare=world({template:before,films:[F]});
  assert.equal(rows(bare.file,"SELECT name FROM sqlite_master WHERE type='table' AND name='film'").length,1);
  await rejects(planRelationalLetterboxdClaim(bare.env,{lid:'AAA1',tmdb:'5'}),'stage_not_open','schema_absent');}
 // Concurrent writes after planning: the guards are the write-time fence of this proof.
 const w=await verified();
 const proved=await planOf(w,'AAA1','5');
 assert.equal(proved.verdict,'pass');
 for(const guard of proved.guards)assert.equal(await guardHolds(w,guard),true);
 sql(w.file,"UPDATE personal_lineage SET film_id='film:b' WHERE legacy_key='lb-AAA1'");
 const movedLineage=proved.guards.filter(g=>g.sql.includes('personal_lineage'));
 assert.equal(movedLineage.length,2);
 assert.equal(await guardHolds(w,movedLineage[0]),false,'a moved lid lineage row refuses the batch');
 assert.equal(await guardHolds(w,movedLineage[1]),true,'the unmoved tmdb lineage guard still holds (per-row, not blanket)');
 sql(w.file,"UPDATE personal_stage SET state='held' WHERE stage='A'");
 assert.equal(await guardHolds(w,proved.guards[0]),false,'a held stage refuses the batch');
 sql(w.file,"UPDATE personal_stage SET state='open' WHERE stage='A'");sql(w.file,claimSql(G,'letterboxd','AAA1'));
 assert.equal(await guardHolds(w,proved.guards.find(g=>g.sql.includes("scheme='letterboxd' AND value=? AND film_id<>?"))),false,'a competing lid claim refuses the batch');
 // And a fresh plan sees the moved world instead of answering from the stale one.
 assert.deepEqual([(await planOf(w,'AAA1','5')).verdict,(await planOf(w,'AAA1','5')).reason],['conflict','lineage_conflict']);
}

// ---- E  plans and dormancy ----
{
 const w=await verified();
 const seen=[];
 const env={DB:d1Standin(w.file,{onQuery:text=>{seen.push(text);}})};
 await planRelationalLetterboxdClaim(env,{lid:'AAA1',tmdb:'5'});
 const reads=[...new Set(seen.filter(text=>/personal_lineage|personal_stage|film_external_id|tmdb_retirement|film_redirect/.test(text)))];
 assert.ok(reads.length>=4,'the planner reads lineage, stage and claims: '+reads.join(' | '));
 for(const text of reads){
  const steps=plan(w.file,text);
  const scans=steps.filter(line=>/^SCAN /.test(line)&&!/json_each|CO-ROUTINE|subquery/i.test(line)&&!(/tmdb_retirement_decision/.test(text)&&line==='SCAN s'));
  assert.deepEqual(scans,[],'no table scan in: '+text.slice(0,80)+' -> '+steps.join(' | '));
 }
 assert.ok(!seen.some(text=>/ratings_view|ratings_document/.test(text)),'the planner never reads the legacy projection or documents');
 // The legacy keys are the lineage spellings, exported for the baseline (I3) contract.
 assert.deepEqual(relationalLegacyKeys({lid:'AAA1',tmdb:'5'}),{lidKey:'lb-AAA1',tmdbKey:'tmdb-5'});
 // Dormancy: nothing imports the module, the build does not name it, the real bundle holds none of it, the live planner is unchanged.
 for(const file of fs.readdirSync('src').filter(name=>name.endsWith('.js')&&!/^personal-/.test(name))){
  assert.ok(!/personal-claim-planner|planRelationalLetterboxdClaim/.test(fs.readFileSync('src/'+file,'utf8')),file+' does not import the dormant planner');
 }
 for(const file of ['build.mjs','scripts/bundle-scope.mjs','src/worker.js'])assert.ok(!/personal-claim-planner|planRelationalLetterboxdClaim/.test(fs.readFileSync(file,'utf8')),file);
 const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8'});assert.equal(built.status,0,built.stderr);
 const bundle=fs.readFileSync('dist/server/index.js','utf8');
 for(const name of ['planRelationalLetterboxdClaim','lineage_claim_mismatch','RELATIONAL_CLAIM_VERDICTS'])assert.ok(!bundle.includes(name),'the bundle does not contain '+name);
 const live=fs.readFileSync('src/canonical-letterboxd-claim.js','utf8');
 assert.ok(live.includes("FROM ratings_view WHERE alias_id=? OR alias_id=? OR fact_key=?"),'the live planner still corroborates on ratings_view (legacy path unchanged)');
 assert.ok(!live.includes('personal_lineage'),'the live planner does not read lineage (no dual authority)');
}
console.log('personal-claim-planner: ok');
