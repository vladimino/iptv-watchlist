// AIR-807 / ADR 0241 slice S2 (DORMANT): the unified admission commit and the cross-scheme reservation (src/film-admission-unified.js), on the real migrations (a sqlite D1 stand-in), the real fenced canonical batch,
// receipts, operation-key protocol and evidence ledger. Offline: no Worker, network, R2 or production, and nothing here calls the module from a live path.
// Covered: both orders (LID-first with the pair known, TMDB-first with an upgrade), simultaneous attempts, a failure after the reservation, a lost reply, a late writer, an expired attempt, an existing owner of any id spelling,
// split owners, a second trusted value, untrusted / conflicting / retired / vetoed holders, redirects, input that must never mint, an old writer that moved the revision, replay with one owner / two claims / two receipts,
// per-film isolation and the systemic stop, and (by forged plans) that the commit ASSERTIONS run in SQL and not only in the planner.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {planIdentityEvidence} from '../src/identity-evidence.js';
import {RATED_ADMISSION_ORIGIN} from '../src/canonical-rated-admission-producer.js';
import {SYSTEMIC,UNIFIED_ADMISSION_ORIGIN,admissionKeysOf,admitUnified,admitUnifiedEach,commitUnifiedAdmission,planUnifiedAdmission,resolveOwners,verifiedPair} from '../src/film-admission-unified.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-admission-unified-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;";
const STAMP='2026-11-25T10:00:00.000Z';
let copies=0;
const fresh=(mode='d1',options)=>{
 const file=path.join(root,'u-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);
 if(mode==='closed')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1");
 if(mode==='d1')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");
 const db=d1Standin(file,options);
 return {file,db,env:{DB:db}};
};
// The attempt window of a receipt is two minutes from the injected clock, and every batch also asserts the owned attempt against the clock of the database: the tests use the real time.
const now=()=>new Date().toISOString();
const sha=c=>c.repeat(64);
const code=expected=>error=>{assert.equal(error.code,expected,String(error?.stack||error));return true;};
const pairOf=({lid='Ab1',tmdb='603',digest=sha('e'),title='The Matrix',year=1999,kind='page_check'}={})=>({lid,tmdb,kind,proofDigest:digest,title,year});
const evidenceOf=async({lid='Ab1',tmdb='603',digest=sha('e')}={})=>planIdentityEvidence({subject:{kind:'letterboxd_lid',value:lid},relation:'same_work',object:{kind:'tmdb_movie',value:tmdb},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:digest,sourceRef:'check:'+lid,observedAt:'2026-11-25T11:59:00.000Z'});
const films=file=>rows(file,'SELECT id FROM film ORDER BY id').map(row=>row.id);
const claims=file=>rows(file,'SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id ORDER BY film_id,scheme,value');
const receipts=file=>rows(file,'SELECT request_id,state,operation_key,target_id,error_class FROM canonical_write_receipt ORDER BY created_at,request_id');
const revision=(file,id)=>Number(rows(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='"+id+"'")[0]?.revision??0);
const snapshot=file=>JSON.stringify([films(file),claims(file),receipts(file),rows(file,'SELECT * FROM film_rated_admission'),rows(file,'SELECT film_id,kind,value FROM film_alias'),rows(file,'SELECT evidence_key FROM film_identity_evidence'),rows(file,'SELECT kind,id,revision FROM canonical_revision ORDER BY kind,id')]);
const seedFilm=(file,id,ids=[],{identity=null}={})=>sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+id+"',1,"+(identity?"'"+identity+"'":'NULL')+",'Seed','"+STAMP+"');"+ids.map(([scheme,value,trusted=1,conflicting=0])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+id+"','"+scheme+"','"+value+"',"+trusted+","+conflicting+",'{}');").join(''));
const unchanged=(f,before,message)=>assert.equal(snapshot(f.file),before,message);
const commitStatement=statements=>statements.some(item=>/^\s*INSERT INTO film \(/i.test(item.text));
const FID='film:tmdb:603';

// ===== 1. pure: keys in the total order, the proof of a verified pair =====
{
 assert.deepEqual(admissionKeysOf({lid:'Ab1',tmdb:'603'}),['admission:lid:Ab1','admission:tmdb:603'],'ascending key order: lid before tmdb');
 assert.deepEqual(admissionKeysOf({tmdb:'603'}),['admission:tmdb:603']);
 assert.deepEqual(admissionKeysOf({lid:'Ab1',tmdb:'603'}),admissionKeysOf({tmdb:'603',lid:'Ab1'}));
 for(const bad of [{},{lid:'bad id'},{tmdb:'0'},{tmdb:'tmdb_603'},{tmdb:'6x'}])assert.throws(()=>admissionKeysOf(bad),code('film_person_invalid'),JSON.stringify(bad));
 assert.equal(UNIFIED_ADMISSION_ORIGIN,RATED_ADMISSION_ORIGIN,'one origin for both schemes (ADR 0241 decision 7)');
 assert.equal(verifiedPair(pairOf()).ok,true);
 for(const [over,reason] of [[{kind:'inferred_import'},'proof_kind_not_allowed'],[{kind:'title_year'},'proof_kind_not_allowed'],[{digest:'abc'},'proof_digest_missing'],[{tmdb:'tmdb_tv603'},'invalid_tmdb'],[{tmdb:'0'},'invalid_tmdb'],[{lid:'tmdb_603'},'invalid_lid'],[{lid:'bad id'},'invalid_lid']])
  assert.deepEqual([verifiedPair(pairOf(over)).ok,verifiedPair(pairOf(over)).reason],[false,reason],JSON.stringify(over));
 assert.equal(verifiedPair(null).ok,false);
 assert.equal(SYSTEMIC.has('letterboxd_admission_closed'),true);
}

// ===== 2. refusal before any effect under r2 and closed =====
for(const mode of ['r2','closed']){
 const f=fresh(mode);const before=snapshot(f.file);
 await assert.rejects(()=>admitUnified(f.env,{pair:pairOf(),now}),code('letterboxd_admission_closed'));
 await assert.rejects(()=>admitUnified(f.env,{tmdb:'603',acquire:async()=>({ok:false,reason:'x'}),now}),code('letterboxd_admission_closed'));
 unchanged(f,before,'no effect under '+mode);
}

// ===== 3. LID-first with the pair known: mint, both claims, proof digest, admission row, alias, evidence, ONE batch, both receipts applied =====
{
 const f=fresh();
 const out=await admitUnified(f.env,{pair:pairOf(),evidence:await evidenceOf(),now});
 assert.deepEqual([out.outcome,out.id,out.terminal,out.added],['admitted',FID,true,['tmdb','letterboxd']],JSON.stringify(out));
 assert.deepEqual(films(f.file),[FID]);
 assert.deepEqual(claims(f.file).map(row=>[row.scheme,row.value,row.trusted,row.conflicting]),[['letterboxd','Ab1',1,0],['tmdb','603',1,0]]);
 for(const row of rows(f.file,'SELECT provenance_json FROM film_external_id'))assert.equal(row.provenance_json.includes(sha('e')),true,'the exact proof digest is recorded on each claim');
 assert.deepEqual(rows(f.file,'SELECT film_id,tmdb,source_code,archive_sha256,receipt_key FROM film_rated_admission'),[{film_id:FID,tmdb:'603',source_code:'Ab1',archive_sha256:sha('e'),receipt_key:'d1'}]);
 assert.deepEqual(rows(f.file,'SELECT kind,value FROM film_alias'),[{kind:'letterboxd_short_code',value:'Ab1'}]);
 assert.equal(rows(f.file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,1,'the evidence row commits in the same batch');
 assert.equal(revision(f.file,FID),1,'one batch: one revision bump');
 const list=receipts(f.file);
 assert.deepEqual(list.map(row=>[row.operation_key,row.state,row.target_id]),[['admission:lid:Ab1','applied',FID],['admission:tmdb:603','applied',FID]],'both keys, one origin, both applied in the same batch');
 assert.equal(rows(f.file,'SELECT COUNT(DISTINCT origin) AS n FROM canonical_write_receipt')[0].n,1);
 // replay: the same pair again is present and writes nothing; a different title is still present (keep-first)
 const before=snapshot(f.file);
 const again=await admitUnified(f.env,{pair:pairOf(),evidence:await evidenceOf(),now});
 assert.deepEqual([again.outcome,again.id],['present',FID]);
 assert.equal((await admitUnified(f.env,{pair:pairOf({title:'Other title'}),now})).outcome,'present');
 unchanged(f,before,'replay: one owner, two claims, two receipts, nothing new');
}

// ===== 4. existing owners of any id spelling: reuse, add only the verified claim, never mint =====
{
 // (a) a historical Film with a non-literal id holds the movie id only: the lid claim is added to IT
 const f=fresh();seedFilm(f.file,'film:slug-matrix',[['tmdb','603']],{identity:'tmdb:603'});
 const plan=await planUnifiedAdmission(f.env,{tmdb:'603',lid:'Ab1'});
 assert.deepEqual([plan.outcome,plan.id,plan.add],['attach','film:slug-matrix',['letterboxd']]);
 const out=await admitUnified(f.env,{pair:pairOf(),now});
 assert.deepEqual([out.outcome,out.id,out.added],['attached','film:slug-matrix',['letterboxd']],JSON.stringify(out));
 assert.deepEqual(films(f.file),['film:slug-matrix'],'no second Film');
 assert.deepEqual(claims(f.file).map(row=>row.film_id+'|'+row.scheme+'|'+row.value),['film:slug-matrix|letterboxd|Ab1','film:slug-matrix|tmdb|603']);
 // (b) the owner is found by the LID claim although it does not hold the movie id (the one-sided owner lookup of today)
 const g=fresh();seedFilm(g.file,'film:Ab1',[['letterboxd','Ab1']]);
 const out2=await admitUnified(g.env,{pair:pairOf(),now});
 assert.deepEqual([out2.outcome,out2.id,out2.added],['attached','film:Ab1',['tmdb']],JSON.stringify(out2));
 assert.deepEqual(films(g.file),['film:Ab1']);
 // (c) an existing Film with a missing second claim does not block the plan and is never given a claim without a proof
 const h=fresh();seedFilm(h.file,'film:slug-x',[['tmdb','603']]);
 const tmdbOnly=await planUnifiedAdmission(h.env,{tmdb:'603'});
 assert.deepEqual([tmdbOnly.outcome,tmdbOnly.id],['present','film:slug-x'],'a movie-id-only plan writes nothing and does not invent the lid');
 assert.deepEqual(claims(h.file).map(row=>row.scheme),['tmdb']);
}

// ===== 5. refusals: split owners, a second trusted value, untrusted / conflicting / retired / vetoed holders, a lid-only Film: nothing is written and nothing is minted =====
{
 const cases=[
  ['split owners',f=>{seedFilm(f.file,'film:a',[['tmdb','603']]);seedFilm(f.file,'film:b',[['letterboxd','Ab1']]);},'split_owners'],
  ['second trusted lid on the owner',f=>seedFilm(f.file,'film:a',[['tmdb','603'],['letterboxd','Other']]),'second_trusted_value'],
  ['second trusted movie id on the lid owner',f=>seedFilm(f.file,'film:a',[['letterboxd','Ab1'],['tmdb','999']]),'second_trusted_value'],
  ['untrusted movie claim',f=>seedFilm(f.file,'film:a',[['tmdb','603',0,0]]),'claim_held_untrusted_or_conflicting'],
  ['conflicting movie claim',f=>seedFilm(f.file,'film:a',[['tmdb','603',1,1]]),'claim_held_untrusted_or_conflicting'],
  ['untrusted lid claim beside a trusted owner',f=>{seedFilm(f.file,'film:a',[['tmdb','603']]);seedFilm(f.file,'film:c',[['letterboxd','Ab1',0,0]]);},'claim_held_untrusted_or_conflicting'],
  ['retired movie id',f=>{seedFilm(f.file,'film:a',[['tmdb','603']]);sqlite(f.file,"INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:a','retire','Ab1','603','77','{}','{\"by\":\"owner\",\"at\":\""+STAMP+"\",\"source\":\"t\"}','owner_request','{}','"+STAMP+"')");},'tmdb_retired'],
  ['ledger refutation',f=>sqlite(f.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('1')+"','film:x','letterboxd_lid','Ab1','same_work','tmdb_movie','603','refutes','owner_action','owner_statement','"+sha('2')+"','owner','"+STAMP+"','live','req1','"+STAMP+"')"),'ledger_refuted'],
  ['a mismatching canonical identity',f=>seedFilm(f.file,'film:a',[['tmdb','603']],{identity:'tmdb:604'}),'canonical_identity_mismatch'],
 ];
 for(const [name,setup,reason] of cases){
  const f=fresh();setup(f);const before=snapshot(f.file);
  const plan=await planUnifiedAdmission(f.env,{tmdb:'603',lid:'Ab1'});
  assert.deepEqual([plan.outcome,plan.reason],['conflict',reason],name+' '+JSON.stringify(plan));
  const out=await admitUnified(f.env,{pair:pairOf(),now});
  assert.deepEqual([out.outcome,out.reason,out.terminal],['conflict',reason,true],name+' '+JSON.stringify(out));
  unchanged(f,before,name+': nothing written, no receipt, no Film minted');
 }
 // an unresolved ledger (restricts, no page check) is "not proved": never a mint, never an owner conflict
 const f=fresh();sqlite(f.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('3')+"','film:x','letterboxd_lid','Ab1','same_work','tmdb_movie','603','restricts','letterboxd_export_import','title_year_search','"+sha('4')+"','x','"+STAMP+"','live','req2','"+STAMP+"')");
 const before=snapshot(f.file);
 const out=await admitUnified(f.env,{pair:pairOf(),now});
 assert.deepEqual([out.outcome,out.reason],['refused','not_proved'],JSON.stringify(out));
 unchanged(f,before,'not proved never mints');
 // the dormant lid-only Film
 const g=fresh();seedFilm(g.file,'film:lb:Ab1',[['letterboxd','Ab1']]);
 sqlite(g.file,"INSERT INTO film_lid_admission (lid,film_id,route,admitted_at,receipt_key,proof_version,final_url,slug,canonical_path,shortlink,type_marker,id_block_outcome,completeness_outcome,title,year,proof_digest,checked_at,redirect_status,page_status) VALUES ('Ab1','film:lb:Ab1','ratings_diary','"+STAMP+"','admission:lid:Ab1',1,'https://letterboxd.com/film/x/','x','/film/x/','Ab1','film',  'absent','complete','X',2000,'"+sha('9')+"','"+STAMP+"',301,200)");
 const beforeG=snapshot(g.file);
 const lidOnly=await admitUnified(g.env,{pair:pairOf(),now});
 assert.deepEqual([lidOnly.outcome,lidOnly.reason],['conflict','lid_only_present']);
 unchanged(g,beforeG,'a lid-only Film is never attached or duplicated');
 // the admission row keep-first: the lid code is already admitted for another Film, or the owner is admitted under another code
 const h=fresh();seedFilm(h.file,'film:o',[['tmdb','900']]);
 sqlite(h.file,"INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:o','900','Ab1','"+sha('7')+"','x',2000,'d1','tmdb_900','"+STAMP+"','q','"+STAMP+"')");
 const other=await planUnifiedAdmission(h.env,{tmdb:'603',lid:'Ab1'});
 assert.deepEqual([other.outcome,other.reason],['conflict','code_on_other_film']);
 const k=fresh();seedFilm(k.file,'film:o',[['tmdb','603']]);
 sqlite(k.file,"INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:o','603','Zz9','"+sha('7')+"','x',2000,'d1','tmdb_603','"+STAMP+"','q','"+STAMP+"')");
 const code2=await planUnifiedAdmission(k.env,{tmdb:'603',lid:'Ab1'});
 assert.deepEqual([code2.outcome,code2.reason],['conflict','other_code_on_film']);
}

// ===== 6. redirects =====
{
 // the movie claim sits on a Film that was merged away: the owner is the Film it redirects to, and the lid is added there
 const f=fresh();seedFilm(f.file,'film:old',[['tmdb','603']]);seedFilm(f.file,'film:new');
 sqlite(f.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:new','"+STAMP+"')");
 const plan=await planUnifiedAdmission(f.env,{tmdb:'603',lid:'Ab1'});
 assert.deepEqual([plan.outcome,plan.id,plan.chains],['attach','film:new',[['film:old','film:new']]],JSON.stringify(plan));
 // minting over a redirect source would resurrect a merged-away Film
 const g=fresh();seedFilm(g.file,FID);seedFilm(g.file,'film:new');
 sqlite(g.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('"+FID+"','film:new','"+STAMP+"')");
 const before=snapshot(g.file);
 const out=await admitUnified(g.env,{pair:pairOf(),now});
 assert.deepEqual([out.outcome,out.terminal],['redirect',false],JSON.stringify(out));
 unchanged(g,before,'a redirect never mints and is retried later');
}

// ===== 7. input that must never mint =====
{
 const f=fresh();const before=snapshot(f.file);
 for(const over of [{kind:'inferred_import'},{digest:'nope'},{tmdb:'tmdb_tv603'},{lid:'bad id'}]){
  const out=await admitUnified(f.env,{pair:pairOf(over),now});
  assert.equal(out.outcome,'refused',JSON.stringify([over,out]));
 }
 // TMDB-first: a temporary failure, an unreadable answer, a refusal and a conflicting proof are never an absence and never a Film
 for(const answer of [{ok:false,reason:'timeout'},{ok:false,reason:'refused'},{ok:false,reason:'challenge'},null,{ok:true,pair:{lid:'Ab1',kind:'title_year',proofDigest:sha('e')}},{ok:true,pair:{lid:'Ab1',kind:'page_check'}}]){
  const out=await admitUnified(f.env,{tmdb:'603',acquire:async()=>answer,now});
  assert.equal(films(f.file).length,0,JSON.stringify(answer)+' creates no Film');
  assert.ok(['source_unavailable','conflict'].includes(out.outcome),JSON.stringify([answer,out]));
 }
 assert.equal(claims(f.file).length,0);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,0);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='pending'")[0].n,0,'every hold is released: no key stays reserved after a failed acquire');
 void before;
}

// ===== 8. TMDB-first: hold the movie key, learn the lid, release, reserve lid then tmdb in order, one commit =====
{
 const f=fresh();
 let seen=null,asked=0;
 const out=await admitUnified(f.env,{tmdb:'603',now,acquire:async()=>{
  asked++;
  seen=rows(f.file,"SELECT operation_key,state FROM canonical_write_receipt").map(row=>row.operation_key+':'+row.state);
  return {ok:true,pair:{lid:'Ab1',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999},evidence:await evidenceOf()};
 }});
 assert.deepEqual(seen,['admission:tmdb:603:pending'],'while the lid is being learned only the held key is reserved');
 assert.deepEqual([out.outcome,out.id,out.upgraded,asked],['admitted',FID,true,1],JSON.stringify(out));
 const list=receipts(f.file);
 assert.deepEqual(list.map(row=>row.operation_key+':'+row.state).sort(),['admission:lid:Ab1:applied','admission:tmdb:603:abandoned','admission:tmdb:603:applied'],'the held key was released, then lid and tmdb were reserved in order and both applied');
 assert.equal(list.find(row=>row.state==='abandoned').error_class,'admission_released');
 assert.deepEqual(films(f.file),[FID]);
 assert.equal(claims(f.file).length,2);
 assert.equal(revision(f.file,FID),1);
 // once the pair is known no external work repeats: the owner holds the lid, so another TMDB-first attempt answers from D1
 let again=0;
 const second=await admitUnified(f.env,{tmdb:'603',now,acquire:async()=>{again++;return {ok:false,reason:'must_not_run'};}});
 assert.deepEqual([second.outcome,second.fromD1,again],['present',true,0]);
}

// ===== 9. simultaneous: a LID-first attempt arrives while the TMDB-first attempt holds the movie key =====
{
 const f=fresh();
 let racer=null;
 const out=await admitUnified(f.env,{tmdb:'603',now,acquire:async()=>{
  racer=await admitUnified(f.env,{pair:pairOf(),now});
  return {ok:true,pair:{lid:'Ab1',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999}};
 }});
 assert.deepEqual([racer.outcome,racer.key,racer.terminal],['wait','admission:tmdb:603',false],'the second source is in_flight for the held key and makes no write: '+JSON.stringify(racer));
 assert.equal(out.outcome,'admitted',JSON.stringify(out));
 assert.deepEqual(films(f.file),[FID]);
 assert.equal(claims(f.file).length,2);
 const states=receipts(f.file).map(row=>row.operation_key+':'+row.state).sort();
 assert.deepEqual(states.filter(item=>item.endsWith(':applied')).sort(),['admission:lid:Ab1:applied','admission:tmdb:603:applied']);
 assert.equal(states.some(item=>item.endsWith(':pending')),false,'nothing is left reserved');
 // and the loser, retried, is the existing owner
 assert.equal((await admitUnified(f.env,{pair:pairOf(),now})).outcome,'present');
 // two LID-first attempts started together: exactly one commits, the other is wait or present, one Film
 const g=fresh();
 const [a,b]=await Promise.all([admitUnified(g.env,{pair:pairOf(),now}),admitUnified(g.env,{pair:pairOf(),now})]);
 assert.ok([a.outcome,b.outcome].includes('admitted'),JSON.stringify([a,b]));
 assert.ok([a.outcome,b.outcome].every(item=>['admitted','present','wait','deferred'].includes(item)),JSON.stringify([a,b]));
 assert.deepEqual(films(g.file),[FID]);
 assert.equal(claims(g.file).length,2);
}

// ===== 10. a failure after the reservation, a lost reply, an expired attempt, a late writer, an old writer =====
{
 // crash after both keys are reserved: the batch never reaches the database, the receipts are not applied and a later attempt abandons them and commits
 let armed=true;
 const f=fresh('d1',{onBatch:async statements=>{if(armed&&commitStatement(statements)){armed=false;throw new Error('worker died before the commit');}}});
 await assert.rejects(()=>admitUnified(f.env,{pair:pairOf(),now}),code('film_person_unavailable'));
 assert.deepEqual(films(f.file),[],'nothing committed');
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,0);
 const healed=await admitUnified(f.env,{pair:pairOf(),now});
 assert.equal(healed.outcome,'admitted',JSON.stringify(healed));
 assert.deepEqual(films(f.file),[FID]);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,2);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='abandoned' AND error_class='superseded_by_retry'")[0].n>=1,true,'the unresolved attempts of the crash were superseded by the protocol');
 // a lost reply: the batch committed, the answer was lost; the retry is the existing owner and writes nothing
 const g=fresh();
 const real=g.db.batch.bind(g.db);
 let lost=true;
 g.db.batch=async statements=>{const out=await real(statements);if(lost&&commitStatement(statements)){lost=false;throw new Error('connection lost after commit');}return out;};
 await assert.rejects(()=>admitUnified(g.env,{pair:pairOf(),now}),code('film_person_unavailable'));
 assert.deepEqual(films(g.file),[FID],'the batch did commit');
 const before=snapshot(g.file);
 const retry=await admitUnified(g.env,{pair:pairOf(),now});
 assert.deepEqual([retry.outcome,retry.id],['present',FID]);
 unchanged(g,before,'the lost reply is reconciled from current state: no second write');
 // an attempt that expired between the reservation and the commit: a competitor abandoned it, so its tail cannot land and the WHOLE batch rolls back; the next reservation commits
 let abandoned=false;
 const h=fresh('d1',{});
 h.env.DB=d1Standin(h.file,{onBatch:async statements=>{
  if(!abandoned&&commitStatement(statements)){
   abandoned=true;
   sqlite(h.file,"UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,updated_at='"+STAMP+"',settled_at='"+STAMP+"' WHERE operation_key='admission:lid:Ab1' AND state='pending'");
  }else if(abandoned&&commitStatement(statements))assert.equal(films(h.file).length,0,'the stale attempt left no Film, claim or admission row behind');
 }});
 const expired=await admitUnified(h.env,{pair:pairOf(),now});
 assert.equal(abandoned,true);
 assert.equal(expired.outcome,'admitted',JSON.stringify(expired));
 assert.deepEqual(films(h.file),[FID]);
 // a late writer: another writer creates the Film and the movie claim between the plan and the commit; the stale plan fails its owner and revision assertions, the retry is the attach outcome
 let late=false;
 const k=fresh('d1',{});
 k.env.DB=d1Standin(k.file,{onBatch:async statements=>{
  if(!late&&commitStatement(statements)){late=true;seedFilm(k.file,FID,[['tmdb','603']],{identity:'tmdb:603'});sqlite(k.file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+FID+"',1,'"+STAMP+"')");}
 }});
 const lateOut=await admitUnified(k.env,{pair:pairOf(),now});
 assert.equal(late,true);
 assert.deepEqual([lateOut.outcome,lateOut.id,lateOut.added],['attached',FID,['letterboxd']],JSON.stringify(lateOut));
 assert.deepEqual(films(k.file),[FID],'one Film');
 assert.equal(claims(k.file).filter(row=>row.scheme==='tmdb').length,1,'the movie id was not claimed twice');
 // an old writer that moved the revision of the target after the plan: the CAS rolls the whole batch back, nothing partial, and the retry re-plans
 let moved=false;
 const m=fresh('d1',{});
 m.env.DB=d1Standin(m.file,{onBatch:async statements=>{
  if(!moved&&commitStatement(statements)){moved=true;sqlite(m.file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+FID+"',5,'"+STAMP+"')");}
  else if(moved&&commitStatement(statements))assert.deepEqual([films(m.file).length,claims(m.file).length],[0,0],'the batch that lost the CAS wrote nothing');
 }});
 const movedOut=await admitUnified(m.env,{pair:pairOf(),now});
 assert.equal(moved,true);
 assert.equal(movedOut.outcome,'admitted',JSON.stringify(movedOut));
 assert.equal(revision(m.file,FID),6);
}

// ===== 11. the commit ASSERTIONS run in SQL: a forged or stale plan against contradicting state fails the batch whole =====
{
 const proof=verifiedPair(pairOf()).proof;
 const T='2026-12-01T10:00:00.000Z';
 const reserve=(f,target,revision,{lid=true,tmdb=true,lidUntil='2999-01-01T00:00:00.000Z'}={})=>{
  const generation=rows(f.file,'SELECT generation FROM film_person_authority')[0].generation;
  const make=(key,id,until='2999-01-01T00:00:00.000Z')=>sqlite(f.file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES ('"+id+"','film_admission','"+UNIFIED_ADMISSION_ORIGIN+"','film','"+target+"','"+sha('c')+"',"+revision+","+generation+",'pending',1,'"+until+"','"+T+"','"+T+"','"+key+"')");
  if(lid)make('admission:lid:Ab1','forged-lid',lidUntil);
  if(tmdb)make('admission:tmdb:603','forged-tmdb');
  return [{requestId:'forged-lid',attempt:1,now:T,target:{kind:'film',id:target},operationKey:'admission:lid:Ab1'},{requestId:'forged-tmdb',attempt:1,now:T,target:{kind:'film',id:target},operationKey:'admission:tmdb:603'}];
 };
 const plan=(over={})=>({outcome:'mint',tmdb:'603',lid:'Ab1',id:FID,exists:false,revision:0,holders:{tmdb:null,letterboxd:null},chains:[],add:['tmdb','letterboxd'],ledger:true,lidTable:true,...over});
 const attempts=[
  ['split owners (forged: no holders)',f=>{seedFilm(f.file,'film:a',[['tmdb','603']]);seedFilm(f.file,'film:b',[['letterboxd','Ab1']]);},plan()],
  ['a movie claim that appeared',f=>seedFilm(f.file,'film:a',[['tmdb','603']]),plan()],
  ['an untrusted claim that appeared',f=>seedFilm(f.file,'film:a',[['letterboxd','Ab1',0,0]]),plan()],
  ['second trusted lid on the target',f=>seedFilm(f.file,FID,[['letterboxd','Other']]),plan({exists:true,holders:{tmdb:null,letterboxd:null},add:['tmdb','letterboxd']})],
  ['second trusted movie id on the target',f=>seedFilm(f.file,FID,[['tmdb','999']]),plan({exists:true})],
  ['a different canonical identity',f=>seedFilm(f.file,FID,[],{identity:'tmdb:604'}),plan({exists:true})],
  ['the movie id was retired',f=>sqlite(f.file,"INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:z','retire','Ab1','603','77','{}','{\"by\":\"owner\",\"at\":\""+STAMP+"\",\"source\":\"t\"}','owner_request','{}','"+STAMP+"')"),plan()],
  ['a ledger refutation',f=>sqlite(f.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('1')+"','film:x','letterboxd_lid','Ab1','same_work','tmdb_movie','603','refutes','owner_action','owner_statement','"+sha('2')+"','owner','"+STAMP+"','live','req1','"+STAMP+"')"),plan()],
  ['a lid-only Film',f=>{seedFilm(f.file,'film:lb:Ab1');sqlite(f.file,"INSERT INTO film_lid_admission (lid,film_id,route,admitted_at,receipt_key,proof_version,final_url,slug,canonical_path,shortlink,type_marker,id_block_outcome,completeness_outcome,title,year,proof_digest,checked_at,redirect_status,page_status) VALUES ('Ab1','film:lb:Ab1','ratings_diary','"+STAMP+"','admission:lid:Ab1',1,'https://letterboxd.com/film/x/','x','/film/x/','Ab1','film',  'absent','complete','X',2000,'"+sha('9')+"','"+STAMP+"',301,200)");},plan()],
  ['the code admitted for another Film',f=>{seedFilm(f.file,'film:o');sqlite(f.file,"INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:o','900','Ab1','"+sha('7')+"','x',2000,'d1','tmdb_900','"+STAMP+"','q','"+STAMP+"')");},plan()],
  ['the target is a redirect source',f=>{seedFilm(f.file,FID);seedFilm(f.file,'film:new');sqlite(f.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('"+FID+"','film:new','"+STAMP+"')");},plan({exists:true})],
  ['a redirect chain that changed',f=>seedFilm(f.file,'film:a',[['tmdb','603']]),plan({holders:{tmdb:'film:a',letterboxd:null},id:'film:b',chains:[['film:a','film:b']],add:['letterboxd']})],
  ['a stale revision',f=>sqlite(f.file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+FID+"',3,'"+STAMP+"')"),plan()],
 ];
 for(const [name,setup,forged] of attempts){
  const f=fresh();setup(f);
  const marks=reserve(f,forged.id,forged.revision);
  const before=snapshot(f.file);
  await assert.rejects(()=>commitUnifiedAdmission(f.env,{plan:forged,proof,at:T,requestId:'forged-tmdb',marks,boundDeadline:true}),error=>{assert.ok(['film_person_precondition','film_person_revision_conflict','identity_collision','film_person_reference'].includes(error.code),name+': '+error.code);return true;},name);
  unchanged(f,before,name+': the batch failed whole');
 }
 // an owned attempt that is no longer this request's pending attempt fails the batch (one of the two receipts abandoned)
 for(const dead of ['forged-lid','forged-tmdb']){
  const f=fresh();const marks=reserve(f,FID,0);
  sqlite(f.file,"UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,updated_at='"+STAMP+"',settled_at='"+STAMP+"' WHERE request_id='"+dead+"'");
  const before=snapshot(f.file);
  await assert.rejects(()=>commitUnifiedAdmission(f.env,{plan:plan(),proof,at:T,requestId:'forged-tmdb',marks,boundDeadline:true}),code('film_person_precondition'),dead);
  unchanged(f,before,dead+' abandoned: nothing landed');
 }
 // an attempt past its window fails against the DATABASE clock
 {
  const f=fresh();const marks=reserve(f,FID,0,{lidUntil:'2001-01-01T00:00:00.000Z'});
  const before=snapshot(f.file);
  await assert.rejects(()=>commitUnifiedAdmission(f.env,{plan:plan(),proof,at:T,requestId:'forged-tmdb',marks}),code('film_person_precondition'));
  unchanged(f,before,'an expired attempt cannot land');
 }
 // a receipt that is not owned (no such receipt) fails the batch
 {
  const f=fresh();const marks=[{requestId:'nobody',attempt:1,now:T,target:{kind:'film',id:FID},operationKey:'admission:lid:Ab1'}];
  const before=snapshot(f.file);
  await assert.rejects(()=>commitUnifiedAdmission(f.env,{plan:plan(),proof,at:T,requestId:'nobody',marks,boundDeadline:true}),code('film_person_precondition'));
  unchanged(f,before,'an unowned attempt cannot land');
 }
 // control: the same forged plan against clean state commits, so every refusal above came from its own assertion
 {
  const f=fresh();const marks=reserve(f,FID,0);
  const out=await commitUnifiedAdmission(f.env,{plan:plan(),proof,at:T,requestId:'forged-tmdb',marks,boundDeadline:true});
  assert.deepEqual([out.id,out.minted,out.revision],[FID,true,1]);
  assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,2,'both owned receipts applied by the one batch');
 }
 // a plan that is not a mint or attach never reaches the database
 await assert.rejects(()=>commitUnifiedAdmission(fresh().env,{plan:{outcome:'conflict'},proof,at:T,requestId:'x',marks:[]}),code('film_person_invalid'));
}

// ===== 12. per-film isolation and the systemic stop =====
{
 const f=fresh();seedFilm(f.file,'film:a',[['tmdb','700']]);seedFilm(f.file,'film:b',[['letterboxd','Q7']]);
 const items=[{pair:pairOf({lid:'Q7',tmdb:'700'})},{pair:pairOf({lid:'Good1',tmdb:'800'})},{pair:pairOf({lid:'Bad2',tmdb:'tmdb_tv9'})},{pair:pairOf({lid:'Good3',tmdb:'900'})}];
 const out=await admitUnifiedEach(f.env,items,{now});
 assert.equal(out.stopped,null);
 assert.deepEqual(out.results.map(item=>item.outcome),['conflict','admitted','refused','admitted'],'one Film\'s refusal never blocks the healthy ones: '+JSON.stringify(out));
 assert.deepEqual(films(f.file).sort(),['film:a','film:b','film:tmdb:800','film:tmdb:900']);
 // systemic: a closed marker stops the whole pass before the first effect
 const g=fresh('closed');const before=snapshot(g.file);
 const stopped=await admitUnifiedEach(g.env,items,{now});
 assert.deepEqual([stopped.results.length,stopped.stopped?.index,stopped.stopped?.code],[0,0,'letterboxd_admission_closed']);
 unchanged(g,before,'the systemic stop wrote nothing');
 await assert.rejects(()=>admitUnifiedEach(fresh().env,new Array(11).fill({pair:pairOf()}),{now}),code('film_person_bounded'));
 // resolveOwners is read-only
 const h=fresh();seedFilm(h.file,'film:x',[['tmdb','603']]);const beforeH=snapshot(h.file);
 const owners=await resolveOwners(h.env,{tmdb:'603',lid:'Ab1'});
 assert.deepEqual([owners.schemes.tmdb.holder,owners.schemes.letterboxd.holder],['film:x',null]);
 unchanged(h,beforeH,'reading owners writes nothing');
}

console.log('film-admission-unified: ok');
