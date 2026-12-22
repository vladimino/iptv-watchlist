import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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
import {evidencePropositionCondition,evidencePropositionRecorded,planIdentityEvidence} from '../src/identity-evidence.js';
import {readClaimLedgerEligibleProof,readClaimLedgerVeto} from '../src/claim-ledger-veto.js';
import {RATED_ADMISSION_ORIGIN} from '../src/canonical-rated-admission-producer.js';
import {SYSTEMIC,UNIFIED_ADMISSION_ORIGIN,admissionKeysOf,admitUnified,admitUnifiedEach,commitUnifiedAdmission,planUnifiedAdmission,resolveOwners,unifiedDigest,unifiedStatements,verifiedPair} from '../src/film-admission-unified.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-admission-unified-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
// Index maintenance runs in every Film write (AIR-877 S4 stage 1), so the owner review authority is open as in production.
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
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
 // AIR-826: D1 refuses an expression tree deeper than 100; the stand-in enforces the same limit, so no statement of the commit batch can pass here and fail in production.
 const db=d1Standin(file,{exprDepth:100,...options});
 return {file,db,env:{DB:db}};
};
// The attempt window of a receipt is two minutes from the injected clock, and every batch also asserts the owned attempt against the clock of the database: the tests use the real time.
const now=()=>new Date().toISOString();
const sha=c=>c.repeat(64);
const code=expected=>error=>{assert.equal(error.code,expected,String(error?.stack||error));return true;};
const pairOf=({lid='Ab1',tmdb='603',digest=sha('e'),title='The Matrix',year=1999,kind='page_check'}={})=>({lid,tmdb,kind,proofDigest:digest,title,year});
const evidenceOf=async({lid='Ab1',tmdb='603',digest=sha('e')}={})=>planIdentityEvidence({subject:{kind:'letterboxd_lid',value:lid},relation:'same_work',object:{kind:'tmdb_movie',value:tmdb},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:digest,sourceRef:'check:'+lid,observedAt:'2026-11-25T11:59:00.000Z'});
const withEvidence=async input=>{
 const out={...input};
 const make=async(pair,tmdb)=>{try{return await evidenceOf({lid:pair.lid,tmdb:pair.tmdb??tmdb,digest:pair.proofDigest});}catch{return null;}};
 if(out.pair&&!('evidence' in out))out.evidence=await make(out.pair,undefined);
 if(typeof out.acquire==='function'){const inner=out.acquire;out.acquire=async()=>{const got=await inner();if(got&&got.ok&&got.pair&&!('evidence' in got))got.evidence=await make(got.pair,out.tmdb);return got;};}
 return out;
};
// every admission of a verified pair carries the page check's evidence (decision 2); the tests that probe a missing or wrong envelope say so explicitly
const go=async(env,input)=>admitUnified(env,await withEvidence(input));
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
 await assert.rejects(()=>go(f.env,{pair:pairOf(),now}),code('letterboxd_admission_closed'));
 await assert.rejects(()=>go(f.env,{tmdb:'603',acquire:async()=>({ok:false,reason:'x'}),now}),code('letterboxd_admission_closed'));
 unchanged(f,before,'no effect under '+mode);
}

// ===== 3. LID-first with the pair known: mint, both claims, proof digest, admission row, alias, evidence, ONE batch, both receipts applied =====
{
 const f=fresh();
 const out=await go(f.env,{pair:pairOf(),evidence:await evidenceOf(),now});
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
 const again=await go(f.env,{pair:pairOf(),evidence:await evidenceOf(),now});
 assert.deepEqual([again.outcome,again.id],['present',FID]);
 assert.equal((await go(f.env,{pair:pairOf({title:'Other title'}),now})).outcome,'present');
 unchanged(f,before,'replay: one owner, two claims, two receipts, nothing new');
}

// ===== 4. existing owners of any id spelling: reuse, add only the verified claim, never mint =====
{
 // (a) a historical Film with a non-literal id holds the movie id only: the lid claim is added to IT
 const f=fresh();seedFilm(f.file,'film:slug-matrix',[['tmdb','603']],{identity:'tmdb:603'});
 const plan=await planUnifiedAdmission(f.env,{tmdb:'603',lid:'Ab1'});
 assert.deepEqual([plan.outcome,plan.id,plan.add],['attach','film:slug-matrix',['letterboxd']]);
 const out=await go(f.env,{pair:pairOf(),now});
 assert.deepEqual([out.outcome,out.id,out.added],['attached','film:slug-matrix',['letterboxd']],JSON.stringify(out));
 assert.deepEqual(films(f.file),['film:slug-matrix'],'no second Film');
 assert.deepEqual(claims(f.file).map(row=>row.film_id+'|'+row.scheme+'|'+row.value),['film:slug-matrix|letterboxd|Ab1','film:slug-matrix|tmdb|603']);
 // (b) the owner is found by the LID claim although it does not hold the movie id (the one-sided owner lookup of today)
 const g=fresh();seedFilm(g.file,'film:Ab1',[['letterboxd','Ab1']]);
 const out2=await go(g.env,{pair:pairOf(),now});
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
  const out=await go(f.env,{pair:pairOf(),now});
  assert.deepEqual([out.outcome,out.reason,out.terminal],['conflict',reason,true],name+' '+JSON.stringify(out));
  unchanged(f,before,name+': nothing written, no receipt, no Film minted');
 }
 // an unresolved ledger (restricts, no page check) is "not proved": never a mint, never an owner conflict
 const f=fresh();sqlite(f.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('3')+"','film:x','letterboxd_lid','Ab1','same_work','tmdb_movie','603','restricts','letterboxd_export_import','title_year_search','"+sha('4')+"','x','"+STAMP+"','live','req2','"+STAMP+"')");
 const before=snapshot(f.file);
 const logged=[],realLog=console.log;
 console.log=line=>{logged.push(String(line));};
 let out;
 try{out=await go(f.env,{pair:pairOf(),now});}finally{console.log=realLog;}
 assert.deepEqual([out.outcome,out.reason],['refused','not_proved'],JSON.stringify(out));
 // AIR-826: a non-terminal answer logs ONE bounded line of fixed-vocabulary words, no id and no bound value
 const stage=logged.map(line=>{try{return JSON.parse(line);}catch{return null;}}).filter(line=>line?.event==='film_admission_outcome');
 assert.deepEqual(stage.map(line=>[line.outcome,line.reason,line.errorClass,line.envelopeKept]),[['refused','not_proved',null,true]],logged.join('\n'));
 unchanged(f,before,'not proved never mints');
 // the dormant lid-only Film
 const g=fresh();seedFilm(g.file,'film:lb:Ab1',[['letterboxd','Ab1']]);
 sqlite(g.file,"INSERT INTO film_lid_admission (lid,film_id,route,admitted_at,receipt_key,proof_version,final_url,slug,canonical_path,shortlink,type_marker,id_block_outcome,completeness_outcome,title,year,proof_digest,checked_at,redirect_status,page_status) VALUES ('Ab1','film:lb:Ab1','ratings_diary','"+STAMP+"','admission:lid:Ab1',1,'https://letterboxd.com/film/x/','x','/film/x/','Ab1','film',  'absent','complete','X',2000,'"+sha('9')+"','"+STAMP+"',301,200)");
 const beforeG=snapshot(g.file);
 const lidOnly=await go(g.env,{pair:pairOf(),now});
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
 const out=await go(g.env,{pair:pairOf(),now});
 assert.deepEqual([out.outcome,out.reason,out.terminal],['conflict','mint_id_occupied',true],JSON.stringify(out));
 unchanged(g,before,'a redirect source with the minting spelling is an occupied id: it is never minted over or attached by spelling');
 // an owner whose redirect chain ends in a Film that does not exist is not an owner: the survivor is never created by the upsert
 const h=fresh();seedFilm(h.file,'film:old',[['tmdb','603']]);
 sqlite(h.file,"PRAGMA foreign_keys=OFF;INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:ghost','"+STAMP+"')");
 const beforeH=snapshot(h.file);
 const ghost=await go(h.env,{pair:pairOf(),now});
 assert.deepEqual([ghost.outcome,ghost.reason,ghost.id],['conflict','redirect_survivor_missing','film:ghost'],JSON.stringify(ghost));
 unchanged(h,beforeH,'a missing survivor is refused and never created');
 // the minting spelling exists WITHOUT a verified owner (no claim): it is not an identity claim, so it is neither attached nor upserted
 const k=fresh();seedFilm(k.file,FID);const beforeK=snapshot(k.file);
 const occupied=await go(k.env,{pair:pairOf(),now});
 assert.deepEqual([occupied.outcome,occupied.reason],['conflict','mint_id_occupied'],JSON.stringify(occupied));
 unchanged(k,beforeK,'an occupied deterministic id with no claim is refused');
}

