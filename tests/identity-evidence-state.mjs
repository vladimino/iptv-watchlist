import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-823 / ADR 0241 slice S3 (DORMANT): the typed relation-proof reader, the typed canonical-claim reader and the typed refusal contract (src/identity-evidence-state.js), on the real
// migrations (a sqlite D1 stand-in), the shared AIR-624 reduction and S2's plan. Offline: no Worker, network, R2 or production, and nothing here calls the module from a live path.
// Covered: relation proof vs no evidence vs unknown coverage, ONE statement for veto and eligibility (an interleaved write cannot split them), replay, scoped withdrawal and
// reinstatement, supersession, owner conflicts, a non-topological sequence, reconstructed / null-root rows never promoted, evidence-only vs verified claims vs conflicting / retired
// owners with no permission to mint anywhere, missing and damaged schema, a read that writes nothing, the typed refusal contract (S3c: the family now installed; the old-schema cases stay explicitly unavailable), a disabled
// `proven_absent` and the validity contract.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {ANSWER_CLASSES,CLAIM_STATES,PROOF_STATES,PROVEN_ABSENT_RULES,REFUSAL_STATES,VALIDITY_REASONS,absenceValidity,planRefusalWrite,propositionOf,provenAbsentOf,readClaimState,readRefusalState,readRelationProof,refusalOf} from '../src/identity-evidence-state.js';
import * as stateModule from '../src/identity-evidence-state.js';
import {planUnifiedAdmission} from '../src/film-admission-unified.js';
import {claimLedgerDecisionSql,claimLedgerReasonSql,readClaimLedgerDecision,readClaimLedgerEligibleProof,readClaimLedgerVeto} from '../src/claim-ledger-veto.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-evidence-state-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
let builds=0;
const build=names=>{const file=path.join(root,'t-'+(builds++)+'.sqlite');sqlite(file,names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));return file;};
const template=build(files);
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
let copies=0;
const fresh=options=>{const file=path.join(root,'f-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);return {file,env:{DB:d1Standin(file,options)}};};
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const FID='film:tmdb:1',U='2026-11-01T00:00:00.000Z';
function evidence(file,{key,kind='letterboxd_lid',value='AAA1',objectValue='1',polarity,route,method,root:source='root-live',scope=null,supersedes=null,origin='live',order=null,seq=null}){
 const run=origin==='reconstruction'?"'run-1','record-1'":'NULL,NULL';
 sqlite(file,"INSERT INTO film_identity_evidence ("+(seq==null?'':'seq,')+"evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at,source_order) VALUES ("
  +[...(seq==null?[]:[String(seq)]),q(key),q(FID),q(kind),q(value),q('same_work'),q('tmdb_movie'),q(objectValue),q(polarity),q(route),q(method),q(source),q(scope),q(supersedes),origin==='live'?q(U):'NULL',q(origin),run,q('req-'+key),q(U),order==null?'NULL':String(order)].join(',')+")");
}
const key=label=>sha(label);
const proof=(f,pair={lid:'AAA1',tmdb:'1'})=>readRelationProof(f.env,pair);
const PAGE={polarity:'asserts',route:'ratings_diary',method:'page_check'};
const OWNER={route:'owner_action',method:'owner_statement'};
const expectCode=async(promise,code)=>assert.rejects(promise,error=>{assert.equal(error.code,code,String(error?.stack||error));return true;});
// claim fixtures (S2's own shapes)
const seedFilm=(file,id,ids=[],identity=null)=>sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+id+"',1,"+(identity?"'"+identity+"'":'NULL')+",'Seed','"+U+"');"+ids.map(([scheme,value,trusted=1,conflicting=0])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+id+"','"+scheme+"','"+value+"',"+trusted+","+conflicting+",'{}');").join(''));
const admit=(file,id,tmdb,code)=>sqlite(file,"INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('"+id+"','"+tmdb+"','"+code+"','"+sha('7')+"','x',1999,'d1','tmdb_"+tmdb+"','"+U+"','q','"+U+"')");
const RETIRE="INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:a','retire','AAA1','1','77','{}','{\"by\":\"owner\",\"at\":\""+U+"\",\"source\":\"t\"}','owner_request','{}','"+U+"')";
const claims=(f,pair={lid:'AAA1',tmdb:'1'})=>readClaimState(f.env,pair);

assert.ok(!fs.readFileSync('build.mjs','utf8').includes('identity-evidence-state'),'the Worker bundle does not include the dormant evidence state');
{
 const source=fs.readFileSync('src/identity-evidence-state.js','utf8').replace(/\/\/.*$/gm,'');
 assert.ok(!/film_identity_evidence/.test(source),'the module does not name the ledger table (ADR 0213 decision 8)');
 assert.ok(!/authorizesMint|isProofOfAbsence|refusalKeyOf/.test(source),'no mint-authorizing API and no second key contract');
 for(const name of Object.keys(stateModule))assert.ok(!/mint|authoriz/i.test(name),'no exported name grants permission: '+name);
}
assert.deepEqual([...PROVEN_ABSENT_RULES],[],'no proven_absent rule is enabled');
const noPermission=result=>{for(const field of ['eligible','authorized','mint','allowMint'])assert.ok(!(field in result),field+' is not a field of a typed read');};

{ // ONE statement: the veto and the eligible proof are projections of one reduction, and the module shares it with the veto and the S2 boolean
 const sql=claimLedgerDecisionSql();
 assert.equal((sql.match(/\?/g)||[]).length,2);
 assert.ok(sql.startsWith(claimLedgerReasonSql().slice(0,claimLedgerReasonSql().indexOf('SELECT CASE'))),'the same shared reduction text');
 const f=fresh();
 evidence(f.file,{key:key('p'),...PAGE,root:sha('page')});
 const seen=[];
 const g=fresh({onQuery:text=>{seen.push(text);}});
 evidence(g.file,{key:key('p'),...PAGE,root:sha('page')});
 const out=await readClaimLedgerDecision(g.env.DB,{lid:'AAA1',tmdb:'1'});
 assert.deepEqual(out,{veto:null,eligible:true});
 assert.equal(seen.length,1,'one statement for the decision');
 assert.equal(seen.filter(text=>/WITH RECURSIVE/.test(text)).length,1,'one reduction');
 // a malformed answer shape is unavailable, never a default
 for(const row of [null,{reason:null},{eligible:1},{reason:5,eligible:0},{reason:null,eligible:2},{reason:null,eligible:null},{reason:null,eligible:''},{reason:null,eligible:false},{reason:null,eligible:true},{reason:null,eligible:'1'},{reason:null,eligible:'0'}]){
  const db={prepare:()=>({bind:()=>({first:async()=>row,all:async()=>({results:row?[row]:[]})})})};
  await expectCode(readClaimLedgerDecision(db,{lid:'AAA1',tmdb:'1'}),'film_person_unavailable');
 }
}

{ // an interleaved write cannot split the answer: a refutation appended AFTER the statement ran is not in this answer (the next read sees it), and one appended BEFORE is in both parts
 let appended=false;
 const f=fresh();
 evidence(f.file,{key:key('p'),...PAGE,root:sha('page')});
 const g=fresh({onQuery:async()=>{if(appended)return;appended=true;evidence(g.file,{key:key('late'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('other')});}});
 evidence(g.file,{key:key('p'),...PAGE,root:sha('page')});
 // the hook runs BEFORE the statement text executes: the refutation is therefore part of the ONE snapshot, and BOTH halves of the answer agree
 const both=await readClaimLedgerDecision(g.env.DB,{lid:'AAA1',tmdb:'1'});
 assert.equal(appended,true);
 assert.equal(both.veto?.verdict,'conflict');assert.equal(both.eligible,true,'an eligible proof beside an in-force contradiction is reported together with the veto, from one snapshot');
 const state=await readRelationProof(g.env,{lid:'AAA1',tmdb:'1'});
 assert.equal(state.state,'conflict','the veto outranks eligibility: never `eligible` beside a refutation');
 // the old split (veto read, then eligibility read) is detectable: reading them separately around an append disagrees, the single statement cannot
 const h=fresh();
 evidence(h.file,{key:key('p2'),...PAGE,root:sha('page2')});
 const first=await readClaimLedgerVeto(h.env.DB,{lid:'AAA1',tmdb:'1'});
 evidence(h.file,{key:key('late2'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('o2')});
 const second=await readClaimLedgerEligibleProof(h.env.DB,{lid:'AAA1',tmdb:'1'});
 assert.equal(first,null);assert.equal(second,true);
 assert.equal((await readClaimLedgerDecision(h.env.DB,{lid:'AAA1',tmdb:'1'})).veto?.verdict,'conflict','the coherent decision sees the refutation');
 void f;
}

{ // no evidence and unknown coverage are `unknown`, never eligible, never absent
 const f=fresh();
 const s=await proof(f);
 assert.equal(s.kind,'relation_proof');assert.equal(s.state,'unknown');noPermission(s);
 evidence(f.file,{key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('a')});
 const r=await proof(f);
 assert.equal(r.state,'unresolved');assert.equal(r.reason,'identity_evidence_restricted');
}

{ // eligible relation proof: an eligible live page check; replay of the same key is one row and the same answer; another proposition is unaffected
 const f=fresh();
 evidence(f.file,{key:key('p'),...PAGE,root:sha('page')});
 const s=await proof(f);
 assert.equal(s.state,'eligible');noPermission(s);
 evidence(f.file,{key:key('p'),...PAGE,root:sha('page')}); // exact replay: the ledger ignores it
 assert.equal(rows(f.file,'SELECT count(*) AS n FROM film_identity_evidence')[0].n,1);
 assert.equal((await proof(f)).state,'eligible');
 assert.equal((await proof(f,{lid:'AAA1',tmdb:'2'})).state,'unknown');
 assert.equal((await proof(f,{lid:'BBB2',tmdb:'1'})).state,'unknown');
 assert.equal(await readClaimLedgerEligibleProof(f.env.DB,{lid:'AAA1',tmdb:'1'}),true,'S2 completion-read parity');
}

{ // a reconstructed or null-root row is never promoted; a short code is not the lid
 const f=fresh();
 evidence(f.file,{key:key('rec'),...PAGE,root:sha('p'),origin:'reconstruction'});
 assert.equal((await proof(f)).state,'unknown');
 evidence(f.file,{key:key('sc'),kind:'letterboxd_short_code',...PAGE,route:'letterboxd_rated_archive',root:sha('sc')});
 assert.equal((await proof(f)).state,'unknown');
 evidence(f.file,{key:key('own-rec'),polarity:'asserts',...OWNER,root:sha('o'),origin:'reconstruction',order:1});
 assert.equal((await proof(f)).state,'unknown');
 assert.equal(await readClaimLedgerEligibleProof(f.env.DB,{lid:'AAA1',tmdb:'1'}),false,'S2 parity: not eligible');
}

{ // conflicts and owner assertions: a verified contradiction is a conflict; an eligible owner assert outranks it as EVIDENCE (still not the admission proof); owner assert against owner refutation is unresolved
 const f=fresh();
 evidence(f.file,{key:key('c'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('other')});
 const c=await proof(f);
 assert.equal(c.state,'conflict');assert.equal(c.reason,'identity_evidence_refuted');
 evidence(f.file,{key:key('owner'),polarity:'asserts',...OWNER,root:sha('intent'),order:2});
 assert.equal((await proof(f)).state,'eligible');
 const g=fresh();
 evidence(g.file,{key:key('or'),polarity:'refutes',...OWNER,root:sha('rej'),order:1});
 evidence(g.file,{key:key('oa'),polarity:'asserts',...OWNER,root:sha('acc'),order:2});
 assert.equal((await proof(g)).state,'unresolved');
 const h=fresh();
 evidence(h.file,{key:key('or2'),polarity:'refutes',...OWNER,root:sha('rej2'),order:1});
 assert.equal((await proof(h)).state,'conflict','an owner refutation alone is a conflict');
}

{ // scoped withdrawal and reinstatement: an odd chain withdraws the proof, an even chain restores it; the single statement agrees with the S2 boolean on every length
 for(const length of [1,2,3,4,6]){
  const f=fresh();
  const target=key('assign'+length);
  evidence(f.file,{key:target,polarity:'asserts',...OWNER,root:sha('assign'+length),order:1});
  let previous=target;
  for(let i=0;i<length;i++){
   const id=key('wd'+length+'-'+i);
   evidence(f.file,{key:id,polarity:'refutes',...OWNER,root:sha('revoke'+length+'-'+i),scope:previous,order:2+i});
   previous=id;
  }
  const s=await proof(f);
  assert.equal(s.state,length%2===1?'unknown':'eligible',`chain ${length}`);
  const decision=await readClaimLedgerDecision(f.env.DB,{lid:'AAA1',tmdb:'1'});
  assert.equal(decision.eligible,await readClaimLedgerEligibleProof(f.env.DB,{lid:'AAA1',tmdb:'1'}),'S2 parity');
  assert.equal(decision.veto?.reason??null,(await readClaimLedgerVeto(f.env.DB,{lid:'AAA1',tmdb:'1'}))?.reason??null,'veto parity');
 }
}

{ // a REAL out-of-order sequence (the AIR-624 fixture): the schema accepts an explicit `seq`, so a withdrawal can sit BELOW its target in seq; the fast walk and the closure answer alike
 const build=seqs=>{
  const f=fresh();
  const assign=key('fwd'),w1=key('fwd-w1'),w2=key('fwd-w2');
  evidence(f.file,{key:assign,polarity:'asserts',...OWNER,root:sha('fwd'),order:1,seq:seqs[0]});
  evidence(f.file,{key:key('fwd-r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('fwd-r'),seq:200});
  evidence(f.file,{key:w1,polarity:'refutes',...OWNER,root:sha('fwd-w1'),scope:assign,order:2,seq:seqs[1]});
  if(seqs[2]!=null)evidence(f.file,{key:w2,polarity:'refutes',...OWNER,root:sha('fwd-w2'),scope:w1,order:3,seq:seqs[2]});
  return f;
 };
 const backwards=build([100,50,null]);
 assert.deepEqual(rows(backwards.file,"SELECT seq FROM film_identity_evidence WHERE evidence_key IN ('"+key('fwd')+"','"+key('fwd-w1')+"') ORDER BY seq").map(row=>row.seq),[50,100],'the withdrawal is stored below its target in seq');
 const withdrawn=await proof(backwards);
 assert.equal(withdrawn.state,'unresolved','the assert is withdrawn wherever it sits in seq, so restricts stands');assert.equal(withdrawn.reason,'identity_evidence_restricted');
 for(const seqs of [[100,50,20],[20,50,100],[50,100,20]]){
  const f=build(seqs);
  const s2=await proof(f);
  assert.equal(s2.state,'eligible','a withdrawn withdrawal restores the proof: '+seqs);
  const decision=await readClaimLedgerDecision(f.env.DB,{lid:'AAA1',tmdb:'1'});
  assert.equal(decision.eligible,await readClaimLedgerEligibleProof(f.env.DB,{lid:'AAA1',tmdb:'1'}),'S2 parity '+seqs);
  assert.equal(decision.veto?.reason??null,(await readClaimLedgerVeto(f.env.DB,{lid:'AAA1',tmdb:'1'}))?.reason??null,'veto parity '+seqs);
 }
}

{ // supersession: a superseded withdrawal no longer withdraws
 const f=fresh();
 const kept=key('kept'),gone=key('gone');
 evidence(f.file,{key:kept,polarity:'asserts',...OWNER,root:sha('kept'),order:1});
 evidence(f.file,{key:gone,polarity:'refutes',...OWNER,root:sha('gone'),scope:kept,order:2});
 assert.equal((await proof(f)).state,'unknown');
 evidence(f.file,{key:key('replacement'),polarity:'asserts',...OWNER,root:sha('replacement'),supersedes:gone,order:3});
 assert.equal((await proof(f)).state,'eligible');
}

{ // invalid input is typed `invalid` for every reader, never a throw and never a read
 const f=fresh();
 for(const pair of [{lid:'',tmdb:'1'},{lid:'AAA1',tmdb:'0'},{lid:'AAA1',tmdb:'abc'},{lid:'a b',tmdb:'1'},{}]){
  assert.equal((await proof(f,pair)).state,'invalid',JSON.stringify(pair));
  assert.equal((await claims(f,pair)).state,'invalid',JSON.stringify(pair));
 }
}

{ // CANONICAL CLAIMS are a different fact from relation evidence: evidence alone is not a verified claim state, and nothing grants permission to mint
 const f=fresh();
 evidence(f.file,{key:key('p'),...PAGE,root:sha('page')});
 assert.equal((await proof(f)).state,'eligible');
 const c=await claims(f);
 assert.equal(c.kind,'canonical_claims');assert.equal(c.state,'missing','evidence-only: nobody holds the ids');noPermission(c);
 assert.equal(rows(f.file,'SELECT count(*) AS n FROM film')[0].n,0,'the reads fabricated no Film');
 // both claims, the admission row and the proof on one owner: verified
 const v=fresh();
 seedFilm(v.file,'film:o',[['tmdb','1'],['letterboxd','AAA1']],'tmdb:1');admit(v.file,'film:o','1','AAA1');
 assert.equal((await claims(v)).state,'incomplete','claims without an in-force proof are incomplete');
 evidence(v.file,{key:key('p'),...PAGE,root:sha('page')});
 const ok=await claims(v);
 assert.equal(ok.state,'verified');assert.equal(ok.owner,'film:o');noPermission(ok);
 // claims held but the relation proof is withdrawn: incomplete again, typed, never fabricated
 evidence(v.file,{key:key('w'),polarity:'refutes',...OWNER,root:sha('w'),scope:key('p'),order:1});
 const gone=await claims(v);
 assert.equal(gone.state,'incomplete','the only proof withdrawn: the claims stay, the proof is missing, typed');assert.equal(gone.proofInForce,false);
}

{ // the ORIGINAL race through the canonical-claims reader and the S2 planner (the present/reuse path): ONE ledger statement, so an append between two ledger reads cannot exist
 const complete=g=>{seedFilm(g.file,'film:o',[['tmdb','1'],['letterboxd','AAA1']],'tmdb:1');admit(g.file,'film:o','1','AAA1');evidence(g.file,{key:key('p'),...PAGE,root:sha('page')});};
 const seen=[];
 const g=fresh({onQuery:text=>{seen.push(text);}});
 complete(g);
 seen.length=0;
 const c=await claims(g);
 assert.equal(c.state,'verified');
 assert.equal(seen.filter(text=>/WITH RECURSIVE/.test(text)).length,1,'readClaimState: one ledger reduction in total');
 seen.length=0;
 const plan=await planUnifiedAdmission(g.env,{tmdb:'1',lid:'AAA1'});
 assert.equal(plan.outcome,'present');assert.equal(plan.proved,true);
 assert.equal(seen.filter(text=>/WITH RECURSIVE/.test(text)).length,1,'S2 planner: one ledger reduction in total');
 // a refutation appended immediately AFTER the ledger statement ran cannot leave the answer half-refuted: the planner answers from the one snapshot (`present`), and the NEXT read sees the refutation
 let ran=false,appended=false;
 const h=fresh({onQuery:async text=>{if(appended)return;if(ran){appended=true;evidence(h.file,{key:key('late'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('o')});return;}if(/WITH RECURSIVE/.test(text))ran=true;}});
 complete(h);
 const before=await planUnifiedAdmission(h.env,{tmdb:'1',lid:'AAA1'});
 assert.equal(before.outcome,'present','the answer is one coherent snapshot');
 if(!appended)evidence(h.file,{key:key('late'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('o')});
 const after=await planUnifiedAdmission(h.env,{tmdb:'1',lid:'AAA1'});
 assert.equal(after.outcome,'conflict');assert.equal(after.reason,'ledger_refuted');
 assert.equal((await claims(h)).state,'conflict');
 // the same through the commit's shortcut input: an advisory read, the commit batch re-asserts inside the fenced write (S2 tests prove the assertions)
 assert.match(fs.readFileSync('src/film-admission-unified.js','utf8'),/ADVISORY read, not a[\s/]+concurrency fence/);
}

{ // conflicts of OWNERS are S2's own checks, read as typed states: two owners, an untrusted holder, a retired movie id, a second trusted value, a veto refutation
 const cases=[
  ['two owners',f=>{seedFilm(f.file,'film:a',[['tmdb','1']]);seedFilm(f.file,'film:b',[['letterboxd','AAA1']]);},'split_owners'],
  ['untrusted holder',f=>seedFilm(f.file,'film:a',[['tmdb','1',0,0]]),'claim_held_untrusted_or_conflicting'],
  ['conflicting holder',f=>seedFilm(f.file,'film:a',[['tmdb','1',1,1]]),'claim_held_untrusted_or_conflicting'],
  ['retired movie id',f=>{seedFilm(f.file,'film:a',[['tmdb','1']]);sqlite(f.file,RETIRE);},'tmdb_retired'],
  ['second trusted value',f=>seedFilm(f.file,'film:a',[['tmdb','1'],['letterboxd','OTHER']]),'second_trusted_value'],
  ['veto refutation',f=>{seedFilm(f.file,'film:a',[['tmdb','1'],['letterboxd','AAA1']],'tmdb:1');evidence(f.file,{key:key('c'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('o')});},'ledger_refuted'],
 ];
 for(const [label,arrange,reason] of cases){
  const f=fresh();arrange(f);
  const c=await claims(f);
  assert.equal(c.state,'conflict',label);assert.equal(c.reason,reason,label);noPermission(c);
 }
 const partial=fresh();
 seedFilm(partial.file,'film:a',[['tmdb','1']],'tmdb:1');
 evidence(partial.file,{key:key('p'),...PAGE,root:sha('page')});
 const c=await claims(partial);
 assert.equal(c.state,'incomplete');assert.deepEqual([...c.missing],['letterboxd'],'a missing lid claim is typed missing, never manufactured');
 assert.equal(rows(partial.file,"SELECT count(*) AS n FROM film_external_id WHERE scheme='letterboxd'")[0].n,0);
 const unproved=fresh();
 seedFilm(unproved.file,'film:a',[['tmdb','1'],['letterboxd','AAA1']],'tmdb:1');
 evidence(unproved.file,{key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('a')});
 const u=await claims(unproved);
 assert.equal(u.state,'unresolved');assert.equal(u.reason,'not_proved');
}

{ // the ledger is not installed at an older schema: typed `unavailable` for every reader; a damaged schema fails closed
 const old=build(files.filter(name=>name<'0041'));
 sqlite(old,OPEN);
 const env={DB:d1Standin(old)};
 for(const read of [readRelationProof,readClaimState]){
  const s=await read(env,{lid:'AAA1',tmdb:'1'});
  assert.equal(s.state,'unavailable');assert.equal(s.reason,'ledger_absent');noPermission(s);
 }
 const f=fresh();
 sqlite(f.file,'DROP TABLE film_identity_evidence');
 await expectCode(proof(f),'film_person_unavailable');
 await expectCode(claims(f),'film_person_unavailable');
 await expectCode(readRelationProof({},{lid:'AAA1',tmdb:'1'}),'film_person_unavailable');
}

{ // the readers write nothing and call nothing external
 const f=fresh();
 evidence(f.file,{key:key('p'),...PAGE,root:sha('page')});
 seedFilm(f.file,'film:o',[['tmdb','1'],['letterboxd','AAA1']],'tmdb:1');admit(f.file,'film:o','1','AAA1');
 const snap=()=>JSON.stringify([rows(f.file,'SELECT * FROM film_identity_evidence'),rows(f.file,'SELECT * FROM canonical_write_receipt'),rows(f.file,'SELECT * FROM film'),rows(f.file,'SELECT * FROM film_external_id'),rows(f.file,'SELECT * FROM film_rated_admission')]);
 const before=snap();
 const fetches=[];const real=globalThis.fetch;globalThis.fetch=(...args)=>{fetches.push(args);throw new Error('network is forbidden');};
 try{for(let i=0;i<3;i++){await proof(f);await claims(f);await readRefusalState(f.env,{proposition:{scheme:'tmdb_movie',id:'1'}});}}finally{globalThis.fetch=real;}
 assert.equal(snap(),before);assert.equal(fetches.length,0);
}

{ // typed refusal contract (S3a shape, S3c family): the shape is validated, no key is defined here, an UNINSTALLED family answers an explicit `unavailable`, an INSTALLED one `none_recorded`
 const base={proposition:{scheme:'tmdb_movie',id:'603'},answerClass:'refused',observedAt:'2026-12-05T10:00:00Z',ruleVersion:'refusal-v1',digest:sha('answer'),route:'watchlist_admission',sourceScope:'epoch:1'};
 assert.equal(propositionOf({scheme:'tmdb_movie',id:603}).key,'proposition:tmdb_movie:603');
 for(const answerClass of ANSWER_CLASSES){
  const r=refusalOf({...base,answerClass});
  assert.equal(r.state,'refusal');assert.ok(!('key' in r),'the ledger owns the key');noPermission(r);
 }
 for(const bad of [{...base,answerClass:'absent'},{...base,observedAt:'yesterday'},{...base,ruleVersion:''},{...base,digest:'xyz'},{...base,proposition:{scheme:'film',id:'1'}},{...base,proposition:{scheme:'tmdb_movie',id:'0'}},null]){
  assert.throws(()=>refusalOf(bad),error=>error.code==='identity_evidence_state_invalid');
 }
 // the schema before 0061 (the ledger exists, the family does not): explicit `unavailable`, never "no refusal"; nothing is planned or written
 const v60=build(files.filter(name=>name<'0061'));sqlite(v60,OPEN);
 const old={env:{DB:d1Standin(v60)},file:v60};
 const unread=await readRefusalState(old.env,{proposition:base.proposition});
 assert.equal(unread.state,'unavailable');assert.equal(unread.reason,'refusal_family_not_installed');
 const unplanned=await planRefusalWrite(old.env,base);
 assert.equal(unplanned.state,'unavailable');assert.equal(unplanned.reason,'refusal_family_not_installed');
 assert.equal(rows(old.file,'SELECT count(*) AS n FROM film_identity_evidence')[0].n,0,'nothing was written');
 // the old ledger really cannot hold a unary refusal row
 assert.throws(()=>sqlite(old.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,polarity,route,method,source_root,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('x')+"',NULL,'tmdb_movie','603','lookup_answer','restricts','letterboxd_export_import','page_check','"+sha('a')+"','2026-12-05T10:00:00Z','live','r','2026-12-05T10:00:00Z')"));
 const ancient=build(files.filter(name=>name<'0041'));sqlite(ancient,OPEN);
 assert.equal((await readRefusalState({DB:d1Standin(ancient)},{proposition:base.proposition})).reason,'ledger_absent');
 // the installed family (the full chain): a typed read, a typed plan, and still nothing written by either
 const f=fresh();
 const read=await readRefusalState(f.env,{proposition:base.proposition});
 assert.equal(read.state,'none_recorded');assert.equal(read.current,false);noPermission(read);
 assert.equal((await readRefusalState(f.env,{proposition:{scheme:'film',id:'1'}})).state,'invalid');
 const write=await planRefusalWrite(f.env,base);
 assert.equal(write.state,'planned');assert.match(write.evidenceKey,/^[0-9a-f]{64}$/);
 assert.equal((await planRefusalWrite(f.env,{...base,answerClass:'timeout'})).state,'not_recorded','a temporary answer is never a row');
 await assert.rejects(planRefusalWrite(f.env,{...base,digest:'bad'}),error=>error.code==='identity_evidence_state_invalid');
 await assert.rejects(planRefusalWrite(f.env,{...base,sourceScope:undefined}),error=>error.code==='identity_evidence_state_invalid');
 assert.equal(rows(f.file,'SELECT count(*) AS n FROM film_identity_evidence')[0].n,0,'nothing was written');
 assert.deepEqual([...REFUSAL_STATES],['unavailable','invalid','none_recorded','recorded','conflict']);
}

{ // a disabled proven_absent can be neither built nor read as proof, and its validity contract fails closed
 assert.throws(()=>provenAbsentOf({proposition:{scheme:'tmdb_movie',id:'603'},ruleVersion:'any',observedAt:'2026-12-05T10:00:00Z',digest:sha('x')}),error=>error.reason==='proven_absent_rule_not_enabled');
 const forged={state:'proven_absent',proposition:propositionOf({scheme:'tmdb_movie',id:'603'}),ruleVersion:'forged',observedAt:'2026-12-05T10:00:00Z',digest:sha('x')};
 const calm={currentRuleVersion:'forged',upstreamCoverageChanged:false,importPolicyChanged:false,tmdbReclassified:false,ownerRequest:false,laterVerifiedRelation:false,scopedWithdrawal:false};
 const out=absenceValidity(forged,calm);
 assert.equal(out.valid,false);assert.deepEqual(out.reasons,['proof_rule_not_enabled']);
 assert.deepEqual(absenceValidity({state:'refusal'},calm),{valid:false,reasons:['not_proven_absent']});
 // no reader ever answers `proven_absent`
 const f=fresh();
 for(const result of [await proof(f),await claims(f),await readRefusalState(f.env,{proposition:{scheme:'tmdb_movie',id:'1'}})])assert.notEqual(result.state,'proven_absent');
}

{ // the validity contract names every invalidation, and a missing fact is unknown and invalidates
 const absence={state:'proven_absent',ruleVersion:'r1'};
 const calm={currentRuleVersion:'r1',upstreamCoverageChanged:false,importPolicyChanged:false,tmdbReclassified:false,ownerRequest:false,laterVerifiedRelation:false,scopedWithdrawal:false};
 const flags={upstreamCoverageChanged:'upstream_coverage_changed',importPolicyChanged:'import_policy_changed',tmdbReclassified:'tmdb_reclassified',ownerRequest:'owner_request',laterVerifiedRelation:'later_verified_relation',scopedWithdrawal:'scoped_withdrawal'};
 const covered=new Set(['rule_version_changed']);
 assert.ok(absenceValidity(absence,{...calm,currentRuleVersion:'r2'}).reasons.includes('rule_version_changed'));
 for(const [flag,reason] of Object.entries(flags)){
  assert.ok(absenceValidity(absence,{...calm,[flag]:true}).reasons.includes(reason),reason);
  assert.ok(absenceValidity(absence,{...calm,[flag]:undefined}).reasons.includes(reason+'_unknown'),reason+' unknown');
  covered.add(reason);
 }
 assert.deepEqual([...covered].sort(),[...VALIDITY_REASONS].sort());
}

assert.deepEqual([...PROOF_STATES],['eligible','conflict','unresolved','unknown','invalid','unavailable']);
assert.deepEqual([...CLAIM_STATES],['verified','incomplete','missing','conflict','unresolved','invalid','unavailable']);
console.log('identity-evidence-state: ok');
