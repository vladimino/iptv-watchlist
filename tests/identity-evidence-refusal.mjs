// AIR-831 / ADR 0241 slice S3c (DORMANT): the typed refusal writer (src/identity-evidence-refusal.js) and reader (`readRefusalState`) of the `lookup_answer` family, on the REAL migration chain through 0061 (a sqlite D1 stand-in),
// the real fenced canonical batch, the real receipts and operation-key protocol, the AIR-624 reduction and S2's plan. Offline: no Worker, network, R2 or production, and nothing here calls the module from a live path.
// Covered: the key (one normalizer, v1 keys frozen, every key input), explicit policy refusal vs rejected transient answers, exact replay (keep-first), changed digest / rule version / epoch / route, same-rule supersession only,
// scoped withdrawal and reinstatement (even / odd chains, a non-topological `seq`, a cycle failing closed), the own-attempt fence (stale, foreign, expired attempt, moved or closed admission marker, closed Film/Person marker, a
// key that is not the proposition's), the typed release of the caller's hold, a lost reply settled by readback, a concurrent race, the typed states (none_recorded, recorded, conflict, unavailable, invalid, damaged schema), and
// that no refusal ever creates a Film, claim, admission row, receipt or proof, enables a rule, makes a call, or changes the same_work reduction.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {evidenceKeyOf,planIdentityEvidence} from '../src/identity-evidence.js';
import * as REFUSAL_MODULE from '../src/identity-evidence-refusal.js';
import {ANSWER_CLASSES,REFUSAL_RELEASE,commitRefusal,propositionOf,refusalInsertStatement,planRefusalRow,planRefusalWithdrawal,reconcileRefusal,recordRefusal,refusalFamilyStatus,refusalReleasedOk,readRefusalRow,refusalStatements} from '../src/identity-evidence-refusal.js';
import {PROVEN_ABSENT_RULES,planRefusalWrite,readClaimState,readRefusalState,readRelationProof} from '../src/identity-evidence-state.js';
import {claimLedgerReasonSql,readClaimLedgerLookup,readClaimLedgerVeto} from '../src/claim-ledger-veto.js';
import {planUnifiedAdmission,UNIFIED_ADMISSION_ORIGIN,keyOfScheme} from '../src/film-admission-unified.js';
import {FILM_ADMISSION_OPERATION} from '../src/canonical-rated-admission-producer.js';
import {runOperationKey} from '../src/receipt-operation-key.js';
import {readAdmissionAuthority} from '../src/letterboxd-admission-authority.js';
import {RETRY_POLICY} from '../src/canonical-receipts.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-refusal-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
let builds=0;
const build=names=>{const file=path.join(root,'t-'+(builds++)+'.sqlite');sqlite(file,names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));return file;};
const template=build(files);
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
const now=()=>new Date().toISOString();
const sha=text=>crypto.createHash('sha256').update(String(text)).digest('hex');
const code=expected=>error=>{assert.equal(error.code,expected,String(error?.stack||error));return true;};
const ledger=file=>rows(file,'SELECT seq,evidence_key,film_id,subject_kind,subject_value,relation,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,observed_at,request_id,answer_class,rule_version FROM film_identity_evidence ORDER BY seq');
const families=file=>rows(file,"SELECT * FROM film_identity_evidence WHERE relation='lookup_answer' ORDER BY seq");
const films=file=>rows(file,'SELECT id FROM film ORDER BY id').map(row=>row.id);
const receipts=file=>rows(file,'SELECT request_id,state,operation_key,target_id,error_class,attempts FROM canonical_write_receipt ORDER BY created_at,request_id');
// the rest of the database a refusal must never touch
const others=file=>JSON.stringify([rows(file,'SELECT * FROM film'),rows(file,'SELECT * FROM film_external_id'),rows(file,'SELECT * FROM film_rated_admission'),rows(file,'SELECT * FROM film_alias'),rows(file,'SELECT * FROM canonical_revision'),
 rows(file,"SELECT * FROM film_identity_evidence WHERE relation<>'lookup_answer'")]);

const TMDB={scheme:'tmdb_movie',id:'603'},LID={scheme:'letterboxd_lid',id:'Ab1'};
const REFUSED=(over={})=>({proposition:TMDB,answerClass:'refused',digest:sha('answer-1'),ruleVersion:'refusal-v1',observedAt:'2026-12-05T10:00:00.000Z',route:'watchlist_admission',sourceScope:'epoch:1',...over});
const keyFor=proposition=>keyOfScheme(proposition.scheme==='letterboxd_lid'?'lid':'tmdb',proposition.id);

// The caller's own hold: the S2 operation-key reservation (`admission:<scheme>:<id>`) whose `run` receives the owned attempt. `body(mark)` is the caller's work inside the hold; it returns what `run` returns (RELEASE settles the hold).
// -> {ran, requestId, mark}. The hold's target is the lid-only / mint spelling that is reserved and never written (S2's own hold): the refusal does not use it as a Film.
async function hold(env,proposition,body,{policy=RETRY_POLICY,key=keyFor(proposition)}={}){
 let mark=null;
 const ran=await runOperationKey(env,{origin:UNIFIED_ADMISSION_ORIGIN,operationKey:key,now,policy},{
  validate:async()=>'historical',
  decide:async()=>({kind:'reserve',request:{operation:FILM_ADMISSION_OPERATION,target:{kind:'film',id:proposition.scheme==='letterboxd_lid'?'film:lb:'+proposition.id:'film:tmdb:'+proposition.id},expectedRevision:0,digest:sha('hold:'+key),source:sha('hold:'+key)},
   write:{atomic:true,readback:async()=>null,revalidate:async()=>'stale',run:async ctx=>{mark={requestId:ctx.requestId,attempt:ctx.attempt,operationKey:key};return body(mark);}}}),
 });
 return {ran,mark,requestId:mark?.requestId};
}
// A hold whose negative body can NEVER swallow an assertion: an error of the body is rethrown after the hold settles, and a sentinel proves the body ran to its end (so no assertion was skipped).
async function scoped(env,proposition,body,{released=true}={}){
 let ran=false,thrown=null;
 const held=await hold(env,proposition,async mark=>{try{await body(mark);ran=true;}catch(error){thrown=error;}return REFUSAL_RELEASE;});
 if(thrown)throw thrown;
 assert.ok(ran,'the negative body ran to its end');
 // a moved Film/Person fence also moves the hold's own release (it may stay unconfirmed): only the cases that move a fence skip this check
 if(released)assert.ok(refusalReleasedOk(held.ran.outcome),'the hold settled by its typed release: '+JSON.stringify(held.ran));
 return held;
}
// A hold whose attempt window REALLY elapses on the database clock (a 1 ms window and a pause): the body runs after the deadline. The hold itself must raise nothing.
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function expiring(env,proposition,body){
 let ran=false,thrown=null,settle=null;
 try{await hold(env,proposition,async mark=>{try{await sleep(40);await body(mark);ran=true;}catch(error){thrown=error;}return REFUSAL_RELEASE;},{policy:{...RETRY_POLICY,attemptWindowMs:1}});}
 catch(error){settle=error;}
 if(thrown)throw thrown;
 assert.ok(ran,'the expired-attempt body ran to its end');
 assert.equal(settle,null,'the hold itself raised nothing (an expired attempt is settled inside the receipt protocol): '+String(settle?.stack||settle));
 return settle;
}
// The next submitted batch that carries the refusal insert runs `before()` (a real state transition) and then either is lost (the reply never arrives, nothing ran) or runs.
const intercept=(f,{before=()=>{},lose=true}={})=>{
 const real=f.db.batch.bind(f.db);const seen={sent:0,batches:0,moved:0};
 f.db.batch=async statements=>{
  seen.batches++;
  if(statements.some(item=>/INSERT INTO film_identity_evidence/i.test(item.text))){seen.sent++;before();seen.moved++;if(lose)throw new Error('connection lost');}
  return real(statements);
 };
 return seen;
};
const write=(f,input,over={})=>{let result=null;return hold(f.env,input.proposition||input.subject||TMDB,async mark=>{result=await recordRefusal(f.env,{...input,mark:{...mark,...over},now});return REFUSAL_RELEASE;}).then(held=>({...held,result}));};