// ===== 7. input that must never mint =====
{
 const f=fresh();const before=snapshot(f.file);
 for(const over of [{kind:'inferred_import'},{digest:'nope'},{tmdb:'tmdb_tv603'},{lid:'bad id'}]){
  const out=await go(f.env,{pair:pairOf(over),now});
  assert.equal(out.outcome,'refused',JSON.stringify([over,out]));
 }
 // TMDB-first: a temporary failure, an unreadable answer, a refusal and a conflicting proof are never an absence and never a Film
 for(const answer of [{ok:false,reason:'timeout'},{ok:false,reason:'refused'},{ok:false,reason:'challenge'},null,{ok:true,pair:{lid:'Ab1',kind:'title_year',proofDigest:sha('e')}},{ok:true,pair:{lid:'Ab1',kind:'page_check'}}]){
  const out=await go(f.env,{tmdb:'603',acquire:async()=>answer,now});
  assert.equal(films(f.file).length,0,JSON.stringify(answer)+' creates no Film');
  assert.ok(['source_unavailable','conflict','refused'].includes(out.outcome),JSON.stringify([answer,out]));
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
 const out=await go(f.env,{tmdb:'603',now,acquire:async()=>{
  asked++;
  seen=rows(f.file,"SELECT operation_key,state FROM canonical_write_receipt").map(row=>row.operation_key+':'+row.state);
  return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999},evidence:await evidenceOf()};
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
 const second=await go(f.env,{tmdb:'603',now,acquire:async()=>{again++;return {ok:false,reason:'must_not_run'};}});
 assert.deepEqual([second.outcome,second.fromD1,again],['present',true,0]);
}

// ===== 9. simultaneous: a LID-first attempt arrives while the TMDB-first attempt holds the movie key =====
{
 const f=fresh();
 let racer=null;
 const out=await go(f.env,{tmdb:'603',now,acquire:async()=>{
  racer=await go(f.env,{pair:pairOf(),now});
  return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999}};
 }});
 assert.deepEqual([racer.outcome,racer.key,racer.terminal],['wait','admission:tmdb:603',false],'the second source is in_flight for the held key and makes no write: '+JSON.stringify(racer));
 assert.equal(out.outcome,'admitted',JSON.stringify(out));
 assert.deepEqual(films(f.file),[FID]);
 assert.equal(claims(f.file).length,2);
 const states=receipts(f.file).map(row=>row.operation_key+':'+row.state).sort();
 assert.deepEqual(states.filter(item=>item.endsWith(':applied')).sort(),['admission:lid:Ab1:applied','admission:tmdb:603:applied']);
 assert.equal(states.some(item=>item.endsWith(':pending')),false,'nothing is left reserved');
 // and the loser, retried, is the existing owner
 assert.equal((await go(f.env,{pair:pairOf(),now})).outcome,'present');
 // two LID-first attempts started together: exactly one commits, the other is wait or present, one Film
 const g=fresh();
 const [a,b]=await Promise.all([go(g.env,{pair:pairOf(),now}),go(g.env,{pair:pairOf(),now})]);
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
 await assert.rejects(()=>go(f.env,{pair:pairOf(),now}),code('film_person_unavailable'));
 assert.deepEqual(films(f.file),[],'nothing committed');
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,0);
 const healed=await go(f.env,{pair:pairOf(),now});
 assert.equal(healed.outcome,'admitted',JSON.stringify(healed));
 assert.deepEqual(films(f.file),[FID]);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,2);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='abandoned' AND error_class='superseded_by_retry'")[0].n>=1,true,'the unresolved attempts of the crash were superseded by the protocol');
 // a lost reply: the batch committed, the answer was lost; the retry is the existing owner and writes nothing
 const g=fresh();
 const real=g.db.batch.bind(g.db);
 let lost=true;
 g.db.batch=async statements=>{const out=await real(statements);if(lost&&commitStatement(statements)){lost=false;throw new Error('connection lost after commit');}return out;};
 await assert.rejects(()=>go(g.env,{pair:pairOf(),now}),code('film_person_unavailable'));
 assert.deepEqual(films(g.file),[FID],'the batch did commit');
 const before=snapshot(g.file);
 const retry=await go(g.env,{pair:pairOf(),now});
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
 const expired=await go(h.env,{pair:pairOf(),now});
 assert.equal(abandoned,true);
 assert.equal(expired.outcome,'admitted',JSON.stringify(expired));
 assert.deepEqual(films(h.file),[FID]);
 // a late writer: another writer creates the Film and the movie claim between the plan and the commit; the stale plan fails its owner and revision assertions, the retry is the attach outcome
 let late=false;
 const k=fresh('d1',{});
 k.env.DB=d1Standin(k.file,{onBatch:async statements=>{
  if(!late&&commitStatement(statements)){late=true;seedFilm(k.file,FID,[['tmdb','603']],{identity:'tmdb:603'});sqlite(k.file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+FID+"',1,'"+STAMP+"')");}
 }});
 const lateOut=await go(k.env,{pair:pairOf(),now});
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
 const movedOut=await go(m.env,{pair:pairOf(),now});
 assert.equal(moved,true);
 assert.equal(movedOut.outcome,'admitted',JSON.stringify(movedOut));
 assert.equal(revision(m.file,FID),6);
}

