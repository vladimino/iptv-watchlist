// AIR-823 / ADR 0241 slice S3 (DORMANT): the typed evidence family and its read-only reader (src/identity-evidence-state.js), on the real migrations (a sqlite D1 stand-in)
// and the shared AIR-624 reduction. Offline: no Worker, network, R2 or production, and nothing here calls the module from a live path.
// Covered: verified vs no evidence vs unknown coverage, replay and the exact deterministic key, scoped withdrawal and reinstatement, supersession, conflicts, a reconstructed
// or null-root row that is never promoted, validity invalidation of a future absence rule, a disabled `proven_absent` that never authorizes a mint, a missing and a damaged
// schema that fail closed, a read that writes nothing, and parity with the S2 completion read.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {ANSWER_CLASSES,PROVEN_ABSENT_RULES,READ_STATES,VALIDITY_REASONS,absenceValidity,authorizesMint,isProofOfAbsence,propositionOf,provenAbsentOf,readEvidenceState,refusalKeyOf,refusalOf} from '../src/identity-evidence-state.js';
import {readClaimLedgerEligibleProof} from '../src/claim-ledger-veto.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-evidence-state-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const build=names=>{const file=path.join(root,'t-'+names.length+'.sqlite');sqlite(file,names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));return file;};
const template=build(files);
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
let copies=0;
const fresh=()=>{const file=path.join(root,'f-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);return {file,env:{DB:d1Standin(file)}};};
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const FID='film:tmdb:1',U='2026-11-01T00:00:00.000Z';
function evidence(file,{key,kind='letterboxd_lid',value='AAA1',objectValue='1',polarity,route,method,root:source='root-live',scope=null,supersedes=null,origin='live',order=null}){
 const run=origin==='reconstruction'?"'run-1','record-1'":'NULL,NULL';
 sqlite(file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at,source_order) VALUES ("
  +[q(key),q(FID),q(kind),q(value),q('same_work'),q('tmdb_movie'),q(objectValue),q(polarity),q(route),q(method),q(source),q(scope),q(supersedes),origin==='live'?q(U):'NULL',q(origin),run,q('req-'+key),q(U),order==null?'NULL':String(order)].join(',')+")");
}
const key=label=>sha(label);
const read=(f,pair={lid:'AAA1',tmdb:'1'})=>readEvidenceState(f.env,pair);
const PAGE={polarity:'asserts',route:'ratings_diary',method:'page_check'};
const OWNER={route:'owner_action',method:'owner_statement'};
const expectCode=async(promise,code)=>assert.rejects(promise,error=>{assert.equal(error.code,code,String(error?.stack||error));return true;});

assert.ok(!fs.readFileSync('build.mjs','utf8').includes('identity-evidence-state'),'the Worker bundle does not include the dormant evidence state');
assert.ok(!/film_identity_evidence/.test(fs.readFileSync('src/identity-evidence-state.js','utf8').replace(/\/\/.*$/gm,'')),'the module does not name the ledger table (ADR 0213 decision 8)');
assert.deepEqual([...PROVEN_ABSENT_RULES],[],'no proven_absent rule is enabled');

{ // no evidence and unknown coverage are `unknown`, never verified, never absent
 const f=fresh();
 const s=await read(f);
 assert.equal(s.state,'unknown');assert.equal(s.eligible,false);assert.equal(authorizesMint(s),false);
 evidence(f.file,{key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('a')});
 const r=await read(f);
 assert.equal(r.state,'unresolved');assert.equal(r.reason,'identity_evidence_restricted');assert.equal(authorizesMint(r),false);
}

{ // verified: an eligible live page check; replay of the same key is one row and the same answer; another proposition is unaffected
 const f=fresh();
 evidence(f.file,{key:key('p'),...PAGE,root:sha('page')});
 const s=await read(f);
 assert.equal(s.state,'verified');assert.equal(s.eligible,true);assert.equal(authorizesMint(s),true);
 evidence(f.file,{key:key('p'),...PAGE,root:sha('page')}); // exact replay: the ledger ignores it
 assert.equal(rows(f.file,'SELECT count(*) AS n FROM film_identity_evidence')[0].n,1);
 assert.equal((await read(f)).state,'verified');
 assert.equal((await read(f,{lid:'AAA1',tmdb:'2'})).state,'unknown');
 assert.equal((await read(f,{lid:'BBB2',tmdb:'1'})).state,'unknown');
 assert.equal(await readClaimLedgerEligibleProof(f.env.DB,{lid:'AAA1',tmdb:'1'}),true,'S2 completion read parity');
}

{ // a reconstructed or null-root row is never promoted; a short code is not the lid
 const f=fresh();
 evidence(f.file,{key:key('rec'),...PAGE,root:sha('p'),origin:'reconstruction'});
 assert.equal((await read(f)).state,'unknown');
 evidence(f.file,{key:key('sc'),kind:'letterboxd_short_code',...PAGE,route:'letterboxd_rated_archive',root:sha('sc')});
 assert.equal((await read(f)).state,'unknown');
 evidence(f.file,{key:key('own-rec'),polarity:'asserts',...OWNER,root:sha('o'),origin:'reconstruction',order:1});
 const s=await read(f);
 assert.equal(s.state,'unknown');assert.equal(authorizesMint(s),false);
 assert.equal(await readClaimLedgerEligibleProof(f.env.DB,{lid:'AAA1',tmdb:'1'}),false,'S2 parity: not eligible');
}

{ // conflicts: a verified contradiction is a conflict; an eligible owner assert outranks it; owner assert against owner refutation is unresolved
 const f=fresh();
 evidence(f.file,{key:key('c'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('other')});
 const c=await read(f);
 assert.equal(c.state,'conflict');assert.equal(c.reason,'identity_evidence_refuted');assert.equal(authorizesMint(c),false);
 evidence(f.file,{key:key('owner'),polarity:'asserts',...OWNER,root:sha('intent'),order:2});
 assert.equal((await read(f)).state,'verified');
 const g=fresh();
 evidence(g.file,{key:key('or'),polarity:'refutes',...OWNER,root:sha('rej'),order:1});
 evidence(g.file,{key:key('oa'),polarity:'asserts',...OWNER,root:sha('acc'),order:2});
 assert.equal((await read(g)).state,'unresolved');
}

{ // scoped withdrawal and reinstatement: an odd chain withdraws the proof, an even chain restores it
 for(const length of [1,2,3]){
  const f=fresh();
  const target=key('assign'+length);
  evidence(f.file,{key:target,polarity:'asserts',...OWNER,root:sha('assign'+length),order:1});
  let previous=target;
  for(let i=0;i<length;i++){
   const id=key('wd'+length+'-'+i);
   evidence(f.file,{key:id,polarity:'refutes',...OWNER,root:sha('revoke'+length+'-'+i),scope:previous,order:2+i});
   previous=id;
  }
  const s=await read(f);
  assert.equal(s.state,length%2===1?'unknown':'verified',`chain ${length}`);
  assert.equal(authorizesMint(s),length%2===0);
  assert.equal(await readClaimLedgerEligibleProof(f.env.DB,{lid:'AAA1',tmdb:'1'}),length%2===0,'S2 parity');
 }
}

{ // supersession: a superseded withdrawal no longer withdraws
 const f=fresh();
 const kept=key('kept'),gone=key('gone');
 evidence(f.file,{key:kept,polarity:'asserts',...OWNER,root:sha('kept'),order:1});
 evidence(f.file,{key:gone,polarity:'refutes',...OWNER,root:sha('gone'),scope:kept,order:2});
 assert.equal((await read(f)).state,'unknown');
 evidence(f.file,{key:key('replacement'),polarity:'asserts',...OWNER,root:sha('replacement'),supersedes:gone,order:3});
 assert.equal((await read(f)).state,'verified');
}

{ // invalid input is typed `invalid`, never a throw and never a read
 const f=fresh();
 for(const pair of [{lid:'',tmdb:'1'},{lid:'AAA1',tmdb:'0'},{lid:'AAA1',tmdb:'abc'},{lid:'a b',tmdb:'1'},{}]){
  const s=await read(f,pair);
  assert.equal(s.state,'invalid',JSON.stringify(pair));assert.equal(authorizesMint(s),false);
 }
}

{ // the ledger is not installed at an older schema: typed `unavailable`; a damaged schema fails closed
 const old=build(files.filter(name=>name<'0041'));
 sqlite(old,OPEN);
 const s=await readEvidenceState({DB:d1Standin(old)},{lid:'AAA1',tmdb:'1'});
 assert.equal(s.state,'unavailable');assert.equal(s.reason,'ledger_absent');assert.equal(authorizesMint(s),false);
 const f=fresh();
 sqlite(f.file,'DROP TABLE film_identity_evidence');
 await expectCode(read(f),'film_person_unavailable');
 await expectCode(readEvidenceState({},{lid:'AAA1',tmdb:'1'}),'film_person_unavailable');
}

{ // the reader writes nothing and calls nothing external
 const f=fresh();
 evidence(f.file,{key:key('p'),...PAGE,root:sha('page')});
 const snap=()=>JSON.stringify([rows(f.file,'SELECT * FROM film_identity_evidence'),rows(f.file,'SELECT * FROM canonical_write_receipt'),rows(f.file,'SELECT * FROM film')]);
 const before=snap();
 const fetches=[];const real=globalThis.fetch;globalThis.fetch=(...args)=>{fetches.push(args);throw new Error('network is forbidden');};
 try{for(let i=0;i<3;i++)await read(f);}finally{globalThis.fetch=real;}
 assert.equal(snap(),before);assert.equal(fetches.length,0);
}

{ // typed refusal: deterministic key, typed classes, never proof of absence or a mint
 const base={proposition:{scheme:'tmdb_movie',id:'603'},answerClass:'refused',observedAt:'2026-12-05T10:00:00Z',ruleVersion:'refusal-v1',digest:sha('answer')};
 const a=await refusalKeyOf(base);
 assert.equal(a,await refusalKeyOf({...base,observedAt:'2026-12-06T10:00:00Z'}),'the observation time is not part of the key');
 assert.notEqual(a,await refusalKeyOf({...base,answerClass:'not_found'}));
 assert.notEqual(a,await refusalKeyOf({...base,ruleVersion:'refusal-v2'}));
 assert.notEqual(a,await refusalKeyOf({...base,proposition:{scheme:'tmdb_movie',id:'604'}}));
 assert.notEqual(a,await refusalKeyOf({...base,digest:sha('other')}));
 assert.equal(propositionOf({scheme:'tmdb_movie',id:603}).key,'proposition:tmdb_movie:603');
 for(const answerClass of ANSWER_CLASSES){
  const r=refusalOf({...base,answerClass});
  assert.equal(authorizesMint(r),false,answerClass);assert.equal(isProofOfAbsence(r),false,answerClass);assert.equal(r.state,'refusal');
 }
 for(const bad of [{...base,answerClass:'absent'},{...base,observedAt:'yesterday'},{...base,ruleVersion:''},{...base,digest:'xyz'},{...base,proposition:{scheme:'film',id:'1'}},{...base,proposition:{scheme:'tmdb_movie',id:'0'}},null]){
  assert.throws(()=>refusalOf(bad),error=>error.code==='identity_evidence_state_invalid');
 }
}

{ // a disabled proven_absent can be neither built nor read as proof, and its validity contract fails closed
 assert.throws(()=>provenAbsentOf({proposition:{scheme:'tmdb_movie',id:'603'},ruleVersion:'any',observedAt:'2026-12-05T10:00:00Z',digest:sha('x')}),error=>error.reason==='proven_absent_rule_not_enabled');
 const forged={state:'proven_absent',proposition:propositionOf({scheme:'tmdb_movie',id:'603'}),ruleVersion:'forged',observedAt:'2026-12-05T10:00:00Z',digest:sha('x')};
 assert.equal(authorizesMint(forged),false);
 const calm={currentRuleVersion:'forged',upstreamCoverageChanged:false,importPolicyChanged:false,tmdbReclassified:false,ownerRequest:false,laterVerifiedRelation:false,scopedWithdrawal:false};
 const out=absenceValidity(forged,calm);
 assert.equal(out.valid,false);assert.deepEqual(out.reasons,['proof_rule_not_enabled']);
 assert.deepEqual(absenceValidity({state:'refusal'},calm),{valid:false,reasons:['not_proven_absent']});
}

{ // the validity contract names every invalidation, and a missing fact is unknown and invalidates
 const absence={state:'proven_absent',ruleVersion:'r1'};
 const calm={currentRuleVersion:'r1',upstreamCoverageChanged:false,importPolicyChanged:false,tmdbReclassified:false,ownerRequest:false,laterVerifiedRelation:false,scopedWithdrawal:false};
 const flags={upstreamCoverageChanged:'upstream_coverage_changed',importPolicyChanged:'import_policy_changed',tmdbReclassified:'tmdb_reclassified',ownerRequest:'owner_request',laterVerifiedRelation:'later_verified_relation',scopedWithdrawal:'scoped_withdrawal'};
 const covered=new Set(['rule_version_changed']);
 assert.deepEqual(absenceValidity(absence,{...calm,currentRuleVersion:'r2'}).reasons.filter(r=>r==='rule_version_changed'),['rule_version_changed']);
 for(const [flag,reason] of Object.entries(flags)){
  assert.ok(absenceValidity(absence,{...calm,[flag]:true}).reasons.includes(reason),reason);
  assert.ok(absenceValidity(absence,{...calm,[flag]:undefined}).reasons.includes(reason+'_unknown'),reason+' unknown');
  covered.add(reason);
 }
 assert.deepEqual([...covered].sort(),[...VALIDITY_REASONS].filter(r=>r!=='rule_version_changed').concat('rule_version_changed').sort());
}

assert.deepEqual([...READ_STATES],['verified','unresolved','conflict','unknown','invalid','unavailable']);
console.log('identity-evidence-state: ok');