// ===== 1. pure: the key is the ledger's own, v1 keys are frozen, every key input matters =====
{
 // the v1 keys of the older families are byte for byte what the HEAD code before this slice produced
 const v1={subject:{kind:'letterboxd_lid',value:'AAA1'},relation:'same_work',object:{kind:'tmdb_movie',value:'603'},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:'a'.repeat(64),observedAt:'2026-12-05T10:00:00Z'};
 assert.equal(await evidenceKeyOf(v1),'9a9c1c1d022388f2fc830edece7253dd0f7d7073a4cfbacf271e91aee037034d','v1 key unchanged (page check)');
 assert.equal(await evidenceKeyOf({...v1,polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',sourceScope:'scope:a'}),'6712e3d3d2f15c2c0eb2e1b1377db5ef2dc875df2c450c669c2d92d276c1f6bd','v1 key unchanged (inferred import)');
 const base=await planRefusalRow(REFUSED());
 assert.equal(base.kind,'answer');assert.equal(base.proposition.key,'proposition:tmdb_movie:603');
 assert.match(base.evidenceKey,/^[0-9a-f]{64}$/);
 assert.equal(base.evidenceKey,await evidenceKeyOf(base.row),'one normalizer, one key');
 assert.equal(base.row.relation,'lookup_answer');assert.equal(base.row.objectKind,null);
 // inputs that are NOT in the key: the observation time and the source reference (same refusal, same digest, same rule and epoch = one row)
 assert.equal((await planRefusalRow(REFUSED({observedAt:'2027-01-01T00:00:00.000Z',sourceRef:'other-reference'}))).evidenceKey,base.evidenceKey);
 // every key input: proposition, digest, rule version, coverage epoch, route, supersession
 const keys=new Set([base.evidenceKey]);
 for(const over of [{proposition:{scheme:'tmdb_movie',id:'604'}},{proposition:LID},{digest:sha('answer-2')},{ruleVersion:'refusal-v2'},{sourceScope:'epoch:2'},{route:'ratings_diary'},{supersedesKey:sha('earlier')}]){
  const plan=await planRefusalRow(REFUSED(over));
  assert.ok(!keys.has(plan.evidenceKey),'a different '+Object.keys(over)[0]+' is a different row');keys.add(plan.evidenceKey);
 }
 // the scoped withdrawal: its key covers the row it withdraws
 const w1=await planRefusalWithdrawal({proposition:TMDB,withdrawsKey:base.evidenceKey,method:'owner_statement',route:'owner_action',digest:sha('stmt'),observedAt:'2026-12-05T11:00:00Z'});
 const w2=await planRefusalWithdrawal({proposition:TMDB,withdrawsKey:sha('another'),method:'owner_statement',route:'owner_action',digest:sha('stmt'),observedAt:'2026-12-05T11:00:00Z'});
 assert.equal(w1.kind,'withdrawal');assert.notEqual(w1.evidenceKey,w2.evidenceKey);assert.ok(!keys.has(w1.evidenceKey));
 // rejected shapes: nothing outside the closed family is a plan
 for(const [label,bad] of [['transient class',{answerClass:'timeout'}],['unknown class',{answerClass:'absent'}],['short digest',{digest:'abc'}],['uppercase digest',{digest:sha('x').toUpperCase()}],['no rule version',{ruleVersion:''}],['no epoch',{sourceScope:undefined}],
  ['no route',{route:undefined}],['alias bridge route',{route:'ratings_alias_bridge'}],['owner route on an answer',{route:'owner_action'}],['unknown route',{route:'unknown'}],['film proposition',{proposition:{scheme:'film',id:'1'}}],['zero id',{proposition:{scheme:'tmdb_movie',id:'0'}}],
  ['tv scheme',{proposition:{scheme:'tmdb_tv',id:'1'}}],['leading zero',{proposition:{scheme:'tmdb_movie',id:'0603'}}],['bad lid',{proposition:{scheme:'letterboxd_lid',id:'bad id'}}],['no time',{observedAt:undefined}],['bad time',{observedAt:'yesterday'}],['bad supersession',{supersedesKey:'zz'}]])
  await assert.rejects(()=>planRefusalRow(REFUSED(bad)),code('identity_evidence_state_invalid'),label);
 await assert.rejects(()=>planRefusalWrite({}, null),()=>true);
 await assert.rejects(()=>planRefusalWithdrawal({proposition:TMDB,withdrawsKey:'nope',method:'owner_statement',route:'owner_action',digest:sha('s'),observedAt:'2026-12-05T11:00:00Z'}),code('identity_evidence_state_invalid'));
 await assert.rejects(()=>planRefusalWithdrawal({proposition:TMDB,withdrawsKey:base.evidenceKey,method:'upstream_lookup',route:'owner_action',digest:sha('s'),observedAt:'2026-12-05T11:00:00Z'}),code('identity_evidence_state_invalid'),'a withdrawal is an owner statement or a page check');
 // an older relation never carries the family's fields (rejected, not dropped), so the v1 key never sees them
 await assert.rejects(()=>evidenceKeyOf({...v1,answerClass:'refused'}),code('identity_evidence_invalid'));
 await assert.rejects(()=>evidenceKeyOf({...v1,ruleVersion:'x'}),code('identity_evidence_invalid'));
 assert.equal(ANSWER_CLASSES.filter(c=>c!=='refused').length,11);
}

// ===== 2. transient answers are not rows: no read, no write, no attempt touched =====
{
 const f=fresh();
 const touched=[];
 const spy={DB:{prepare:sql=>{touched.push(sql);throw new Error('the database must not be read for a transient answer');},batch:async()=>{touched.push('batch');throw new Error('no batch');}}};
 const before=JSON.stringify([ledger(f.file),receipts(f.file)]);
 for(const answerClass of ANSWER_CLASSES.filter(c=>c!=='refused')){
  const out=await recordRefusal(spy,{...REFUSED({answerClass}),mark:{requestId:'req',attempt:1,operationKey:'anything'}});
  assert.deepEqual([out.state,out.reason,out.written,out.answerClass],['not_recorded','transient_answer',false,answerClass]);
  assert.equal((await reconcileRefusal(spy,REFUSED({answerClass}))).state,'not_recorded');
 }
 assert.deepEqual(touched,[],'not one statement was prepared');
 // through a real hold: the attempt is released untouched and the key is free to be reserved again right away (nothing was spent)
 let reserved=0;
 for(let i=0;i<3;i++){
  const held=await write(f,REFUSED({answerClass:'rate_limited'}));
  assert.equal(held.result.state,'not_recorded');assert.equal(held.ran.status,'reserved',JSON.stringify(held.ran));assert.ok(refusalReleasedOk(held.ran.outcome),JSON.stringify(held.ran.outcome));reserved++;
 }
 assert.equal(reserved,3,'three holds, three releases: the key is never exhausted by transient answers');
 assert.equal(JSON.stringify(ledger(f.file)),JSON.stringify(JSON.parse(before)[0]===undefined?[]:JSON.parse(before)[0]),'no ledger row');
 assert.equal(families(f.file).length,0);
 assert.ok(receipts(f.file).every(r=>r.state==='abandoned'&&r.error_class==='admission_released'),'each hold was released by the typed intentional release: '+JSON.stringify(receipts(f.file)));
 assert.equal(films(f.file).length,0);
}

// ===== 3. an explicit policy refusal: ONE row under the caller's own attempt, released by the typed release, no Film, claim, admission row or Film receipt =====
{
 const f=fresh();
 const beforeOthers=others(f.file);
 const fetches=[];const real=globalThis.fetch;globalThis.fetch=(...args)=>{fetches.push(args);throw new Error('network is forbidden');};
 let held;
 try{held=await write(f,REFUSED());}finally{globalThis.fetch=real;}
 assert.equal(fetches.length,0,'no upstream call');
 assert.equal(held.result.state,'recorded');assert.equal(held.result.own,true);assert.equal(held.result.written,true);assert.equal(held.result.rowKind,'answer');
 assert.equal(held.ran.status,'reserved');assert.ok(refusalReleasedOk(held.ran.outcome),'the caller settles its hold by the typed release: '+JSON.stringify(held.ran.outcome));
 const [row]=families(f.file);
 assert.equal(families(f.file).length,1);
 assert.deepEqual([row.film_id,row.subject_kind,row.subject_value,row.relation,row.object_kind,row.object_value,row.polarity,row.route,row.method,row.source_root,row.source_scope,row.scope_evidence_key,row.supersedes_key,row.origin,row.answer_class,row.rule_version],
  [null,'tmdb_movie','603','lookup_answer',null,null,'restricts','watchlist_admission','upstream_lookup',sha('answer-1'),'epoch:1',null,null,'live','refused','refusal-v1']);
 assert.equal(row.request_id,held.requestId,'the row names the caller\'s own attempt');
 assert.equal(row.evidence_key,(await planRefusalRow(REFUSED())).evidenceKey);
 assert.equal(row.observed_at,'2026-12-05T10:00:00.000Z');
 assert.equal(others(f.file),beforeOthers,'no Film, claim, alias, admission row, revision or other evidence row was written');
 assert.equal(films(f.file).length,0,'no Film exists, so no Film receipt could be fabricated');
 const rec=receipts(f.file);
 assert.equal(rec.length,1,'only the caller\'s own hold has a receipt');assert.equal(rec[0].error_class,'admission_released');assert.equal(rec[0].state,'abandoned');
 // the read side: in force, typed, NEVER current and never a verdict
 const read=await readRefusalState(f.env,{proposition:TMDB});
 assert.equal(read.state,'recorded');assert.equal(read.current,false);assert.equal(read.validity,'unproven');
 assert.deepEqual(read.observations.map(o=>[o.answerClass,o.ruleVersion,o.digest,o.observedAt,o.route,o.scope,o.validity]),[['refused','refusal-v1',sha('answer-1'),'2026-12-05T10:00:00.000Z','watchlist_admission','epoch:1','unproven']]);
 for(const field of ['eligible','authorized','mint','allowMint','proven_absent','absent'])assert.ok(!(field in read),field+' is not a field of the read');
 assert.equal((await readRefusalState(f.env,{proposition:{scheme:'tmdb_movie',id:'604'}})).state,'none_recorded','another proposition is untouched');
 assert.equal((await readRefusalState(f.env,{proposition:LID})).state,'none_recorded','the same id under another scheme is another proposition');
 // evidence is not a claim, a proof or a mint: the reducers and S2's plan are exactly what they were
 assert.equal((await readRelationProof(f.env,{lid:'Ab1',tmdb:'603'})).state,'unknown');
 assert.equal((await readClaimState(f.env,{lid:'Ab1',tmdb:'603'})).state,'missing');
 assert.equal((await planUnifiedAdmission(f.env,{lid:'Ab1',tmdb:'603'})).outcome,'mint','a refusal neither blocks nor performs the mint decision: that is S2\'s, with a fresh page check');
 assert.equal(await readClaimLedgerVeto(f.env.DB,{lid:'Ab1',tmdb:'603'}),null,'the same_work reduction ignores the family');
 assert.equal((await readRefusalState(f.env,{proposition:TMDB})).state,'recorded');
 assert.deepEqual(PROVEN_ABSENT_RULES,[],'no rule is enabled');
}

// ===== 4. exact replay is keep-first; a new digest, rule version, epoch or route is independent evidence, never a replacement =====
{
 const f=fresh();
 const first=await write(f,REFUSED());
 assert.equal(first.result.written,true);
 const keep=families(f.file)[0];
 const again=await write(f,REFUSED({observedAt:'2026-12-06T10:00:00.000Z',sourceRef:'later'}));
 assert.deepEqual([again.result.state,again.result.own,again.result.written],['recorded',false,false],'an exact replay inserts nothing: '+JSON.stringify(again.result));
 assert.equal(families(f.file).length,1);assert.equal(families(f.file)[0].observed_at,keep.observed_at,'the FIRST observation time stays');assert.equal(families(f.file)[0].request_id,first.requestId);
 assert.ok(refusalReleasedOk(again.ran.outcome));
 for(const [label,over] of [['digest',{digest:sha('answer-2')}],['rule version',{ruleVersion:'refusal-v2'}],['epoch',{sourceScope:'epoch:2'}],['route',{route:'ratings_diary'}]]){
  const out=await write(f,REFUSED(over));
  assert.equal(out.result.written,true,label);
 }
 assert.equal(families(f.file).length,5,'four independent observations next to the first');
 const read=await readRefusalState(f.env,{proposition:TMDB});
 assert.equal(read.state,'recorded');assert.equal(read.observations.length,5,'every in-force observation is listed, none merged');
 assert.deepEqual(new Set(read.observations.map(o=>o.ruleVersion)),new Set(['refusal-v1','refusal-v2']));
 assert.ok(read.observations.every((o,i,a)=>i===0||a[i-1].seq<o.seq),'in ledger order');
 // the other scheme and id are separate propositions
 assert.equal((await write(f,REFUSED({proposition:LID}))).result.written,true);
 assert.equal((await readRefusalState(f.env,{proposition:LID})).observations.length,1);
 assert.equal((await readRefusalState(f.env,{proposition:TMDB})).observations.length,5);
}

// ===== 5. supersession: only the same proposition, rule, epoch and route; never a withdrawal; once =====
{
 const f=fresh();
 const a=await planRefusalRow(REFUSED());
 await write(f,REFUSED());
 // same rule, same epoch, same route, a new digest: replaces the answer in force
 const sup=await write(f,REFUSED({digest:sha('answer-2'),supersedesKey:a.evidenceKey}));
 assert.equal(sup.result.written,true);
 let read=await readRefusalState(f.env,{proposition:TMDB});
 assert.deepEqual(read.observations.map(o=>o.digest),[sha('answer-2')],'the superseded answer is no longer in force');
 assert.equal(read.observations[0].supersedesKey,a.evidenceKey);
 assert.equal(families(f.file).length,2,'the superseded row stays in the append-only ledger');
 // superseding the same row twice is refused (once)
 await assert.rejects(()=>write(f,REFUSED({digest:sha('answer-3'),supersedesKey:a.evidenceKey})),error=>/film_identity_evidence_superseded_once/.test(error.code),'a row is superseded at most once');
 // another rule version, another epoch or another route is independent evidence and may NOT supersede
 const b=await planRefusalRow(REFUSED({digest:sha('answer-2'),supersedesKey:a.evidenceKey}));
 for(const [label,over] of [['another rule version',{ruleVersion:'refusal-v2'}],['another epoch',{sourceScope:'epoch:2'}],['another route',{route:'ratings_diary'}]])
  await assert.rejects(()=>write(f,REFUSED({digest:sha('answer-4'),supersedesKey:b.evidenceKey,...over})),error=>/film_identity_evidence_supersedes/.test(error.code),label+' never supersedes');
 // another proposition
 await assert.rejects(()=>write(f,REFUSED({proposition:{scheme:'tmdb_movie',id:'700'},digest:sha('x9'),supersedesKey:b.evidenceKey})),error=>/film_identity_evidence_supersedes/.test(error.code),'another proposition');
 // a row that does not exist
 await assert.rejects(()=>write(f,REFUSED({digest:sha('x10'),supersedesKey:sha('missing')})),error=>/film_identity_evidence_supersedes/.test(error.code),'a missing target');
 // a withdrawal is never superseded by an answer
 const w=await planRefusalWithdrawal({proposition:TMDB,withdrawsKey:b.evidenceKey,method:'owner_statement',route:'owner_action',digest:sha('stmt'),observedAt:'2026-12-05T11:00:00.000Z'});
 await write(f,{proposition:TMDB,withdrawsKey:b.evidenceKey,method:'owner_statement',route:'owner_action',digest:sha('stmt'),observedAt:'2026-12-05T11:00:00.000Z'});
 await assert.rejects(()=>write(f,REFUSED({digest:sha('x11'),supersedesKey:w.evidenceKey})),error=>/film_identity_evidence_supersedes/.test(error.code),'an answer never supersedes a withdrawal');
 read=await readRefusalState(f.env,{proposition:TMDB});assert.equal(read.state,'none_recorded','the only answer in force was withdrawn');
 assert.equal(families(f.file).length,3,'every refused write left nothing behind');
}

// ===== 6. scoped withdrawal and reinstatement through the ONE AIR-624 reduction, in order and out of order =====
{
 const f=fresh();
 const a=await planRefusalRow(REFUSED());
 await write(f,REFUSED());
 const wInput=(target,n)=>({proposition:TMDB,withdrawsKey:target,method:n%2?'owner_statement':'page_check',route:n%2?'owner_action':'watchlist_admission',digest:sha('w'+n),observedAt:'2026-12-05T1'+n+':00:00.000Z'});
 let target=a.evidenceKey;const chain=[];
 for(let n=1;n<=4;n++){
  const out=await write(f,wInput(target,n));
  assert.equal(out.result.written,true,'withdrawal '+n);
  target=(await planRefusalWithdrawal(wInput(target,n))).evidenceKey;
  // wait: the key of THIS withdrawal is computed over the target it named; recompute from the stored row
  chain.push(rows(f.file,"SELECT evidence_key FROM film_identity_evidence WHERE request_id='"+out.requestId+"'")[0].evidence_key);
  target=chain[chain.length-1];
  const read=await readRefusalState(f.env,{proposition:TMDB});
  assert.equal(read.state,n%2?'none_recorded':'recorded','an odd chain withdraws, an even chain restores (n='+n+')');
 }
 // a withdrawal that targets a row of ANOTHER proposition is refused by the ledger, and so is a forward reference
 await assert.rejects(()=>write(f,{proposition:{scheme:'tmdb_movie',id:'900'},withdrawsKey:a.evidenceKey,method:'owner_statement',route:'owner_action',digest:sha('w9'),observedAt:'2026-12-05T11:00:00.000Z'}),error=>/film_identity_evidence_scope/.test(error.code),'another proposition');
 await assert.rejects(()=>write(f,{proposition:TMDB,withdrawsKey:sha('not-yet'),method:'owner_statement',route:'owner_action',digest:sha('w9'),observedAt:'2026-12-05T11:00:00.000Z'}),error=>/film_identity_evidence_scope/.test(error.code),'a refusal withdrawal names an existing row (no forward reference)');
 // OUT OF ORDER `seq`: a withdrawal with a LOWER explicit seq than its target. The same reduction (its closure walk) settles it exactly as in order.
 const g=fresh();
 const ins=(seq,input,plan,extra={})=>sqlite(g.file,"INSERT INTO film_identity_evidence (seq,evidence_key,film_id,subject_kind,subject_value,relation,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,answer_class,rule_version) VALUES ("+[seq,"'"+plan.evidenceKey+"'",'NULL',"'tmdb_movie'","'603'","'lookup_answer'","'"+plan.row.polarity+"'","'"+plan.row.route+"'","'"+plan.row.method+"'","'"+plan.row.sourceRoot+"'",plan.row.sourceScope?"'"+plan.row.sourceScope+"'":'NULL',plan.row.scopeEvidenceKey?"'"+plan.row.scopeEvidenceKey+"'":'NULL','NULL',"'2026-12-05T10:00:00.000Z'","'live'","'r"+seq+"'","'2026-12-05T10:00:00.000Z'",plan.row.answerClass?"'"+plan.row.answerClass+"'":'NULL',plan.row.ruleVersion?"'"+plan.row.ruleVersion+"'":'NULL'].join(',')+")");
 const ans=await planRefusalRow(REFUSED());
 const w1=await planRefusalWithdrawal({proposition:TMDB,withdrawsKey:ans.evidenceKey,method:'owner_statement',route:'owner_action',digest:sha('o1'),observedAt:'2026-12-05T11:00:00.000Z'});
 const w2=await planRefusalWithdrawal({proposition:TMDB,withdrawsKey:w1.evidenceKey,method:'owner_statement',route:'owner_action',digest:sha('o2'),observedAt:'2026-12-05T12:00:00.000Z'});
 ins(100,null,ans);                                    // the answer, high seq
 ins(50,null,w1);                                      // its withdrawal, LOWER seq than its target
 assert.equal((await readRefusalState(g.env,{proposition:TMDB})).state,'none_recorded','withdrawn although the withdrawal has a lower seq');
 ins(20,null,w2);                                      // the reinstatement, lower still
 const restored=await readRefusalState(g.env,{proposition:TMDB});
 assert.equal(restored.state,'recorded','withdrawn then reinstated, out of order');assert.equal(restored.observations[0].seq,100);
 // a cycle cannot be written (a withdrawal names an existing row), so it takes a damaged ledger: the walk does not settle and the read FAILS CLOSED as a conflict
 const h=fresh();
 sqlite(h.file,'DROP TRIGGER film_identity_evidence_scope_target;DROP TRIGGER film_identity_evidence_scope_arrival;');
 const c1=await planRefusalWithdrawal({proposition:TMDB,withdrawsKey:sha('c2'),method:'owner_statement',route:'owner_action',digest:sha('c1'),observedAt:'2026-12-05T11:00:00.000Z'});
 sqlite(h.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,polarity,route,method,source_root,scope_evidence_key,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('c2')+"',NULL,'tmdb_movie','603','lookup_answer','refutes','owner_action','owner_statement','"+sha('c2r')+"','"+c1.evidenceKey+"','2026-12-05T11:00:00.000Z','live','rc2','2026-12-05T11:00:00.000Z');"
  +"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,polarity,route,method,source_root,scope_evidence_key,observed_at,origin,request_id,recorded_at) VALUES ('"+c1.evidenceKey+"',NULL,'tmdb_movie','603','lookup_answer','refutes','owner_action','owner_statement','"+sha('c1r')+"','"+sha('c2')+"','2026-12-05T11:00:00.000Z','live','rc1','2026-12-05T11:00:00.000Z');");
 const conflict=await readRefusalState(h.env,{proposition:TMDB});
 assert.deepEqual([conflict.state,conflict.reason,conflict.current],['conflict','identity_evidence_unresolved',false]);assert.ok(!('observations' in conflict),'nothing is reported as in force');
}

// ===== 7. the own-attempt fence: a stale, foreign or expired attempt, a moved or closed marker, a key that is not the proposition's =====
{
 const f=fresh();
 const plan=await planRefusalRow(REFUSED());
 const before=JSON.stringify([ledger(f.file),others(f.file)]);
 const untouched=()=>assert.equal(JSON.stringify([ledger(f.file),others(f.file)]),before,'nothing was recorded');
 // (a) a stale attempt number, a foreign request id, a request that never held the key
 await hold(f.env,TMDB,async mark=>{
  await assert.rejects(()=>recordRefusal(f.env,{...REFUSED(),mark:{...mark,attempt:mark.attempt+1},now}),code('film_person_precondition'),'a stale attempt');
  await assert.rejects(()=>recordRefusal(f.env,{...REFUSED(),mark:{...mark,requestId:'someone-else'},now}),code('film_person_precondition'),'a foreign request');
  // (b) the caller can never state the attempt's clock: a `now` on the mark is refused outright (the deadline is the database's)
  await assert.rejects(()=>recordRefusal(f.env,{...REFUSED(),mark:{...mark,now:'2000-01-01T00:00:00.000Z'},now}),code('identity_evidence_state_invalid'),'a mark clock');
  untouched();
  // (c) the attempt of ANOTHER proposition is never accepted (a refusal of tmdb 603 under the key of 604, or of the lid)
  for(const key of [keyFor({scheme:'tmdb_movie',id:'604'}),keyFor(LID)])await assert.rejects(()=>recordRefusal(f.env,{...REFUSED(),mark:{...mark,operationKey:key},now}),code('identity_evidence_state_invalid'),'key '+key);
  untouched();
  // (d) the admission marker moved after the writer pinned it (a d1 marker only ever moves on, never sideways): the pin it asserts is stale, so the whole batch rolls back
  const pinned=await readAdmissionAuthority(f.env);
  await assert.rejects(()=>recordRefusal(f.env,{...REFUSED(),mark,now,authority:{...pinned,generation:pinned.generation-1}}),code('film_person_precondition'),'a moved admission marker');
  untouched();
  assert.equal((await reconcileRefusal(f.env,REFUSED())).state,'absent');
  return REFUSAL_RELEASE;
 });
 // a hold that already ended: its attempt is no longer pending
 const g=fresh();
 const ended=await hold(g.env,TMDB,async()=>REFUSAL_RELEASE);
 await assert.rejects(()=>recordRefusal(g.env,{...REFUSED(),mark:ended.mark,now}),code('film_person_precondition'),'a released attempt');
 assert.equal(families(g.file).length,0);
 // the admission marker closed (or the legacy route): refused before any statement, typed, systemic
 for(const mode of ['closed','r2']){
  const h=fresh(mode);
  await assert.rejects(()=>recordRefusal(h.env,{...REFUSED(),mark:{requestId:'r',attempt:1,operationKey:keyFor(TMDB)},now}),code('letterboxd_admission_closed'),mode);
  assert.equal(families(h.file).length,0);
 }
 // the Film/Person marker not open: the fenced head refuses, and the trigger would
 const k=fresh();
 await scoped(k.env,TMDB,async mark=>{
  sqlite(k.file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1");
  await assert.rejects(()=>recordRefusal(k.env,{...REFUSED(),mark,now}),error=>['film_person_fence','film_person_not_open','film_person_held'].includes(error.code),'a Film/Person marker that is not open');
  assert.equal(families(k.file).length,0);
  sqlite(k.file,"UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1");
 },{released:false});
 // the statements ARE the fence: forged inputs to the statement builder cannot skip an assertion
 const statements=refusalStatements({plan,at:now(),mark:{requestId:'r',attempt:1,operationKey:keyFor(TMDB)},admissionCondition:{sql:'1=1',params:[]}});
 assert.equal(statements.length,4);assert.ok(/film_person_cas|CHECK|assert/i.test(JSON.stringify(statements[0]))||statements[0].length===2);
 assert.ok(statements.every(([sql])=>!/\b(film|film_external_id|film_rated_admission|film_alias|canonical_revision)\b\s*\(/i.test(sql)||/film_identity_evidence/.test(sql)),'no statement of the batch writes a Film, claim, admission row or revision');
 assert.ok(!statements.some(([sql])=>/canonical_write_receipt\s+SET|UPDATE canonical_write_receipt/i.test(sql)),'no receipt tail');
 assert.throws(()=>refusalStatements({plan,at:now(),mark:{requestId:'r',attempt:1,operationKey:keyFor(LID)},admissionCondition:{sql:'1=1',params:[]}}),code('identity_evidence_state_invalid'));
 assert.throws(()=>refusalStatements({plan:{...plan,row:{...plan.row,relation:'same_work'}},at:now(),mark:{requestId:'r',attempt:1,operationKey:keyFor(TMDB)},admissionCondition:{sql:'1=1',params:[]}}),code('identity_evidence_state_invalid'));
}

// ===== 7b. AIR-831 review: the database clock, the sealed plan, and systemic failures are never masked by stored evidence =====
{
 // `d1` is terminal and its generation fixed for the real triggers, so a moved admission generation is SIMULATED by dropping those two triggers in this scratch database (the writer's fence is what is under test, not the chain)
 const movedAdmission=file=>sqlite(file,"DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1");
 // a REAL close/reopen of the Film/Person marker: open -> held -> open, two generations on (the real transition trigger)
 const reopenedFilmPerson=file=>sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1");
 // P1.1: a REALLY expired pending receipt, a backdated mark or a backdated batch clock: nothing is written
 const f=fresh();
 const before=JSON.stringify([ledger(f.file),others(f.file)]);
 await expiring(f.env,TMDB,async mark=>{
  await assert.rejects(()=>recordRefusal(f.env,{...REFUSED(),mark,now}),code('film_person_precondition'),'the receipt deadline elapsed on the database clock');
  await assert.rejects(()=>recordRefusal(f.env,{...REFUSED(),mark,now:'2000-01-01T00:00:00.000Z'}),code('film_person_precondition'),'a backdated batch clock does not revive it');
  await assert.rejects(()=>recordRefusal(f.env,{...REFUSED(),mark:{...mark,now:'2000-01-01T00:00:00.000Z'},now}),code('identity_evidence_state_invalid'),'a backdated mark clock is refused');
  assert.equal(families(f.file).length,0);assert.equal(JSON.stringify([ledger(f.file),others(f.file)]),before);
  assert.equal((await reconcileRefusal(f.env,REFUSED())).state,'absent');
 });
 assert.equal(families(f.file).length,0);
 // P1.2: a plan whose proposition, key, row or shape was replaced is refused at the write boundary: zero writes
 const g=fresh();
 const plan604=await planRefusalRow(REFUSED({proposition:{scheme:'tmdb_movie',id:'604'}}));
 const plan603=await planRefusalRow(REFUSED());
 const wd=await planRefusalWithdrawal({proposition:TMDB,withdrawsKey:plan603.evidenceKey,method:'owner_statement',route:'owner_action',digest:sha('wd'),observedAt:'2026-12-05T11:00:00.000Z'});
 const lidPlan=await planRefusalRow(REFUSED({proposition:LID}));
 const forged=[
  ['604 row under a 603 proposition',{...plan604,proposition:propositionOf(TMDB)}],
  ['603 row under a 604 proposition',{...plan603,proposition:propositionOf({scheme:'tmdb_movie',id:'604'})}],
  ['an arbitrary well-shaped key',{...plan603,evidenceKey:sha('arbitrary')}],
  ['the key of another row',{...plan603,evidenceKey:plan604.evidenceKey}],
  ['a row of another kind',{...plan603,row:{...plan603.row,subjectKind:'letterboxd_lid',subjectValue:'Ab1'}}],
  ['an answer shape under a withdrawal kind',{...plan603,kind:'withdrawal'}],
  ['a withdrawal shape under an answer kind',{...wd,kind:'answer'}],
  ['a lid row under a tmdb proposition',{...lidPlan,proposition:propositionOf(TMDB)}],
  ['a literal plan',{kind:'answer',proposition:propositionOf(TMDB),row:{...plan603.row},evidenceKey:plan603.evidenceKey}],
 ];
 await scoped(g.env,TMDB,async mark=>{
  const before603=JSON.stringify([ledger(g.file),others(g.file)]);
  for(const [label,bad] of forged){
   await assert.rejects(()=>commitRefusal(g.env,{plan:bad,at:now(),mark}),code('identity_evidence_state_invalid'),'commit: '+label);
   await assert.rejects(()=>readRefusalRow(g.env,bad),code('identity_evidence_state_invalid'),'read: '+label);
   assert.throws(()=>refusalInsertStatement(bad,{requestId:mark.requestId,at:now()}),code('identity_evidence_state_invalid'),'insert: '+label);
  }
  assert.throws(()=>{plan603.row.subjectValue='999';},TypeError,'a sealed row cannot be mutated');
  assert.equal(JSON.stringify([ledger(g.file),others(g.file)]),before603,'zero writes');assert.equal(families(g.file).length,0);
  // the genuine plan still commits under the same attempt
  assert.deepEqual((await commitRefusal(g.env,{plan:plan603,at:now(),mark})).evidenceKey,plan603.evidenceKey);
 });
 assert.equal(families(g.file).length,1);

 // P1.3: an identical row of request A is stored; request B then fails a SYSTEMIC fence: the failure is propagated, never reported as recorded
 const h=fresh();
 const first=await write(h,REFUSED());assert.equal(first.result.state,'recorded');
 const one603=JSON.stringify(families(h.file));assert.equal(families(h.file).length,1);
 // (a) a stale admission pin (the marker is past it)
 const stalePin={...await readAdmissionAuthority(h.env)};stalePin.generation-=1;
 await scoped(h.env,TMDB,async mark=>{
  await assert.rejects(()=>recordRefusal(h.env,{...REFUSED(),mark,now,authority:stalePin}),code('film_person_precondition'),'a stale admission pin is not masked by the earlier row');
  // (b) a stale, foreign or expired attempt with the row stored
  await assert.rejects(()=>recordRefusal(h.env,{...REFUSED(),mark:{...mark,attempt:mark.attempt+1},now}),code('film_person_precondition'),'a stale attempt with a stored row');
  await assert.rejects(()=>recordRefusal(h.env,{...REFUSED(),mark:{...mark,requestId:'someone-else'},now}),code('film_person_precondition'),'a foreign attempt with a stored row');
 });
 await expiring(h.env,TMDB,async mark=>{
  await assert.rejects(()=>recordRefusal(h.env,{...REFUSED(),mark,now}),code('film_person_precondition'),'an expired attempt with a stored row');
 });
 assert.equal(JSON.stringify(families(h.file)),one603,'still exactly the row of A');
 // (c) valid keep-first replay under a fresh owned attempt and valid fences: recorded, not own
 const replay=await write(h,REFUSED());
 assert.deepEqual([replay.result.state,replay.result.own,replay.result.written],['recorded',false,false]);
 assert.equal(JSON.stringify(families(h.file)),one603);
 // (d) a REAL close/reopen of the Film/Person marker between the writer's preflight and its batch: it transitions inside the batch wrapper, the batch runs and fails its own fence
 const r=fresh();
 await write(r,REFUSED());
 const rStored=JSON.stringify(families(r.file));
 const raced=intercept(r,{before:()=>reopenedFilmPerson(r.file),lose:false});
 await scoped(r.env,TMDB,async mark=>{
  await assert.rejects(()=>recordRefusal(r.env,{...REFUSED(),mark,now}),code('film_person_fence'),'a real close/reopen between preflight and batch');
 },{released:false});
 assert.deepEqual([raced.sent,raced.moved],[1,1],'the close/reopen really ran before the batch');assert.equal(JSON.stringify(families(r.file)),rStored,'nothing new recorded');

 // P1.3 residual (1): a PREFLIGHT failure (the gate cannot be read) sends no batch and is never settled from a stored exact row
 const pf=fresh();
 await write(pf,REFUSED());
 const pfRows=JSON.stringify(families(pf.file));
 const realPrepare=pf.db.prepare.bind(pf.db);let broken=false;const pfSeen=intercept(pf,{lose:false});
 pf.db.prepare=text=>{if(broken&&/FROM film_person_authority/i.test(text))throw new Error('gate read failed');return realPrepare(text);};
 await scoped(pf.env,TMDB,async mark=>{
  broken=true;
  try{await assert.rejects(()=>recordRefusal(pf.env,{...REFUSED(),mark,now}),code('film_person_unavailable'),'a failed preflight is not recorded');}
  finally{broken=false;}
 });
 assert.equal(pfSeen.sent,0,'no batch carrying the refusal was ever sent');assert.equal(JSON.stringify(families(pf.file)),pfRows);

 // P1.3 residual (2): an UNKNOWN outcome of the submitted batch while a captured fence moves: another request's exact row never settles it
 const moves=[
  ['Film/Person generation held then reopened at a new generation',file=>reopenedFilmPerson(file),null],
  ['the admission generation moved',file=>movedAdmission(file),null],
  ['a bound Letterboxd producer epoch moved',file=>sqlite(file,"UPDATE letterboxd_sync_mode SET mode='switching',target='external',epoch=6,revision=2 WHERE id=1"),{kind:'letterboxd',epoch:5}],
 ];
 for(const [label,move,producerFence] of moves){
  const u=fresh();
  if(producerFence)sqlite(u.file,"INSERT INTO letterboxd_sync_mode (id,mode,target,from_mode,epoch,drain,quarantine_reason,quarantined_at,changed_at,revision,write_id) VALUES (1,'cloudflare',NULL,'switching',5,NULL,NULL,NULL,'"+STAMP+"',1,'w')");
  const env={...u.env,...(producerFence?{producerFence}:{})};
  const bound={...u,env};
  await write(bound,REFUSED());
  const stored=JSON.stringify(families(u.file));
  const seen=intercept(u,{before:()=>move(u.file),lose:true});
  await scoped(env,TMDB,async mark=>{
   await assert.rejects(()=>recordRefusal(env,{...REFUSED(),mark,now}),code('film_person_unavailable'),label+': the original uncertainty stands');
  },{released:false});
  assert.deepEqual([seen.sent,seen.moved],[1,1],label+': the transition really ran inside the lost batch');assert.equal(JSON.stringify(families(u.file)),stored,label+': nothing new');
 }

 // P1.3 residual (3): a failure while the statements are CONSTRUCTED (prepare/bind), before any batch is handed to the database, with a valid owned attempt and another request's exact row stored: propagated, never recorded
 const cp=fresh();
 await write(cp,REFUSED());
 const cpRows=JSON.stringify(families(cp.file));
 const cpSeen=intercept(cp,{lose:false});
 const realPrep=cp.db.prepare.bind(cp.db);let breakPrepare=false;
 cp.db.prepare=text=>{if(breakPrepare&&/INSERT INTO film_identity_evidence/i.test(text))throw new Error('statement construction failed');return realPrep(text);};
 await scoped(cp.env,TMDB,async mark=>{
  breakPrepare=true;
  try{await assert.rejects(()=>recordRefusal(cp.env,{...REFUSED(),mark,now}),code('film_person_unavailable'),'a construction failure is not recorded');}
  finally{breakPrepare=false;}
 });
 assert.equal(cpSeen.sent,0,'no batch carrying the refusal was handed to the database');assert.equal(JSON.stringify(families(cp.file)),cpRows);

 // P1.3 residual (4): the shared CAS row itself is part of the coherent recheck: with it ABSENT at readback another request's row settles nothing
 const cas=fresh();
 await write(cas,REFUSED());
 const casSeen=intercept(cas,{before:()=>sqlite(cas.file,"DROP TRIGGER film_person_cas_no_delete;DELETE FROM film_person_cas"),lose:true});
 await scoped(cas.env,TMDB,async mark=>{
  await assert.rejects(()=>recordRefusal(cas.env,{...REFUSED(),mark,now}),code('film_person_unavailable'),'a missing CAS row is not settled by another request\'s row');
  sqlite(cas.file,"INSERT INTO film_person_cas (id,ok) VALUES (1,1)");
 },{released:false});
 assert.deepEqual([casSeen.sent,casSeen.moved],[1,1],'the CAS row really went missing inside the lost batch');

 // P1.3 residual (5): a bound EFFECT guard (the check reservation of a Letterboxd identity effect) that moves between the lost batch and the readback
 {
  const {guardOf,splitRows,DIARY_KEY}=await import('./reservation-guard-fixture.mjs');
  const insertDoc=rowsOf=>rowsOf.map(([key,part,body,etag,at])=>"INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('"+key+"',"+part+",'"+body+"','"+etag+"','"+at+"');").join('\n');
  for(const [label,unchanged] of [['unchanged reservation settles by readback',true],['released reservation does not',false]]){
   const eg=fresh();
   sqlite(eg.file,insertDoc(splitRows('c-live-0001',20,STAMP)));
   const env={...eg.env,effectGuard:guardOf('c-live-0001')};
   await write({...eg,env},REFUSED());
   const seen=intercept(eg,{before:()=>{if(!unchanged)sqlite(eg.file,"DELETE FROM ratings_document WHERE key='"+DIARY_KEY+"'");},lose:true});
   await scoped(env,TMDB,async mark=>{
    if(unchanged){const out=await recordRefusal(env,{...REFUSED(),mark,now});assert.deepEqual([out.state,out.reconciled,out.own],['recorded',true,false],label);}
    else await assert.rejects(()=>recordRefusal(env,{...REFUSED(),mark,now}),code('film_person_unavailable'),label);
   },{released:unchanged});
   assert.deepEqual([seen.sent,seen.moved],[1,1],label);assert.equal(families(eg.file).length,1,label+': still the one row');
  }
 }
 // the module has ONE public write path: no entry point accepts a prepared batch or arbitrary statements
 for(const name of ['prepareRefusal','submitRefusal'])assert.equal(REFUSAL_MODULE[name],undefined,name+' is private');
 // positive: the same unknown outcome with every fence UNCHANGED settles a keep-first replay by readback (no retry); with a bound producer fence that still holds too
 for(const producerFence of [null,{kind:'letterboxd',epoch:5}]){
  const k=fresh();
  if(producerFence)sqlite(k.file,"INSERT INTO letterboxd_sync_mode (id,mode,target,from_mode,epoch,drain,quarantine_reason,quarantined_at,changed_at,revision,write_id) VALUES (1,'cloudflare',NULL,'switching',5,NULL,NULL,NULL,'"+STAMP+"',1,'w')");
  const env={...k.env,...(producerFence?{producerFence}:{})};
  await write({...k,env},REFUSED());
  const seen=intercept(k,{lose:true});
  const lostReplay=await write({...k,env},REFUSED());
  assert.deepEqual([lostReplay.result.state,lostReplay.result.reconciled,lostReplay.result.own,seen.sent],['recorded',true,false,1],'unchanged fences '+JSON.stringify(producerFence));
  assert.equal(families(k.file).length,1);
 }
 // a pin that no longer matches the marker, with only another request's row: not settled (the captured admission pin is part of the batch)
 const m=fresh();
 await write(m,REFUSED());
 const behind={...await readAdmissionAuthority(m.env)};behind.generation-=1;
 intercept(m,{lose:true});
 await scoped(m.env,TMDB,async mark=>{
  await assert.rejects(()=>recordRefusal(m.env,{...REFUSED(),mark,now,authority:behind}),code('film_person_unavailable'),'a lost reply with a pin that no longer matches is not settled by another request\'s row');
 });
}

// ===== 8. a lost reply is settled by READBACK, never by a retry; a lost reply after the attempt ended is reconciled read-only =====
{
 const f=fresh();
 const real=f.db.batch.bind(f.db);
 let lose=true;const batches=[];
 f.db.batch=async statements=>{const out=await real(statements);if(statements.some(item=>/INSERT INTO film_identity_evidence/i.test(item.text))){batches.push(statements.length);if(lose){lose=false;throw new Error('connection lost after commit');}}return out;};
 const lost=await write(f,REFUSED());
 assert.equal(lost.result.state,'recorded');assert.equal(lost.result.reconciled,true,'settled by readback: '+JSON.stringify(lost.result));assert.equal(lost.result.own,true);
 assert.equal(families(f.file).length,1);assert.deepEqual(batches,[4+1],'one batch ran (the fenced head is one statement): the write was not retried');
 assert.ok(refusalReleasedOk(lost.ran.outcome));
 // the same reply lost AFTER the hold ended: the attempt is gone, a plain read-only reconcile answers `recorded` and writes nothing
 const rec=await reconcileRefusal(f.env,REFUSED());
 assert.deepEqual([rec.state,rec.requestId===lost.requestId],['recorded',true]);
 const ghost=await reconcileRefusal(f.env,REFUSED({digest:sha('never-written')}));
 assert.equal(ghost.state,'absent');
 // an outcome that did NOT land is not reconciled into success: the typed failure stands and nothing is recorded
 const g=fresh();
 const realG=g.db.batch.bind(g.db);
 g.db.batch=async statements=>{if(statements.some(item=>/INSERT INTO film_identity_evidence/i.test(item.text)))throw new Error('connection lost before commit');return realG(statements);};
 await assert.rejects(()=>write(g,REFUSED()),code('film_person_unavailable'));
 assert.equal(families(g.file).length,0);
 assert.equal((await reconcileRefusal(g.env,REFUSED())).state,'absent');
 // a key that holds a DIFFERENT proposition is a damaged ledger: never `recorded`, never `absent`
 const h=fresh();
 const plan=await planRefusalRow(REFUSED());
 sqlite(h.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,polarity,route,method,source_root,source_scope,observed_at,origin,request_id,recorded_at,answer_class,rule_version) VALUES ('"+plan.evidenceKey+"',NULL,'tmdb_movie','603','lookup_answer','restricts','watchlist_admission','upstream_lookup','"+sha('other')+"','epoch:1','2026-12-05T10:00:00.000Z','live','x','2026-12-05T10:00:00.000Z','refused','refusal-v1')");
 await assert.rejects(()=>readRefusalRow(h.env,plan),code('film_person_unavailable'));
 await assert.rejects(()=>reconcileRefusal(h.env,REFUSED()),code('film_person_unavailable'));
}

// ===== 9. a concurrent race: one attempt owns a key, so a second hold waits; two writers of the SAME attempt leave one row =====
{
 const f=fresh();
 let release=null;const gate=new Promise(resolve=>{release=resolve;});
 let inner=null;
 const first=hold(f.env,TMDB,async mark=>{
  // the key is live: a second reservation of it is `wait` and writes nothing
  inner=await hold(f.env,TMDB,async()=>{throw new Error('must never run');});
  const out=await recordRefusal(f.env,{...REFUSED(),mark,now});
  assert.equal(out.state,'recorded');
  await gate;
  return REFUSAL_RELEASE;
 });
 await new Promise(resolve=>setTimeout(resolve,50));release();
 await first;
 assert.equal(inner.ran.status,'wait',JSON.stringify(inner.ran));assert.equal(families(f.file).length,1);
 // two concurrent writes of one planned row under one attempt: ONE row (keep-first), both settle `recorded`
 const g=fresh();
 const outs=[];
 await hold(g.env,TMDB,async mark=>{
  outs.push(...await Promise.all([recordRefusal(g.env,{...REFUSED(),mark,now}),recordRefusal(g.env,{...REFUSED(),mark,now}),recordRefusal(g.env,{...REFUSED(),mark,now})]));
  return REFUSAL_RELEASE;
 });
 assert.ok(outs.every(o=>o.state==='recorded'),JSON.stringify(outs));assert.equal(families(g.file).length,1,'one row');
 // two concurrent writers of DIFFERENT answers of one proposition under one attempt: two independent rows, no lost update
 const h=fresh();
 await hold(h.env,TMDB,async mark=>{
  await Promise.all([recordRefusal(h.env,{...REFUSED({digest:sha('p1')}),mark,now}),recordRefusal(h.env,{...REFUSED({digest:sha('p2')}),mark,now})]);
  return REFUSAL_RELEASE;
 });
 assert.equal(families(h.file).length,2);assert.equal((await readRefusalState(h.env,{proposition:TMDB})).observations.length,2);
}

// ===== 10. typed states: unavailable, damaged schema, invalid =====
{
 // the schema before 0061, and the schema before the ledger
 const v60=build(files.filter(name=>name<'0061'));sqlite(v60,OPEN);sqlite(v60,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");
 const env60={DB:d1Standin(v60)};
 assert.equal(await refusalFamilyStatus(env60),'refusal_family_not_installed');
 assert.deepEqual([(await readRefusalState(env60,{proposition:TMDB})).state,(await readRefusalState(env60,{proposition:TMDB})).reason],['unavailable','refusal_family_not_installed']);
 const out=await recordRefusal(env60,{...REFUSED(),mark:{requestId:'r',attempt:1,operationKey:keyFor(TMDB)},now});
 assert.deepEqual([out.state,out.reason,out.written],['unavailable','refusal_family_not_installed',false]);
 assert.equal((await reconcileRefusal(env60,REFUSED())).state,'unavailable');
 const ancient=build(files.filter(name=>name<'0041'));sqlite(ancient,OPEN);
 assert.equal(await refusalFamilyStatus({DB:d1Standin(ancient)}),'ledger_absent');
 assert.equal((await readRefusalState({DB:d1Standin(ancient)},{proposition:TMDB})).reason,'ledger_absent');
 assert.equal(await refusalFamilyStatus(fresh().env),'ready');
 // a DAMAGED schema never reads as "not installed" or "none recorded": it throws
 const damaged=(label,mutate)=>{const file=build(files);sqlite(file,OPEN);mutate(file);return async()=>{await assert.rejects(()=>refusalFamilyStatus({DB:d1Standin(file)}),code('film_person_unavailable'),label);await assert.rejects(()=>readRefusalState({DB:d1Standin(file)},{proposition:TMDB}),code('film_person_unavailable'),label);await assert.rejects(()=>recordRefusal({DB:d1Standin(file)},{...REFUSED(),mark:{requestId:'r',attempt:1,operationKey:keyFor(TMDB)},now}),code('film_person_unavailable'),label);};};
 await damaged('lookup trigger missing',file=>sqlite(file,'DROP TRIGGER film_identity_evidence_lookup_open;'))();
 await damaged('shape trigger without the relation',file=>sqlite(file,"DROP TRIGGER film_identity_evidence_insert_shape;CREATE TRIGGER film_identity_evidence_insert_shape BEFORE INSERT ON film_identity_evidence FOR EACH ROW WHEN NEW.relation='x' BEGIN SELECT RAISE(ABORT,'film_identity_evidence_shape'); END;"))();
 const old=build(files.filter(name=>name<'0061'));sqlite(old,OPEN);sqlite(old,'UPDATE schema_contract SET version=61 WHERE id=1');
 await assert.rejects(()=>refusalFamilyStatus({DB:d1Standin(old)}),code('film_person_unavailable'),'version 61 without the family');
 await assert.rejects(()=>readRefusalState({DB:d1Standin(old)},{proposition:TMDB}),code('film_person_unavailable'));
 const half=build(files);sqlite(half,'DROP TRIGGER schema_contract_no_downgrade;UPDATE schema_contract SET version=60 WHERE id=1');
 await assert.rejects(()=>refusalFamilyStatus({DB:d1Standin(half)}),code('film_person_unavailable'),'the family present below version 61');
 // a database that cannot answer
 await assert.rejects(()=>refusalFamilyStatus({}),code('film_person_unavailable'));
 // a malformed proposition is `invalid`, never a read
 const f=fresh();
 for(const bad of [{scheme:'film',id:'1'},{scheme:'tmdb_movie',id:'0'},{scheme:'tmdb_tv',id:'1'},{scheme:'letterboxd_lid',id:'bad id'},{},null])assert.equal((await readRefusalState(f.env,{proposition:bad})).state,'invalid');
 // a damaged answer of the ledger's own reduction (the CHECKs make these unwritable, so the reply is forged) fails closed instead of being listed or defaulted
 const reply=row=>({prepare:()=>({bind:()=>({first:async()=>row})})});
 const good={reason:null,rows_total:1,live_json:JSON.stringify([{evidence_key:sha('k'),seq:1,polarity:'restricts',method:'upstream_lookup',route:'watchlist_admission',source_root:sha('d'),source_scope:'epoch:1',observed_at:'2026-12-05T10:00:00.000Z',answer_class:'refused',rule_version:'r',supersedes_key:null}])};
 assert.equal((await readClaimLedgerLookup(reply(good),{scheme:'tmdb_movie',id:'603'})).observations.length,1);
 const item=over=>({...good,live_json:JSON.stringify([{...JSON.parse(good.live_json)[0],...over}])});
 for(const [label,bad] of [['no row',null],['no reason column',{rows_total:0,live_json:'[]'}],['unknown reason',{...good,reason:'identity_evidence_refuted'}],['not json',{...good,live_json:'{'}],['not an array',{...good,live_json:'{}'}],['negative count',{...good,rows_total:-1}],
  ['answer that is not restricts',item({polarity:'asserts'})],['method that is not a lookup',item({method:'page_check'})],['class that is not refused',item({answer_class:'timeout'})],['no rule version',item({rule_version:null})],['no digest',item({source_root:null})],['no epoch',item({source_scope:null})]])
  await assert.rejects(()=>readClaimLedgerLookup(reply(bad),{scheme:'tmdb_movie',id:'603'}),code('film_person_unavailable'),label);
 await assert.rejects(()=>readClaimLedgerLookup(reply(good),{scheme:'film',id:'1'}),code('film_person_unavailable'),'a scheme that is not a proposition');
 await assert.rejects(()=>readClaimLedgerLookup(null,{scheme:'tmdb_movie',id:'603'}),code('film_person_unavailable'));
}

// ===== 11. the ledger refuses what the family does not allow (the schema and the normalizer agree), and the older writer still works on the same schema =====
{
 const f=fresh();
 const plan=await planRefusalRow(REFUSED());
 // a transient answer class, a Film-bound answer, a forward-less withdrawal and an `asserts` polarity are refused by the ledger itself
 const insert=(over,cols)=>{const row={evidence_key:plan.evidenceKey,film_id:null,subject_kind:'tmdb_movie',subject_value:'603',relation:'lookup_answer',polarity:'restricts',route:'watchlist_admission',method:'upstream_lookup',source_root:sha('answer-1'),source_scope:'epoch:1',observed_at:'2026-12-05T10:00:00.000Z',origin:'live',request_id:'x',recorded_at:'2026-12-05T10:00:00.000Z',answer_class:'refused',rule_version:'refusal-v1',...over};
  const names=Object.keys(row);return 'INSERT INTO film_identity_evidence ('+names.join(',')+') VALUES ('+names.map(n=>row[n]==null?'NULL':"'"+String(row[n]).replaceAll("'","''")+"'").join(',')+')';};
 for(const [label,over] of [['transient class',{answer_class:'timeout'}],['no rule version',{rule_version:null}],['no digest',{source_root:null}],['short digest',{source_root:'abc'}],['no epoch',{source_scope:null}],['bound to a Film',{film_id:'film:tmdb:603'}],['asserts',{polarity:'asserts'}],
  ['page check method on an answer',{method:'page_check'}],['alias bridge route',{route:'ratings_alias_bridge'}],['reconstructed',{origin:'reconstruction'}],['tv subject',{subject_kind:'tmdb_tv'}],['withdrawal without a target',{polarity:'refutes',method:'owner_statement',route:'owner_action',answer_class:null,rule_version:null}]])
  assert.throws(()=>sqlite(f.file,insert(over)),label);
 assert.equal(families(f.file).length,0);
 // the older families still write on the new schema (the v1 writer, key and triggers are unchanged)
 const evidence=await planIdentityEvidence({subject:{kind:'letterboxd_lid',value:'AAA1'},relation:'same_work',object:{kind:'tmdb_movie',value:'603'},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:sha('page'),observedAt:'2026-12-05T10:00:00.000Z'});
 assert.equal(evidence.evidenceKey,await evidenceKeyOf(evidence.row));
 assert.equal((await readRelationProof(f.env,{lid:'AAA1',tmdb:'603'})).state,'unknown');
}

// ===== 12. dormant: the module has no caller, no network, no flag and no schema of its own =====
{
 const source=fs.readFileSync('src/identity-evidence-refusal.js','utf8');
 assert.ok(!/\bfetch\s*\(|R2_|\.get\(|\.put\(|env\.[A-Z_]{3,}/.test(source.replace(/\/\/.*$/gm,'')),'no network, no R2, no env binding');
 assert.ok(!/authorizesMint|isProofOfAbsence|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE/i.test(source.replace(/\/\/.*$/gm,'')),'no mint API, no schema');
 const importers=fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='identity-evidence-refusal.js'&&/identity-evidence-refusal/.test(fs.readFileSync('src/'+name,'utf8')));
 assert.deepEqual(importers,['identity-evidence-state.js','letterboxd-diary-admission.js','letterboxd-reverse-resolve.js','watchlist-admission-unified.js','watchlist-discovery-serving.js'],'only the typed state reader, the read-only Watchlist serving readout of AIR-743 (ADR 0232 decision 6: it reads the family status, never plans or writes a row), the dormant reverse adapter of S4a (AIR-824: it records a transport-named refusal under its own hold), the dormant Watchlist adapter of S5a (AIR-826: it records a checker-named refusal under its LID-first hold) and the dormant Diary adapter of S5b (AIR-827: it records a transport-named refusal under its own hold) import it');
 for(const entry of fs.readdirSync('src',{recursive:true}).filter(name=>String(name).endsWith('.js'))){
  if(['identity-evidence-state.js','identity-evidence-refusal.js','letterboxd-reverse-resolve.js','letterboxd-diary-admission.js','watchlist-admission-unified.js','watchlist-discovery-serving.js'].includes(String(entry)))continue;
  assert.ok(!/identity-evidence-state|identity-evidence-refusal/.test(fs.readFileSync(path.join('src',String(entry)),'utf8')),entry+' does not name the dormant S3 modules');
 }
 assert.deepEqual(PROVEN_ABSENT_RULES,[]);
 assert.ok(!/proven_absent/.test(JSON.stringify(await readRefusalState(fresh().env,{proposition:TMDB}))));
}
console.log('identity-evidence-refusal: ok');