// ===== 11. the commit ASSERTIONS run in SQL: a forged or stale plan against contradicting state fails the batch whole =====
{
 const proof=verifiedPair(pairOf()).proof;
 const evidence=await evidenceOf();
 const T='2026-12-01T10:00:00.000Z';
 const reserve=async(f,forged,{lid=true,tmdb=true,lidUntil='2999-01-01T00:00:00.000Z',digest}={})=>{
  const target=forged.id,revision=forged.revision,sealed=digest??await unifiedDigest({plan:forged,proof});
  const generation=rows(f.file,'SELECT generation FROM film_person_authority')[0].generation;
  const make=(key,id,until='2999-01-01T00:00:00.000Z')=>sqlite(f.file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES ('"+id+"','film_admission','"+UNIFIED_ADMISSION_ORIGIN+"','film','"+target+"','"+sealed+"',"+revision+","+generation+",'pending',1,'"+until+"','"+T+"','"+T+"','"+key+"')");
  if(lid)make('admission:lid:Ab1','forged-lid',lidUntil);
  if(tmdb)make('admission:tmdb:603','forged-tmdb');
  return [{requestId:'forged-lid',attempt:1,now:T,operationKey:'admission:lid:Ab1'},{requestId:'forged-tmdb',attempt:1,now:T,operationKey:'admission:tmdb:603'}];
 };
 const plan=(over={})=>({outcome:'mint',tmdb:'603',lid:'Ab1',id:FID,exists:false,revision:0,holders:{tmdb:null,letterboxd:null},chains:[],add:['tmdb','letterboxd'],ledger:true,lidTable:true,...over});
 // a stale but internally CONSISTENT attach plan (a plan the write boundary accepts as built from this proof): the SQL assertions, not the plan shape, must stop it
 const attachPlan=(over={})=>plan({outcome:'attach',exists:true,holders:{tmdb:FID,letterboxd:null},add:['letterboxd'],...over});
 const attempts=[
  ['split owners (forged: no holders)',f=>{seedFilm(f.file,'film:a',[['tmdb','603']]);seedFilm(f.file,'film:b',[['letterboxd','Ab1']]);},plan()],
  ['a movie claim that appeared',f=>seedFilm(f.file,'film:a',[['tmdb','603']]),plan()],
  ['an untrusted claim that appeared',f=>seedFilm(f.file,'film:a',[['letterboxd','Ab1',0,0]]),plan()],
  ['second trusted lid on the target',f=>seedFilm(f.file,FID,[['letterboxd','Other']]),plan()],
  ['second trusted movie id on the target',f=>seedFilm(f.file,FID,[['tmdb','999']]),attachPlan()],
  ['a different canonical identity',f=>seedFilm(f.file,FID,[],{identity:'tmdb:604'}),attachPlan()],
  ['the movie id was retired',f=>sqlite(f.file,"INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:z','retire','Ab1','603','77','{}','{\"by\":\"owner\",\"at\":\""+STAMP+"\",\"source\":\"t\"}','owner_request','{}','"+STAMP+"')"),plan()],
  ['a ledger refutation',f=>sqlite(f.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('1')+"','film:x','letterboxd_lid','Ab1','same_work','tmdb_movie','603','refutes','owner_action','owner_statement','"+sha('2')+"','owner','"+STAMP+"','live','req1','"+STAMP+"')"),plan()],
  ['a lid-only Film',f=>{seedFilm(f.file,'film:lb:Ab1');sqlite(f.file,"INSERT INTO film_lid_admission (lid,film_id,route,admitted_at,receipt_key,proof_version,final_url,slug,canonical_path,shortlink,type_marker,id_block_outcome,completeness_outcome,title,year,proof_digest,checked_at,redirect_status,page_status) VALUES ('Ab1','film:lb:Ab1','ratings_diary','"+STAMP+"','admission:lid:Ab1',1,'https://letterboxd.com/film/x/','x','/film/x/','Ab1','film',  'absent','complete','X',2000,'"+sha('9')+"','"+STAMP+"',301,200)");},plan()],
  ['the code admitted for another Film',f=>{seedFilm(f.file,'film:o');sqlite(f.file,"INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:o','900','Ab1','"+sha('7')+"','x',2000,'d1','tmdb_900','"+STAMP+"','q','"+STAMP+"')");},plan()],
  ['the target is a redirect source',f=>{seedFilm(f.file,FID);seedFilm(f.file,'film:new');sqlite(f.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('"+FID+"','film:new','"+STAMP+"')");},attachPlan()],
  ['a redirect chain that changed',f=>seedFilm(f.file,'film:a',[['tmdb','603']]),attachPlan({holders:{tmdb:'film:a',letterboxd:null},id:'film:b',chains:[['film:a','film:b']]})],
  ['a stale revision',f=>sqlite(f.file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+FID+"',3,'"+STAMP+"')"),plan()],
 ];
 for(const [name,setup,forged] of attempts){
  const f=fresh();setup(f);
  const marks=await reserve(f,forged);
  const before=snapshot(f.file);
  await assert.rejects(()=>commitUnifiedAdmission(f.env,{plan:forged,proof,at:T,requestId:'forged-tmdb',marks,evidence}),error=>{assert.ok(['film_person_precondition','film_person_revision_conflict','identity_collision','film_person_reference'].includes(error.code),name+': '+error.code);return true;},name);
  unchanged(f,before,name+': the batch failed whole');
 }
 // an owned attempt that is no longer this request's pending attempt fails the batch (one of the two receipts abandoned)
 for(const dead of ['forged-lid','forged-tmdb']){
  const f=fresh();const marks=await reserve(f,plan());
  sqlite(f.file,"UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,updated_at='"+STAMP+"',settled_at='"+STAMP+"' WHERE request_id='"+dead+"'");
  const before=snapshot(f.file);
  await assert.rejects(()=>commitUnifiedAdmission(f.env,{plan:plan(),proof,at:T,requestId:'forged-tmdb',marks,evidence}),code('film_person_precondition'),dead);
  unchanged(f,before,dead+' abandoned: nothing landed');
 }
 // an attempt past its window fails against the DATABASE clock
 {
  const f=fresh();const marks=await reserve(f,plan(),{lidUntil:'2001-01-01T00:00:00.000Z'});
  const before=snapshot(f.file);
  await assert.rejects(()=>commitUnifiedAdmission(f.env,{plan:plan(),proof,at:T,requestId:'forged-tmdb',marks,evidence}),code('film_person_precondition'));
  unchanged(f,before,'an expired attempt cannot land');
 }
 // a receipt that is not owned (no such receipt) fails the batch
 {
  const f=fresh();const marks=[{requestId:'nobody',attempt:1,now:T,operationKey:'admission:lid:Ab1'},{requestId:'nobody2',attempt:1,now:T,operationKey:'admission:tmdb:603'}];
  const before=snapshot(f.file);
  await assert.rejects(()=>commitUnifiedAdmission(f.env,{plan:plan(),proof,at:T,requestId:'nobody',marks,evidence}),code('film_person_precondition'));
  unchanged(f,before,'an unowned attempt cannot land');
 }
 // control: the same forged plan against clean state commits, so every refusal above came from its own assertion
 {
  const f=fresh();const marks=await reserve(f,plan());
  const out=await commitUnifiedAdmission(f.env,{plan:plan(),proof,at:T,requestId:'forged-tmdb',marks,evidence});
  assert.deepEqual([out.id,out.minted,out.revision],[FID,true,1]);
  assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,2,'both owned receipts applied by the one batch');
 }
 // the write boundary does not trust a caller-built commit: wrong marks, a plan that is not this proof's, evidence of another pair (review AIR-807 P1-2): film_person_invalid before the database, or a failed SQL assertion
 {
  const boundary=async(name,{forgedPlan=plan(),forgedProof=proof,forgedEvidence=evidence,tweak=marks=>marks,reserved={},requestId='forged-tmdb',expect})=>{
   const f=fresh();const marks=tweak(await reserve(f,reserved.plan||plan(),reserved));
   const before=snapshot(f.file);
   await assert.rejects(()=>commitUnifiedAdmission(f.env,{plan:forgedPlan,proof:forgedProof,at:T,requestId,marks,evidence:forgedEvidence}),error=>{assert.equal(error.code,expect,name+' '+String(error?.stack||error));return true;});
   unchanged(f,before,name+': nothing landed');
  };
  await boundary('one mark only',{tweak:marks=>[marks[0]],expect:'film_person_invalid'});
  await boundary('a duplicate mark',{tweak:marks=>[marks[0],marks[0]],expect:'film_person_invalid'});
  await boundary('a mark of another key',{tweak:marks=>[marks[0],{...marks[1],operationKey:'admission:tmdb:604'}],expect:'film_person_invalid'});
  await boundary('three marks',{tweak:marks=>[...marks,{...marks[0],requestId:'x'}],expect:'film_person_invalid'});
  await boundary('a plan that names another lid',{forgedPlan:plan({lid:'Zz9'}),expect:'film_person_invalid'});
  await boundary('a mint plan that names an existing Film and a holder',{forgedPlan:plan({holders:{tmdb:FID,letterboxd:null}}),expect:'film_person_invalid'});
  await boundary('a plan whose add list is not the missing claims',{forgedPlan:plan({add:['tmdb']}),expect:'film_person_invalid'});
  await boundary('evidence of another movie',{forgedEvidence:await evidenceOf({tmdb:'604'}),expect:'film_person_invalid'});
  await boundary('evidence rooted in another digest',{forgedEvidence:await evidenceOf({digest:sha('9')}),expect:'film_person_invalid'});
  await boundary('no evidence',{forgedEvidence:null,expect:'film_person_invalid'});
  await boundary('receipts sealed under another digest',{reserved:{digest:sha('c')},expect:'film_person_precondition'});
  await boundary('receipts of another target',{reserved:{plan:plan({id:'film:other'})},expect:'film_person_precondition'});
  // a malformed proof whose receipts were sealed with the MATCHING digest still cannot land: the whole proof is validated at the boundary (review AIR-807 P1-B)
  for(const [name,bad] of [['an inferred proof kind',{...proof,kind:'inferred_import'}],['another source code',{...proof,sourceCode:'Other'}],['a proof with no digest shape',{...proof,proofDigest:'abc'}]]){
   await boundary(name+' with matching receipt digests',{forgedProof:bad,reserved:{digest:await unifiedDigest({plan:plan(),proof:bad})},expect:'film_person_invalid'});
  }
  await boundary('a batch request id that is not an owned mark',{requestId:'some-free-string',expect:'film_person_invalid'});
  await boundary('receipts planned at another revision',{reserved:{plan:plan({revision:2})},expect:'film_person_precondition'});
 }
 // a plan that is not a mint or attach never reaches the database
 await assert.rejects(()=>commitUnifiedAdmission(fresh().env,{plan:{outcome:'conflict'},proof,at:T,requestId:'x',marks:[],evidence}),code('film_person_invalid'));
}

// ===== 12. per-film isolation and the systemic stop =====
{
 const f=fresh();seedFilm(f.file,'film:a',[['tmdb','700']]);seedFilm(f.file,'film:b',[['letterboxd','Q7']]);
 const items=await Promise.all([{pair:pairOf({lid:'Q7',tmdb:'700'})},{pair:pairOf({lid:'Good1',tmdb:'800'})},{pair:pairOf({lid:'Bad2',tmdb:'tmdb_tv9'})},{pair:pairOf({lid:'Good3',tmdb:'900'})}].map(withEvidence));
 const out=await admitUnifiedEach(f.env,items,{now});
 assert.equal(out.stopped,null);
 assert.deepEqual(out.results.map(item=>item.outcome),['conflict','admitted','refused','admitted'],'one Film\'s refusal never blocks the healthy ones: '+JSON.stringify(out));
 assert.deepEqual(films(f.file).sort(),['film:a','film:b','film:tmdb:800','film:tmdb:900']);
 // systemic: a closed marker stops the whole pass before the first effect
 const g=fresh('closed');const before=snapshot(g.file);
 const stopped=await admitUnifiedEach(g.env,items,{now});
 assert.deepEqual([stopped.results.length,stopped.stopped?.index,stopped.stopped?.code],[0,0,'letterboxd_admission_closed']);
 unchanged(g,before,'the systemic stop wrote nothing');
 // no fixed item count: eleven items are all processed, in order (the first admits, the rest are the complete owner)
 {
  const many=fresh();
  const eleven=await Promise.all(new Array(11).fill(0).map(()=>withEvidence({pair:pairOf()})));
  const all=await admitUnifiedEach(many.env,eleven,{now});
  assert.deepEqual([all.stopped,all.results.length,all.results[0].outcome,all.results[10].outcome],[null,11,'admitted','present'],'there is no hard item cap: '+JSON.stringify(all.results.map(item=>item.outcome)));
 }
 // resolveOwners is read-only
 const h=fresh();seedFilm(h.file,'film:x',[['tmdb','603']]);const beforeH=snapshot(h.file);
 const owners=await resolveOwners(h.env,{tmdb:'603',lid:'Ab1'});
 assert.deepEqual([owners.schemes.tmdb.holder,owners.schemes.letterboxd.holder],['film:x',null]);
 unchanged(h,beforeH,'reading owners writes nothing');
}

// ===== 13. review AIR-807: the proof envelope, a settled single key, the symmetric hold and the reusable pending pair =====
{
 const effects=file=>JSON.stringify([films(file),claims(file),rows(file,'SELECT * FROM film_rated_admission'),rows(file,'SELECT film_id,kind,value FROM film_alias'),rows(file,'SELECT evidence_key FROM film_identity_evidence'),rows(file,'SELECT kind,id,revision FROM canonical_revision ORDER BY kind,id'),rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")]);
 const nothing=(f,before,message)=>{assert.equal(effects(f.file),before,message);assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='pending'")[0].n,0,message+': no key stays reserved');};
 // (P1-1) the acquired answer must name what was asked; a contradictory field is refused, never replaced
 {
  const f=fresh();const before=effects(f.file);
  const wrongMovie=await go(f.env,{tmdb:'603',now,acquire:async()=>({ok:true,pair:{lid:'Ab1',tmdb:'604',kind:'page_check',proofDigest:sha('e'),title:'x',year:1999}})});
  assert.deepEqual([wrongMovie.outcome,wrongMovie.reason],['refused','acquired_proof_tmdb_mismatch'],JSON.stringify(wrongMovie));
  const noMovie=await go(f.env,{tmdb:'603',now,acquire:async()=>({ok:true,pair:{lid:'Ab1',kind:'page_check',proofDigest:sha('e')}})});
  assert.deepEqual([noMovie.outcome,noMovie.reason],['refused','acquired_proof_tmdb_mismatch'],'a proof that names no movie is not given the requested one');
  const wrongLid=await go(f.env,{lid:'Ab1',now,acquire:async()=>({ok:true,pair:{lid:'Zz9',tmdb:'603',kind:'page_check',proofDigest:sha('e')}})});
  assert.deepEqual([wrongLid.outcome,wrongLid.reason],['refused','acquired_proof_lid_mismatch'],JSON.stringify(wrongLid));
  nothing(f,before,'a mismatching acquired proof writes nothing');
  // a short code that is not the lid cannot be shown to be the same page in S2
  const code=await go(f.env,{pair:{...pairOf(),sourceCode:'Other'},now});
  assert.deepEqual([code.outcome,code.reason],['refused','source_code_mismatch']);
  nothing(f,before,'a different source code is refused, not replaced');
 }
 // (P1-1) the evidence envelope: exact positive page check of THIS pair, rooted in THIS digest, with a recomputed key
 {
  const f=fresh();const before=effects(f.file);
  const forged={...await evidenceOf(),evidenceKey:sha('9')};
  const restricts=await planIdentityEvidence({subject:{kind:'letterboxd_lid',value:'Ab1'},relation:'same_work',object:{kind:'tmdb_movie',value:'603'},polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',sourceRoot:sha('e'),observedAt:'2026-11-25T11:59:00.000Z'});
  const otherPair=await evidenceOf({lid:'Zz9'});
  for(const [name,evidence,reason] of [['missing',null,'evidence_missing'],['a forged key',forged,'evidence_key_mismatch'],['a restriction',restricts,'evidence_not_a_page_check'],['another lid',otherPair,'evidence_names_another_pair'],
   ['another movie',await evidenceOf({tmdb:'604'}),'evidence_names_another_pair'],['another digest',await evidenceOf({digest:sha('9')}),'evidence_not_linked_to_proof']]){
   const out=await admitUnified(f.env,{pair:pairOf(),evidence,now});
   assert.deepEqual([out.outcome,out.reason],['refused',reason],name+' '+JSON.stringify(out));
   assert.deepEqual(out.pendingPair?.lid,'Ab1',name+': the caller\'s envelope is handed back');
  }
  nothing(f,before,'no evidence, no admission: no Film, claim or receipt effect');
 }
 // (P1-3) one applied receipt is history, not completion of the pair: a missing second claim is attached by a NEW attempt, never skipped as present
 {
  const f=fresh();
  assert.equal((await go(f.env,{pair:pairOf(),now})).outcome,'admitted');
  sqlite(f.file,"DELETE FROM film_external_id WHERE scheme='letterboxd';DELETE FROM film_rated_admission;DELETE FROM film_alias");
  const out=await go(f.env,{pair:pairOf(),now});
  assert.deepEqual([out.outcome,out.id,out.added],['attached',FID,['letterboxd']],'the historical applied receipts of both keys did not settle the pair: '+JSON.stringify(out));
  assert.deepEqual(claims(f.file).map(row=>row.scheme+':'+row.value),['letterboxd:Ab1','tmdb:603']);
  assert.equal(rows(f.file,'SELECT COUNT(*) AS n FROM film_rated_admission')[0].n,1);
  // a counterpart that changed under the same key is a conflict, not present
  const other=await go(f.env,{pair:pairOf({lid:'Cd2'}),now});
  assert.deepEqual([other.outcome,other.reason],['conflict','second_trusted_value'],JSON.stringify(other));
  // a revoked / vetoed pair is never answered from an old receipt
  sqlite(f.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('1')+"','"+FID+"','letterboxd_lid','Ab1','same_work','tmdb_movie','603','refutes','owner_action','owner_statement','"+sha('2')+"','owner','"+STAMP+"','live','req1','"+STAMP+"')");
  const vetoed=await go(f.env,{pair:pairOf(),now});
  assert.deepEqual([vetoed.outcome,vetoed.reason],['conflict','ledger_refuted'],'a refutation after the receipts overrides them: '+JSON.stringify(vetoed));
  // TMDB-first with a lid held in D1 answers from D1 only for the full clear pair
  const g=fresh();seedFilm(g.file,'film:o',[['tmdb','603'],['letterboxd','Ab1']]);
  let asked=0;
  const missing=await go(g.env,{tmdb:'603',now,acquire:async()=>{asked++;return {ok:false,reason:'timeout'};}});
  assert.deepEqual([missing.outcome,asked],['source_unavailable',1],'both claims but no admission row is not a complete pair: it needs a verified proof: '+JSON.stringify(missing));
 }
 // (P1-4) LID-first is symmetric: only the lid key is held while the movie is learned, a live hold blocks another acquire, the hold is released, the pair commits in order
 {
  const f=fresh();let seen=null,asked=0,racer=null,racerAsked=0;
  const out=await go(f.env,{lid:'Ab1',now,acquire:async()=>{
   asked++;seen=rows(f.file,"SELECT operation_key,state FROM canonical_write_receipt").map(row=>row.operation_key+':'+row.state);
   racer=await go(f.env,{lid:'Ab1',now,acquire:async()=>{racerAsked++;return {ok:false,reason:'must_not_run'};}});
   return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999}};
  }});
  assert.deepEqual(seen,['admission:lid:Ab1:pending'],'while the movie is being learned only the held lid key is reserved');
  assert.deepEqual([racer.outcome,racerAsked],['wait',0],'a live hold of the key suppresses a second acquire: '+JSON.stringify(racer));
  assert.deepEqual([out.outcome,out.id,out.upgraded,asked],['admitted',FID,true,1],JSON.stringify(out));
  assert.deepEqual(receipts(f.file).map(row=>row.operation_key+':'+row.state).sort(),['admission:lid:Ab1:abandoned','admission:lid:Ab1:applied','admission:tmdb:603:applied']);
  assert.equal(revision(f.file,FID),1);
  // a crash while acquiring: the hold is released, nothing is written; a later attempt runs
  const g=fresh();const beforeG=snapshot(g.file);
  await assert.rejects(()=>go(g.env,{lid:'Ab1',now,acquire:async()=>{throw new Error('worker died while acquiring');}}),/worker died/);
  assert.deepEqual(films(g.file),[]);
  assert.equal(rows(g.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='pending'")[0].n,0,'the first reservation is not left pending');
  void beforeG;
  const healed=await go(g.env,{lid:'Ab1',now,acquire:async()=>({ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'x',year:1999}})});
  assert.equal(healed.outcome,'admitted',JSON.stringify(healed));
  // an expired hold (the worker died holding it): the next attempt supersedes it and acquires once
  const h=fresh();
  const generation=rows(h.file,'SELECT generation FROM film_person_authority')[0].generation;
  sqlite(h.file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES ('dead-hold','film_admission','"+UNIFIED_ADMISSION_ORIGIN+"','film','film:lb:Ab1','"+sha('c')+"',0,"+generation+",'pending',1,'2001-01-01T00:00:00.000Z','2001-01-01T00:00:00.000Z','2001-01-01T00:00:00.000Z','admission:lid:Ab1')");
  let tries=0;
  const taken=await go(h.env,{lid:'Ab1',now,acquire:async()=>{tries++;return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'x',year:1999}};}});
  assert.deepEqual([taken.outcome,tries],['admitted',1],JSON.stringify(taken));
 }
 // (P1-4) a wait keeps the acquired pair for the caller: the same proof is resubmitted with NO acquire, and a replan never acquires again
 {
  const f=fresh();const generation=rows(f.file,'SELECT generation FROM film_person_authority')[0].generation;
  sqlite(f.file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES ('other-source','film_admission','"+UNIFIED_ADMISSION_ORIGIN+"','film','"+FID+"','"+sha('d')+"',0,"+generation+",'pending',1,'2999-01-01T00:00:00.000Z','"+STAMP+"','"+STAMP+"','admission:tmdb:603')");
  let asked=0;
  const waited=await go(f.env,{lid:'Ab1',now,acquire:async()=>{asked++;return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999}};}});
  assert.deepEqual([waited.outcome,waited.terminal,asked],['wait',false,1],JSON.stringify(waited));
  assert.equal(waited.pendingPair.tmdb,'603','the acquired pair is handed back');
  assert.equal(typeof waited.pendingEvidence.evidenceKey,'string','and so is its evidence');
  assert.deepEqual(films(f.file),[],'a wait wrote nothing');
  sqlite(f.file,"UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,updated_at='"+STAMP+"',settled_at='"+STAMP+"' WHERE request_id='other-source'");
  const retried=await admitUnified(f.env,{pair:waited.pendingPair,evidence:waited.pendingEvidence,now});
  assert.deepEqual([retried.outcome,asked],['admitted',1],'the retry reuses the pair: no second acquire');
  // a late writer moves the target between the acquire and the commit: re-plan, acquire count stays one
  let late=false,count=0;
  const g=fresh('d1',{});
  g.env.DB=d1Standin(g.file,{onBatch:async statements=>{if(!late&&commitStatement(statements)){late=true;seedFilm(g.file,FID,[['tmdb','603']],{identity:'tmdb:603'});sqlite(g.file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+FID+"',1,'"+STAMP+"')");}}});
  const replanned=await go(g.env,{tmdb:'603',now,acquire:async()=>{count++;return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'x',year:1999}};}});
  assert.deepEqual([late,replanned.outcome,count],[true,'attached',1],'the replan did not acquire again: '+JSON.stringify(replanned));
 }
 // (P1-A) "present" is a COMPLETE relation: claims, admission row AND an eligible proof in the ledger, and a fresh check's exact proposition recorded
 {
  const seedComplete=f=>{seedFilm(f.file,'film:o',[['tmdb','603'],['letterboxd','Ab1']],{identity:'tmdb:603'});sqlite(f.file,"INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:o','603','Ab1','"+sha('e')+"','x',1999,'d1','tmdb_603','"+STAMP+"','q','"+STAMP+"')");};
  // both claims and the admission row but zero proof: an evidence-only attach, never present
  const f=fresh();seedComplete(f);
  const plan0=await planUnifiedAdmission(f.env,{tmdb:'603',lid:'Ab1'});
  assert.deepEqual([plan0.outcome,plan0.proved,plan0.add],['attach',false,[]],'claims plus admission row without any proof are not complete: '+JSON.stringify(plan0));
  const out=await go(f.env,{pair:pairOf(),now});
  assert.deepEqual([out.outcome,out.id,out.added],['attached','film:o',[]],JSON.stringify(out));
  assert.equal(rows(f.file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,1,'the evidence the check owed is recorded by the same fenced batch');
  assert.equal(revision(f.file,'film:o'),1);
  // now complete: a replay is present with nothing owed and writes nothing
  const before=snapshot(f.file);
  const replay=await go(f.env,{pair:pairOf(),now});
  assert.deepEqual([replay.outcome,replay.evidenceOwed,replay.pendingEvidence],['present',undefined,undefined],'an already recorded check has no owed work: '+JSON.stringify(replay));
  unchanged(f,before,'already-recorded replay writes nothing');
  // a fresh check with ANOTHER valid root on the complete owner records its own row; it is not "present" and not dropped
  const second=await go(f.env,{pair:pairOf({digest:sha('f')}),now});
  assert.deepEqual([second.outcome,second.added],['attached',[]],JSON.stringify(second));
  assert.equal(rows(f.file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,2);
  // (the ledger is append-only in production; the test removes the trigger of ITS OWN copy to simulate a proof that is absent or withdrawn)
  // a missing proof does not silently settle: with the proof gone the owner is incomplete again, with or without a retained check
  sqlite(f.file,'DROP TRIGGER IF EXISTS film_identity_evidence_no_delete;DELETE FROM film_identity_evidence');
  assert.equal((await planUnifiedAdmission(f.env,{tmdb:'603',lid:'Ab1'})).outcome,'attach');
  let asked=0;
  const noProof=await go(f.env,{tmdb:'603',now,acquire:async()=>{asked++;return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'x',year:1999}};}});
  assert.deepEqual([noProof.outcome,asked],['attached',1],'TMDB-first from D1 with claims and no proof acquires and records: '+JSON.stringify(noProof));
  // LID-first, same
  const g=fresh();seedComplete(g);let asked2=0;
  const lidFirst=await go(g.env,{lid:'Ab1',now,acquire:async()=>{asked2++;return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'x',year:1999}};}});
  assert.deepEqual([lidFirst.outcome,asked2],['attached',1],JSON.stringify(lidFirst));
  // both key-settled shortcuts: an applied receipt of a key never settles an owner whose proof was deleted
  const h=fresh();assert.equal((await go(h.env,{pair:pairOf(),now})).outcome,'admitted');
  sqlite(h.file,'DROP TRIGGER IF EXISTS film_identity_evidence_no_delete;DELETE FROM film_identity_evidence');
  const again=await go(h.env,{pair:pairOf(),now});
  assert.deepEqual([again.outcome,again.added],['attached',[]],'applied receipts of both keys did not settle the pair without its proof: '+JSON.stringify(again));
 }
 // (P1-C) a release that fails or whose reply is lost after a successful acquire keeps the pair; a real expiry and the retry acquire once
 {
  const f=fresh();let breakRelease=true;
  const real=f.db.batch.bind(f.db);
  f.db.batch=async statements=>{if(breakRelease&&statements.some(item=>/state='abandoned'/.test(item.text||item.sql||String(item)))&&statements.some(item=>JSON.stringify(item.params||item.args||item).includes('admission_released'))){breakRelease=false;throw new Error('release reply lost');}return real(statements);};
  let asked=0;
  const first=await go(f.env,{lid:'Ab1',now,acquire:async()=>{asked++;return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999}};}});
  assert.deepEqual([first.outcome,first.reason,first.terminal],['unknown','release_uncertain',false],JSON.stringify(first));
  assert.equal(first.pendingPair.tmdb,'603','the acquired pair survives the failed release');
  assert.equal(typeof first.pendingEvidence.evidenceKey,'string');
  assert.deepEqual(films(f.file),[],'nothing was committed');
  assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='pending'")[0].n,1,'the unconfirmed hold is still pending (its window decides)');
  // after the hold's real expiry the retry (same envelope, no acquire) supersedes it and commits
  const later=()=>new Date(Date.now()+10*60*1000).toISOString();
  const retried=await admitUnified(f.env,{pair:first.pendingPair,evidence:first.pendingEvidence,now:later});
  assert.deepEqual([retried.outcome,asked],['admitted',1],'retry after expiry reuses the pair: '+JSON.stringify(retried));
  // the release goes through the receipt protocol: confirmed by readback as an ABANDONED row of the intentional class
  const g=fresh();
  await go(g.env,{tmdb:'603',now,acquire:async()=>({ok:false,reason:'timeout'})});
  assert.deepEqual(receipts(g.file).map(row=>[row.state,row.error_class]),[['abandoned','admission_released']],'an explicit release is abandoned and confirmed, not an atomic_mark_missing');
 }
 // (review 3, P1-C) a release whose transition COMMITTED but whose reply was lost is confirmed by its own readback: the hold is released, the pair is kept, and acquire ran once
 {
  const f=fresh();let lose=true;
  const real=f.db.batch.bind(f.db);
  f.db.batch=async statements=>{
   const isRelease=statements.some(item=>/state='abandoned'/.test(item.text||item.sql||String(item)))&&statements.some(item=>JSON.stringify(item.params||item.args||item).includes('admission_released'));
   const answer=await real(statements);
   if(lose&&isRelease){lose=false;throw new Error('release reply lost after commit');}
   return answer;
  };
  let asked=0;
  const out=await go(f.env,{lid:'Ab1',now,acquire:async()=>{asked++;return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999}};}});
  assert.deepEqual([out.outcome,asked,lose],['admitted',1,false],'a committed release with a lost reply is confirmed by readback and the admission proceeds: '+JSON.stringify(out));
  assert.ok(receipts(f.file).some(row=>row.state==='abandoned'&&row.error_class==='admission_released'),'the release is on record');
 }
 // (review 3, P1-A) REVOCATION, not absence: a scoped withdrawal appended to the only proof
 {
  const key=file=>rows(file,"SELECT evidence_key FROM film_identity_evidence WHERE polarity='asserts' ORDER BY recorded_at,evidence_key")[0].evidence_key;
  const withdraw=(file,own,target,filmId='film:tmdb:603')=>sqlite(file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,scope_evidence_key,observed_at,origin,request_id,recorded_at) VALUES ('"+own+"','"+filmId+"','letterboxd_lid','Ab1','same_work','tmdb_movie','603','refutes','owner_action','owner_statement','"+sha('9')+"','owner','"+target+"','"+STAMP+"','live','reqW"+own.slice(0,4)+"','"+STAMP+"')");
  const f=fresh();
  assert.equal((await go(f.env,{pair:pairOf(),now})).outcome,'admitted');
  const proof=key(f.file);
  withdraw(f.file,sha('7'),proof);
  // the veto alone is null here (a scoped withdrawal is not a refutation), yet the proof is no longer in force
  assert.equal((await readClaimLedgerVeto(f.db,{lid:'Ab1',tmdb:'603'})),null,'a scoped withdrawal leaves the proposition veto null');
  assert.equal(await readClaimLedgerEligibleProof(f.db,{lid:'Ab1',tmdb:'603'}),false,'the only proof is withdrawn');
  const before=snapshot(f.file);
  const plan=await planUnifiedAdmission(f.env,{tmdb:'603',lid:'Ab1',evidence:(await withEvidence({pair:pairOf(),now})).evidence});
  assert.deepEqual([plan.outcome,plan.reason],['refused','evidence_not_in_force'],JSON.stringify(plan));
  const replay=await go(f.env,{pair:pairOf(),now});
  assert.deepEqual([replay.outcome,replay.reason],['refused','evidence_not_in_force'],'a replay of the same key cannot establish the relation: '+JSON.stringify(replay));
  unchanged(f,before,'the refusal writes nothing and burns no receipt');
  // the withdrawal of that withdrawal restores eligibility (the AIR-624 chain), and the replay is present
  withdraw(f.file,sha('8'),sha('7'));
  assert.equal(await readClaimLedgerEligibleProof(f.db,{lid:'Ab1',tmdb:'603'}),true,'a withdrawn withdrawal restores the proof');
  assert.equal((await go(f.env,{pair:pairOf(),now})).outcome,'present');
  // a withdrawal appended BETWEEN the plan and the commit rolls the batch back; the replan answers the typed refusal
  const g=fresh();
  assert.equal((await go(g.env,{pair:pairOf(),now})).outcome,'admitted');
  sqlite(g.file,'DELETE FROM film_rated_admission');
  const realBatch=g.db.batch.bind(g.db);let injected=false;
  g.db.batch=async statements=>{
   if(!injected&&statements.some(item=>/INSERT INTO film_rated_admission/.test(item.text||item.sql||String(item)))){injected=true;withdraw(g.file,sha('7'),key(g.file));}
   return realBatch(statements);
  };
  const raced=await go(g.env,{pair:pairOf(),now});
  assert.equal(injected,true,'the withdrawal landed between plan and commit');
  assert.deepEqual([raced.outcome,raced.reason],['refused','evidence_not_in_force'],JSON.stringify(raced));
  assert.deepEqual(rows(g.file,'SELECT COUNT(*) AS n FROM film_rated_admission'),[{n:0}],'the rolled-back batch wrote no admission row');
 }
 // (review 3, P1-B) the key-bearing scope fields are part of the exact proposition assertion
 {
  const f=fresh();
  assert.equal((await go(f.env,{pair:pairOf(),now})).outcome,'admitted');
  const evidence=(await withEvidence({pair:pairOf(),now})).evidence;
  assert.equal(await evidencePropositionRecorded(f.env,evidence),true);
  sqlite(f.file,'DROP TRIGGER IF EXISTS film_identity_evidence_no_update;UPDATE film_identity_evidence SET source_scope=\'other\'');
  assert.equal(await evidencePropositionRecorded(f.env,evidence),false,'a stored row with a mismatching scope is not the exact proposition');
  const condition=evidencePropositionCondition(evidence);
  assert.ok(/source_scope IS \?/.test(condition.sql)&&/scope_evidence_key IS \?/.test(condition.sql)&&/supersedes_key IS \?/.test(condition.sql),'all three key-bearing fields are asserted, null-safe');
 }
 // (P1-C) a systemic failure keeps the current item's envelope
 {
  const f=fresh();const real=f.db.batch.bind(f.db);
  f.db.batch=async()=>{throw new Error('database unavailable');};
  const items=await Promise.all([{pair:pairOf()}].map(withEvidence));
  const out=await admitUnifiedEach(f.env,items,{now});
  assert.deepEqual([out.stopped.index,out.stopped.code,out.stopped.pendingPair?.lid],[0,'film_person_unavailable','Ab1'],JSON.stringify(out.stopped));
  void real;
 }
 // (P1-4) a release that cannot be confirmed (a competitor already superseded the hold) is never a clean wait and never proceeds to the commit
 {
  const f=fresh();const before=effects(f.file);
  const out=await go(f.env,{tmdb:'603',now,acquire:async()=>{
   sqlite(f.file,"UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,updated_at='"+STAMP+"',settled_at='"+STAMP+"' WHERE operation_key='admission:tmdb:603' AND state='pending'");
   return {ok:true,pair:{lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'x',year:1999}};
  }});
  assert.deepEqual([out.outcome,out.reason],['unknown','release_uncertain'],JSON.stringify(out));
  assert.equal(effects(f.file),before,'an unconfirmed release writes nothing');
 }
 // (P1-4) a systemic failure after an earlier item stops the pass; the later items are untouched
 {
  const f=fresh();let down=false;
  const real=f.db.batch.bind(f.db);
  // the database becomes unavailable after the first item committed (the admission marker itself is terminal at d1 and cannot be closed)
  f.db.batch=async statements=>{if(down)throw new Error('database unavailable');const out=await real(statements);if(commitStatement(statements))down=true;return out;};
  const items=await Promise.all([{pair:pairOf({lid:'A1',tmdb:'11'})},{pair:pairOf({lid:'B2',tmdb:'22'})},{pair:pairOf({lid:'C3',tmdb:'33'})}].map(withEvidence));
  const out=await admitUnifiedEach(f.env,items,{now});
  assert.deepEqual([out.results.map(item=>item.outcome),out.stopped?.index,out.stopped?.code],[['admitted'],1,'film_person_unavailable'],JSON.stringify(out));
  assert.deepEqual(films(f.file),['film:tmdb:11'],'the later items are untouched');
 }
}

