// AIR-890 (node P10): the observed-baseline operator on the real migrated schema. Offline scratch sqlite only. No production read or write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as P from '../scripts/prediction-baseline-production.mjs';
import * as M from '../src/prediction-model-input.js';
import {mutateFilm} from '../src/canonical-mutations.js';
import {valueDigest} from '../src/film-metadata-provenance.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';

const AT='2026-12-25T12:00:00.000Z',GENERATED='2026-11-01T00:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const H=label=>sha256Hex('p10:'+label);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-p10-'));
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}));

const file=migrated();
sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1");
sql(file,"UPDATE film_person_baseline SET state='verified' WHERE id=1");
sql(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");
sql(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
sql(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const env={DB:d1Standin(file,{batchMeta:true}),R2:new Proxy({},{get(){throw new Error('R2 must not be touched');}})};
const run=text=>sql(file,text);
const count=()=>Number(run('SELECT COUNT(*) AS n FROM film_prediction_basis')[0].n);

async function seed(n,{genres=['Crime'],state='present'}={}){
 const id='film:tmdb:'+n;
 await mutateFilm(env,{id,expectedRevision:0,at:AT,film:{contractVersion:1,originalTitle:'Original '+n,externalIds:[{scheme:'tmdb',value:String(n),trusted:true}]}});
 run(`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,people_version,payload_json,updated_at) VALUES (${q(id)},1,2011,112,'A heist.',${q(JSON.stringify(genres))},1,'{}',${q(AT)})`);
 const vid=H('v'+n),hash=H('f'+n),gen='gen-'+n;
 run(`INSERT INTO film_prediction_fingerprint VALUES (${q(id)},${q(hash)},'{}',${q(H('c'+n))},${q(AT)})`);
 run(`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,created_at) VALUES (${q(id)},${q(gen)},${q(hash)},1,1,'legacy_import','generated',${q(GENERATED)},${q(AT)})`);
 run(`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(id)},${q(vid)},3.5,0.45,'medium',1,${q(H('profile'))},1,${q(GENERATED)},${q(gen)},${q(hash)},1,'{}',${q(H('payload'))},${q(AT)})`);
 if(state==='present')run(`INSERT INTO film_prediction_pointer VALUES (${q(id)},'present',${q(vid)},${q(gen)},NULL,${q(AT)})`);
 return {id,vid,gen};
}
const history=(id,field,old,at,reason='replaced')=>run(`INSERT INTO film_metadata_history (film_id,field,reason,old_value_text,write_key,at) VALUES (${q(id)},${q(field)},${q(reason)},${q(JSON.stringify(old))},${q('k'+field+at)},${q(at)})`);

const plain=await seed(1);                 // unknown interval
const stale=await seed(2);                 // genres replaced after generation
history(stale.id,'genres',['Drama'],'2026-12-01T00:00:00.000Z');
history(stale.id,'genres',['War'],'2026-12-02T00:00:00.000Z'); // the FIRST later row is the value at generation
const before=await seed(3);                // replaced BEFORE generation: no proof
history(before.id,'genres',['Drama'],'2026-10-01T00:00:00.000Z');
const reverted=await seed(4);              // changed and back again
history(reverted.id,'genres',['Crime'],'2026-12-01T00:00:00.000Z');
const moved=await seed(5);                 // revision moves between dry run and apply
const repointed=await seed(6);             // pointer moves between dry run and apply
const generated=await seed(7);             // a real generated_with version
{
 const record=(await M.readModelInputs(env,[generated.id])).get(generated.id),basis=M.persistedBasisOf(record);
 run(`INSERT INTO film_prediction_basis (film_id,version_id,role,${M.BASIS_COLUMNS.join(',')},recorded_at) VALUES (${q(generated.id)},${q(generated.vid)},'generated_with',${M.BASIS_COLUMNS.map(c=>q(basis[c])).join(',')},${q(AT)})`);
}

// synopsis replacements after generation: language only, a same-language rewrite, and a rewrite hidden behind a later translation
const RU='Ограбление пошло не так.',RU2='Старый моряк возвращается домой.';
const say=(film,text)=>run(`UPDATE film_metadata SET synopsis=${q(text)} WHERE film_id=${q(film.id)}`);
const translated=await seed(8),rewritten=await seed(9),both=await seed(10);
say(translated,RU);history(translated.id,'synopsis','A heist.','2026-12-09T00:00:00.000Z');
say(rewritten,'A sailor returns home.');history(rewritten.id,'synopsis','A heist.','2026-12-09T00:00:00.000Z');
say(both,RU2);history(both.id,'synopsis','A heist.','2026-12-09T00:00:00.000Z');history(both.id,'synopsis',RU,'2026-12-10T00:00:00.000Z');

// ---- dry run: SELECT only ----
const dirty=count();
const plan=await P.dryRun(env,{now:()=>AT});
assert.equal(count(),dirty,'the dry run writes nothing');
assert.throws(()=>P.readOnlyEnv(env).DB.prepare('DELETE FROM film'),/write_refused/);
assert.equal(plan.counts.films,10);
assert.equal(plan.counts.owners,20);
assert.equal(plan.counts.alreadyGenerated,1);
assert.equal(plan.counts.ownersWithoutGeneratedAt,0);
assert.equal(typeof plan.unknownFactsByField,'object');
assert.equal(plan.counts.planned,19,JSON.stringify([plan.counts,plan.unprovenReasons]));
assert.equal(plan.counts.provenStaleFilms,3);
assert.equal(plan.counts.synopsisLanguageOnlyFilms,1);
assert.deepEqual(plan.provenStaleByField,{genres:2,synopsis:4});
const staleItem=plan.owners.find(o=>o.filmId===stale.id&&o.kind==='version');
assert.equal(staleItem.basis.genres_digest,valueDigest(['Drama']));
assert.deepEqual(staleItem.provenStale,['genres']);
assert.equal(P.planDigest(plan),plan.digest);

// ---- apply: bound to the plan, compare-and-set ----
await assert.rejects(P.applyPlan(env,plan,{digest:H('other')}),{code:'plan_digest_mismatch'});
await assert.rejects(P.applyPlan(env,{...plan,owners:plan.owners.slice(1)},{digest:plan.digest}),{code:'plan_digest_mismatch'});
assert.equal(count(),dirty);
run(`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(moved.id)},99,${q(AT)}) ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1`);
run(`UPDATE film_prediction_pointer SET state='conflict',version_id=NULL,current_fingerprint_generation_id=NULL,reason='test' WHERE film_id=${q(repointed.id)}`);
const bounded=await P.applyPlan(env,plan,{digest:plan.digest,maxWrites:2,now:()=>AT});
assert.equal(bounded.written,2);
assert.equal(count(),dirty+2);
const applied=await P.applyPlan(env,plan,{digest:plan.digest,now:()=>AT});
assert.equal(applied.written,19-4-2,JSON.stringify(applied));
assert.equal(applied.notWritten,6);
assert.deepEqual(applied.notWrittenByReason,{already_has_basis:2,film_revision_moved:2,pointer_moved:2});
assert.equal(count(),dirty+15);
assert.equal((await P.applyPlan(env,plan,{digest:plan.digest})).written,0,'a replay writes nothing');
for(const film of [moved,repointed])assert.equal(run(`SELECT COUNT(*) AS n FROM film_prediction_basis WHERE film_id=${q(film.id)}`)[0].n,0);
assert.deepEqual(run(`SELECT DISTINCT role,basis_status FROM film_prediction_basis WHERE role<>'generated_with'`),[{role:'observed_baseline',basis_status:'observed_unproven_interval'}]);
assert.equal(run(`SELECT COUNT(*) AS n FROM film_prediction_basis WHERE film_id=${q(generated.id)} AND version_id=${q(generated.vid)}`)[0].n,1,'generated_with is not accompanied');

// ---- what selection will see: proven staleness stays visible, everything else is `same`, a later change is detected ----
const stored=(film)=>M.basisFromRow(run(`SELECT * FROM film_prediction_basis WHERE film_id=${q(film.id)} AND version_id=${q(film.vid)}`)[0]);
const current=async film=>(await M.readModelInputs(env,[film.id])).get(film.id);
assert.deepEqual(M.compareBasis(stored(stale),await current(stale)).changed,['genres']);
for(const film of [plain,before,reverted])assert.equal(M.compareBasis(stored(film),await current(film)).status,'same');
run(`UPDATE film_metadata SET year=2012 WHERE film_id=${q(plain.id)}`);
assert.deepEqual(M.compareBasis(stored(plain),await current(plain)).changed,['year']);

for(const film of [translated])assert.equal(M.compareBasis(stored(film),await current(film)).status,'same');
for(const film of [rewritten,both])assert.deepEqual(M.compareBasis(stored(film),await current(film)).changed,['synopsis']);
// ---- a second dry run covers only what is still missing ----
const reads=[];
const spy=(readEnv,ids)=>{reads.push(ids);return M.readModelInputs(readEnv,ids);};
const again=await P.dryRun(env,{now:()=>AT,read:spy});
assert.deepEqual(reads,[[moved.id]],'model inputs are read only for Films with an owner without a basis');
// sparse pending Films across many owner pages are read in one batch, and the plan is the same
reads.length=0;
const paged=await P.dryRun(env,{now:()=>AT,read:spy,pageFilms:2});
assert.deepEqual(reads,[[moved.id]]);
assert.deepEqual([paged.digest,paged.counts],[again.digest,again.counts]);
reads.length=0;
assert.equal(again.counts.planned,2,'the moved Film');
assert.equal(again.counts.alreadyBaseline,15);

// ---- the same rule in the later comparison: a language switch after the baseline is not a change, a rewrite in that language is ----
const later=await seed(11);
{
 const record=await current(later),basis=M.persistedBasisOf(record);
 say(later,RU);history(later.id,'synopsis','A heist.','2026-12-26T00:00:00.000Z');
 assert.deepEqual(M.compareBasis(basis,await current(later)).changed,['synopsis']);
 assert.equal((await M.compareBasisProof(env,later.id,basis,await current(later))).status,'same');
 say(later,RU2);history(later.id,'synopsis',RU,'2026-12-27T00:00:00.000Z');
 assert.equal((await M.compareBasisProof(env,later.id,basis,await current(later))).status,'changed','a rewrite in the new language is material');
}

// ---- CLI ----
const out=[];
const stdout={write:text=>out.push(text)},quiet={write(){}};
assert.equal(await P.main([],{stdout,envFactory(){throw new Error('inert');}}),0);
assert.equal(JSON.parse(out.at(-1)).inert,true);
const planFile=path.join(root,'plan.json');
const envFactory=()=>({env,stats:{}});
await P.main(['--dry-run','--target','iptv','--plan',planFile],{stdout,stderr:quiet,envFactory});
const digest=JSON.parse(out.at(-1)).digest;
await assert.rejects(P.main(['--apply','--target','iptv','--plan',planFile,'--plan-digest',digest],{stdout,envFactory}),{code:'confirm_required'});
await P.main(['--apply','--target','iptv','--confirm','baseline-write','--plan',planFile,'--plan-digest',digest],{stdout,stderr:quiet,envFactory});
assert.equal(JSON.parse(out.at(-1)).written,4);
assert.ok(!fs.readFileSync('build.mjs','utf8').includes('prediction-baseline-production'));
console.log('prediction-baseline-operator: ok');