// ===== 12. AIR-826: bounded stage diagnostics over closed vocabularies =====
// The log lines are checked on the REAL paths: the production-shaped 100/99 history (the history cap), a fault injected inside the reserved callback that the receipt layer converts into `unknown`/`failed`, and an
// adversarial input. Every field is a member of a closed set, a boolean, null or a bounded integer; no id, slug or bound value reaches a line; the outcomes and the retained envelope are unchanged.
{
 const capture=async work=>{
  const lines=[],real=console.log;
  console.log=line=>{lines.push(String(line));};
  let out,error=null;
  try{out=await work();}catch(caught){error=caught;}finally{console.log=real;}
  return {out,error,lines,parsed:lines.map(line=>{try{return JSON.parse(line);}catch{return null;}}).filter(Boolean)};
 };
 // history rows go through the same triggers as production: a receipt is inserted `pending` under the live marker generation, then moved by an allowed transition
 const seedHistory=(file,key,{abandoned,unknown=0,from=0})=>{
  const list=[];
  for(let i=from;i<from+abandoned+unknown;i++){
   const last=i>=from+abandoned,at='2026-12-09T09:'+String(10+Math.floor(i/60)).padStart(2,'0')+':'+String(i%60).padStart(2,'0')+'.000Z',id='seed-'+key.replace(/\W/g,'_')+'-'+i;
   list.push("INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES ('"+id+"','film_admission','"+UNIFIED_ADMISSION_ORIGIN+"','film','film:tmdb:603','"+sha('d')+"',0,(SELECT generation FROM film_person_authority WHERE id=1),'pending',1,'"+at+"','"+at+"','"+at+"','"+key+"')");
   list.push(last
    ?"UPDATE canonical_write_receipt SET state='unknown',error_class='film_person_unavailable',next_attempt_at='2026-12-09T10:41:32.766Z',updated_at='"+at+"' WHERE request_id='"+id+"'"
    :"UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,updated_at='"+at+"',settled_at='"+at+"' WHERE request_id='"+id+"'");
  }
  sqlite(file,list.join(';\n'));
 };
 const [lidKey,tmdbKey]=admissionKeysOf({lid:'Ab1',tmdb:'603'});
 const closed=/^[a-z0-9_]{1,40}$/;
 // ADR 0252: a key has NO lifetime cap. The production-shaped histories that used to end in `history_exhausted` (nothing written, the envelope retained) now admit the Film, and the stale `unknown` receipt
 // is reconciled (superseded, append-only) on the way.
 // 1. the production-shaped history on the FIRST key (lid): 99 abandoned + 1 unknown
 {
  const f=fresh();
  seedHistory(f.file,lidKey,{abandoned:99,unknown:1});
  const run=await capture(()=>go(f.env,{pair:pairOf(),now}));
  assert.equal(run.error,null,String(run.error?.stack));
  assert.equal(run.out.outcome,'admitted',JSON.stringify(run.out));
  assert.equal(films(f.file).length,1,'the Film is minted');
  assert.ok(receipts(f.file).length>100,'the key grew above its former cap');
  assert.equal(receipts(f.file).filter(item=>item.state==='unknown').length,0,'the stale unknown receipt was superseded');
  assert.ok(!run.lines.join('\n').match(/Ab1|603|admission:/),'no key, id or bound value in any line');
 }
 // 2. the SECOND key (tmdb) only
 {
  const f=fresh();
  seedHistory(f.file,tmdbKey,{abandoned:99,unknown:1});
  const run=await capture(()=>go(f.env,{pair:pairOf(),now}));
  assert.equal(run.out.outcome,'admitted',JSON.stringify(run.out));
  assert.equal(films(f.file).length,1,'minted');
 }
 // 2b. the REPORTED shape in ONE fixture: lid 100 abandoned, tmdb 98 abandoned + 1 unknown (the stuck pair of AIR-826)
 {
  const f=fresh();
  seedHistory(f.file,lidKey,{abandoned:100});
  seedHistory(f.file,tmdbKey,{abandoned:98,unknown:1});
  const run=await capture(()=>go(f.env,{pair:pairOf(),now}));
  assert.equal(run.error,null,String(run.error?.stack));
  assert.equal(run.out.outcome,'admitted',JSON.stringify(run.out));
  assert.equal(films(f.file).length,1,'the Film is minted');
  assert.deepEqual(claims(f.file).length>0,true,'claims are written');
  assert.equal(receipts(f.file).filter(item=>item.state==='pending'||item.state==='unknown').length,0,'nothing is left unresolved');
  const again=await capture(()=>go(f.env,{pair:pairOf(),now}));
  assert.equal(again.out.outcome,'present','the next run settles from the applied receipt above the former cap');
 }
 // 2b'. caller level (review round 7, P1.4): the admission evidence is found by AUTHORITY, not by position. After the admission, 150 further abandoned receipts of other attempts land on BOTH keys; the replay still
 // settles from the applied receipts (`present`), reads the history through bounded witnesses, writes nothing and mints nothing.
 {
  const f=fresh();
  const run=await capture(()=>go(f.env,{pair:pairOf(),now}));
  assert.equal(run.out.outcome,'admitted',JSON.stringify(run.out));
  seedHistory(f.file,lidKey,{abandoned:150,from:500});seedHistory(f.file,tmdbKey,{abandoned:150,from:500});
  const before=snapshot(f.file);
  const again=await capture(()=>go(f.env,{pair:pairOf(),now}));
  assert.equal(again.error,null,String(again.error?.stack));
  assert.equal(again.out.outcome,'present','the replay settles from the applied receipts behind 150 newer abandoned ones: '+JSON.stringify(again.out));
  assert.equal(films(f.file).length,1,'nothing is minted again');
  assert.equal(JSON.stringify(snapshot(f.file)),JSON.stringify(before),'a settled replay writes nothing');
 }
 // 2c. HELD-FIRST (the Watchlist LID-first path): the first key above its former cap no longer blocks the upstream acquisition; an acquire fault is attributed to `acquire`; a stale role from an earlier round never leaks
 {
  const f=fresh();
  seedHistory(f.file,tmdbKey,{abandoned:99,unknown:1});
  let fetched=0;
  const run=await capture(()=>go(f.env,{tmdb:'603',now,acquire:async()=>{fetched++;return {ok:false,reason:'must_not_run_for_exhaustion'};}}));
  assert.notEqual(run.out.outcome,'history_exhausted',JSON.stringify(run.out));
  assert.equal(fetched,1,'the acquisition runs: the history no longer blocks it');
  const g=fresh();
  const bad=await capture(()=>go(g.env,{tmdb:'603',now,acquire:async()=>{throw Object.assign(new Error('boom'),{code:'film_person_unavailable',temporary:true});}}));
  const fl=bad.parsed.find(item=>item.event==='film_admission_stage_failed')||bad.parsed.find(item=>item.event==='film_admission_outcome');
  assert.ok(fl,bad.lines.join('\n'));
  assert.deepEqual([fl.stage,fl.role,fl.scheme],['acquire','first','tmdb'],bad.lines.join('\n'));
  assert.ok(!/603|boom/.test(bad.lines.join('\n')),'no identifier or free text');
 }
 // 3. a fault inside the reserved callback (the commit batch dies): the receipt layer converts it to `unknown`; the LAST stage survives the conversion and the cause is a closed class
 {
  let armed=true;
  const f=fresh('d1',{onBatch:async statements=>{if(armed&&commitStatement(statements)){armed=false;throw new Error('D1_ERROR: Network connection lost (6rz4 unquoted)');}}});
  const before=snapshot(f.file);
  const run=await capture(()=>go(f.env,{pair:pairOf(),now}));
  // the real receipt path marks the reserved receipt `unknown` and rethrows: the exception carries the retained proof, and the receipt was converted before the outer catch saw anything
  assert.equal(run.error?.code,'film_person_unavailable',String(run.error?.stack));
  assert.ok(run.error.pendingPair&&run.error.pendingEvidence,'the retained proof survives');
  assert.deepEqual(films(f.file),[],'no Film written');
  assert.ok(receipts(f.file).some(item=>item.state==='unknown'&&item.error_class==='film_person_unavailable'),JSON.stringify(receipts(f.file)));
  const commit=run.parsed.find(item=>item.event==='film_admission_commit_failed');
  assert.deepEqual([commit.code,commit.causeClass],['film_person_unavailable','connection'],run.lines.join('\n'));
  const failedLine=run.parsed.find(item=>item.event==='film_admission_stage_failed');
  assert.deepEqual([failedLine.stage,failedLine.code,failedLine.temporary],['commit','film_person_unavailable',true],run.lines.join('\n'));
  assert.ok(!run.lines.join('\n').match(/6rz4|Ab1|603/),'no unquoted identifier from the exception text reaches a line');
  assert.notEqual(snapshot(f.file),before,'only the receipts moved');
 }
 // 4. an unknown code and reason fall to `other`; flags are boolean; adversarial unquoted identifiers never pass
 {
  const f=fresh();
  const run=await capture(()=>go(f.env,{pair:{...pairOf(),lid:'adversarial-slug-UUID-1234'},now}));
  const text=run.lines.join('\n');
  assert.ok(!/adversarial|UUID|1234/i.test(text),text);
  for(const line of run.parsed)for(const [key,value] of Object.entries(line)){
   if(key==='event'||value===null||typeof value==='boolean'||typeof value==='number')continue;
   assert.match(String(value),closed,key+'='+value);
  }
 }
}

console.log('film-admission-unified: ok');
