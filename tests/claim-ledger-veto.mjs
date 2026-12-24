// AIR-624 (ADR 0184 amendment, option B): the claim planner's ledger veto, offline, synthetic ids only.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const SRC=path.resolve('src');
const load=name=>import(pathToFileURL(path.join(SRC,name)).href);
const {planLetterboxdClaim,applyLetterboxdClaim}=await load('canonical-letterboxd-claim.js');
const {claimLedgerGuard,claimLedgerReasonSql,classifyClaimLedger,claimLedgerEligibleProofSql,readClaimLedgerEligibleProof,readClaimLedgerVeto}=await load('claim-ledger-veto.js');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-claim-ledger-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr||r.stdout);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const template=path.join(root,'template.sqlite');
{
 const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 assert.equal(sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
 sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
}
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
let n=0;
function database(){
 const file=path.join(root,'c-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 assert.equal(sqlite(file,VERIFY).status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 assert.equal(sqlite(file,BASELINE).status,0);
 assert.equal(sqlite(file,"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1").status,0);
 return file;
}
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const FID='film:tmdb:1';
const U='2026-11-01T00:00:00.000Z';
const T='2026-11-20T10:00:00.000Z';
const envOf=(file,options)=>({DB:d1Standin(file,options)});
// The claimable pair (AIR-1039): the verified TMDB claim, the Stage A lineage of both legacy keys and the eligible page-check proof of the pair. Fixture ledger row `seed`.
function seed(file){
 assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+FID+"',2,'tmdb:1','Kept Title','"+U+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID+"','tmdb','1',1,0,NULL);INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'"+U+"');INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES ('lb-AAA1','"+FID+"',NULL,'"+U+"'),('tmdb-1','"+FID+"',NULL,'"+U+"');").status,0);
 evidence(file,{key:key('seed'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:sha('seed-page')});
}
function evidenceSql({key,kind='letterboxd_lid',value='AAA1',relation='same_work',objectKind='tmdb_movie',objectValue='1',polarity,route,method,root='root-live',scope=null,supersedes=null,origin='live',order=null,film=FID,seq=null}){
 const run=origin==='reconstruction'?"'run-1','record-1'":'NULL,NULL';
 const at=origin==='live'?"'"+U+"'":'NULL';
 return "INSERT INTO film_identity_evidence ("+(seq==null?"":"seq,")+"evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at,source_order) VALUES ("+[...(seq==null?[]:[String(seq)]),q(key),q(film),q(kind),q(value),q(relation),q(objectKind),q(objectValue),q(polarity),q(route),q(method),q(root),q(scope),q(supersedes),at,q(origin),run,q('req-'+key),q(U),order==null?'NULL':String(order)].join(',')+")";
}
function evidence(file,options){
 const sql=evidenceSql(options);
 const result=sqlite(file,sql);
 if(result.status!==0)throw new Error(result.stderr||sql);
}
const key=label=>sha(label);
const plan=file=>planLetterboxdClaim(envOf(file),{lid:'AAA1',tmdb:'1'});
function bound(sql,lid='AAA1',tmdb='1'){
 const params=[lid,tmdb];
 return sql.replace(/\?/g,()=>q(params.shift()));
}
async function agree(file,reason){
 const sqlReason=one(file,bound(claimLedgerReasonSql()));
 assert.equal(sqlReason??null,reason);
 const loaded=rows(file,"SELECT seq,evidence_key,polarity,route,method,source_root,scope_evidence_key,supersedes_key,origin FROM film_identity_evidence WHERE relation='same_work' AND subject_kind='letterboxd_lid' AND subject_value='AAA1' AND object_kind='tmdb_movie' AND object_value='1' ORDER BY seq");
 assert.equal(classifyClaimLedger(loaded)?.reason??null,reason);
 const guard=claimLedgerGuard('AAA1','1');
 assert.equal(one(file,'SELECT '+bound(guard.sql,guard.params[0],guard.params[1])),reason==null?1:0);
 const read=await readClaimLedgerVeto(envOf(file).DB,{lid:'AAA1',tmdb:'1'});
 assert.equal(read?.reason??null,reason);
}

assert.ok(!fs.readFileSync('src/canonical-letterboxd-claim.js','utf8').includes('claim-ledger-veto'),'the claim module reaches the veto only through the relational planner');
assert.ok(!fs.readFileSync('build.mjs','utf8').includes('claim-ledger-veto'),'the Worker bundle does not include the veto');

{ // the proof alone: no refusal. The planner writes, and an inference-only restricts row does not change that pass (the eligible page check lifts it).
 const file=database();seed(file);
 await agree(file,null);
 evidence(file,{key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('archive')});
 assert.equal((await plan(file)).reason,'proved');
 const out=await applyLetterboxdClaim(envOf(file),{event:'cohort:still',now:()=>T,lid:'AAA1',tmdb:'1'});
 assert.equal(out.state,'written');
}

{ // the reduction itself: restricts, a live page_check lifts, a short code does not, reconstructed and null root and known_alias do not
 const file=database();
 evidence(file,{key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('a')});
 await agree(file,'identity_evidence_restricted');
 evidence(file,{key:key('short'),kind:'letterboxd_short_code',polarity:'asserts',route:'letterboxd_rated_archive',method:'page_check',root:sha('page')});
 await agree(file,'identity_evidence_restricted');
 evidence(file,{key:key('rec'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:sha('p'),origin:'reconstruction'});
 await agree(file,'identity_evidence_restricted');
 evidence(file,{key:key('page'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:sha('page')});
 await agree(file,null);
}

{
 const rows=[
  {evidence_key:key('r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',source_root:sha('a'),scope_evidence_key:null,supersedes_key:null,origin:'live'},
  {evidence_key:key('k'),polarity:'asserts',route:'discovery_scan',method:'known_alias',source_root:sha('obs'),scope_evidence_key:null,supersedes_key:null,origin:'live'},
  {evidence_key:key('n'),polarity:'asserts',route:'ratings_diary',method:'page_check',source_root:null,scope_evidence_key:null,supersedes_key:null,origin:'reconstruction'},
 ];
 assert.equal(classifyClaimLedger(rows).reason,'identity_evidence_restricted');
 assert.equal(classifyClaimLedger([{evidence_key:key('odd'),polarity:'refutes',route:'ratings_diary',method:'title_year',source_root:sha('x'),scope_evidence_key:null,supersedes_key:null,origin:'live'}]),null);
}

{ // verified contradiction is conflict; an eligible owner assert outranks it; a short-code refutes is not this proposition
 const file=database();
 evidence(file,{key:key('c'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('other')});
 await agree(file,'identity_evidence_refuted');
 evidence(file,{key:key('owner'),polarity:'asserts',route:'owner_action',method:'owner_statement',root:sha('intent'),order:2});
 await agree(file,null);
 const other=database();
 evidence(other,{key:key('sc'),kind:'letterboxd_short_code',polarity:'refutes',route:'letterboxd_rated_archive',method:'page_check',root:sha('sc')});
 await agree(other,null);
}

{ // an ineligible owner assert does not outrank a contradiction or lift restricts, and it DOES disagree with an owner refutes
 const base=[{evidence_key:key('c'),polarity:'refutes',route:'ratings_diary',method:'page_check',source_root:sha('c'),scope_evidence_key:null,supersedes_key:null,origin:'live'}];
 const reconstructed={evidence_key:key('ra'),polarity:'asserts',route:'owner_action',method:'owner_statement',source_root:sha('i'),scope_evidence_key:null,supersedes_key:null,origin:'reconstruction',source_order:3};
 const nullRoot={evidence_key:key('na'),polarity:'asserts',route:'owner_action',method:'owner_statement',source_root:null,scope_evidence_key:null,supersedes_key:null,origin:'live',source_order:4};
 assert.equal(classifyClaimLedger([...base,reconstructed]).reason,'identity_evidence_refuted');
 assert.equal(classifyClaimLedger([...base,nullRoot]).reason,'identity_evidence_refuted');
 const refutes={evidence_key:key('or'),polarity:'refutes',route:'owner_action',method:'owner_statement',source_root:sha('rej'),scope_evidence_key:null,supersedes_key:null,origin:'live',source_order:1};
 assert.equal(classifyClaimLedger([refutes,reconstructed]).reason,'identity_evidence_unresolved');
 assert.equal(classifyClaimLedger([refutes,nullRoot]).reason,'identity_evidence_unresolved');
 const file=database();
 evidence(file,{key:key('or'),polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('rej'),order:1});
 evidence(file,{key:key('ra'),polarity:'asserts',route:'owner_action',method:'owner_statement',root:sha('i'),origin:'reconstruction',order:3});
 await agree(file,'identity_evidence_unresolved');
 evidence(file,{key:key('page'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:sha('p')});
 await agree(file,'identity_evidence_unresolved');
}

{ // an odd withdrawal chain withdraws the assert; an even chain restores it. A superseded withdrawal does not withdraw. One live withdrawal among two still withdraws.
 async function chain(length){
  const file=database();
  const target=key('assign'+length);
  evidence(file,{key:target,polarity:'asserts',route:'owner_action',method:'owner_statement',root:sha('assign'+length),order:1});
  evidence(file,{key:key('r'+length),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('a'+length)});
  let previous=target;
  for(let i=0;i<length;i++){
   const id=key('wd'+length+'-'+i);
   evidence(file,{key:id,polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('revoke'+length+'-'+i),scope:previous,order:2+i});
   previous=id;
  }
  await agree(file,length%2===1?'identity_evidence_restricted':null);
 }
 await chain(1);
 await chain(2);
 await chain(3);
 await chain(6);
 const both=database();
 const assign=key('both');
 evidence(both,{key:assign,polarity:'asserts',route:'owner_action',method:'owner_statement',root:sha('both'),order:1});
 evidence(both,{key:key('rb'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('rb')});
 const w1=key('w1'),w2=key('w2'),w3=key('w3');
 evidence(both,{key:w1,polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('w1'),scope:assign,order:2});
 evidence(both,{key:w2,polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('w2'),scope:w1,order:3});
 evidence(both,{key:w3,polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('w3'),scope:assign,order:4});
 await agree(both,'identity_evidence_restricted');
 const dropped=database();
 const kept=key('kept'),gone=key('gone'),replacement=key('replacement');
 evidence(dropped,{key:kept,polarity:'asserts',route:'owner_action',method:'owner_statement',root:sha('kept'),order:1});
 evidence(dropped,{key:key('rd'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('rd')});
 evidence(dropped,{key:gone,polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('gone'),scope:kept,order:2});
 evidence(dropped,{key:replacement,polarity:'asserts',route:'owner_action',method:'owner_statement',root:sha('replacement'),supersedes:gone,order:3});
 await agree(dropped,null);
 const a=key('ca'),b=key('cb');
 assert.equal(classifyClaimLedger([
  {evidence_key:a,polarity:'refutes',route:'owner_action',method:'owner_statement',source_root:sha('a'),scope_evidence_key:b,supersedes_key:null,origin:'live'},
  {evidence_key:b,polarity:'refutes',route:'owner_action',method:'owner_statement',source_root:sha('b'),scope_evidence_key:a,supersedes_key:null,origin:'live'},
  {evidence_key:key('lift'),polarity:'asserts',route:'ratings_diary',method:'page_check',source_root:sha('page'),scope_evidence_key:null,supersedes_key:null,origin:'live'},
 ]).reason,'identity_evidence_unresolved');
 const cyc=database();
 const forward=sqlite(cyc,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,observed_at,origin,request_id,recorded_at,source_order) VALUES ('"+a+"','"+FID+"','letterboxd_lid','AAA1','same_work','tmdb_movie','1','refutes','owner_action','owner_statement','"+sha('a')+"','"+b+"','"+U+"','live','req-cycle','"+U+"',1)");
 assert.notEqual(forward.status,0,'a film-bound row cannot name a key that is not there yet, so this schema does not store the cycle');
}

{ // candidate_for and a missing row add nothing; a reconstructed owner refutes still refuses
 const file=database();
 await agree(file,null);
 evidence(file,{key:key('cand'),kind:'discovery_observation',value:'title|2001',relation:'candidate_for',polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('obs'),order:1,film:null});
 await agree(file,null);
 evidence(file,{key:key('rr'),polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('hist'),origin:'reconstruction',order:4});
 await agree(file,'identity_evidence_refuted');
}

{ // a refutation that appears during the claim batch rolls it back: the planner's own hoisted pair statement is in that batch
 const file=database();seed(file);let step=0;
 const env=envOf(file,{onBatch:async()=>{step++;if(step===1)evidence(file,{key:key('late'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('late')});}});
 await assert.rejects(()=>applyLetterboxdClaim(env,{event:'cohort:late',now:()=>T,lid:'AAA1',tmdb:'1'}),error=>error.code==='film_person_precondition');
 assert.equal(one(file,"SELECT COUNT(*) FROM film_external_id WHERE scheme='letterboxd'"),0);
 await agree(file,'identity_evidence_refuted');
}

{ // readiness: the cost of one reduction grows linearly with the rows of the proposition, whatever the shape of the withdrawals
 const stepsOf=(file,sql=claimLedgerReasonSql())=>{
  const result=sqliteSync(['-bail',file],{input:'.stats vmstep\n'+bound(sql)+';\n',encoding:'utf8',maxBuffer:1<<26});
  assert.equal(result.status,0,result.stderr);
  return Number(/VM-steps:\s+(\d+)/.exec(result.stdout+result.stderr)[1]);
 };
 const shape=(name,count)=>{
  const file=database();
  const make=(label,polarity,route,method,extra={})=>evidenceSql({key:key(name+label),polarity,route,method,root:sha(name+'root'+label),...extra});
  const statements=[];
  if(name==='wide'){
   for(let i=0;i<count;i++)statements.push(make('w'+i,'asserts','ratings_diary','page_check'));
   statements.push(make('r','restricts','letterboxd_export_import','title_year_search'));
  }
  if(name==='fan'){
   statements.push(make('a','asserts','owner_action','owner_statement',{order:1}),make('r','restricts','letterboxd_export_import','title_year_search'));
   for(let i=0;i<count;i++)statements.push(make('f'+i,'refutes','owner_action','owner_statement',{scope:key(name+'a'),order:2+i}));
  }
  if(name==='chain'){
   statements.push(make('c0','asserts','owner_action','owner_statement',{order:1}),make('r','restricts','letterboxd_export_import','title_year_search'));
   for(let i=1;i<=count;i++)statements.push(make('c'+i,'refutes','owner_action','owner_statement',{scope:key(name+'c'+(i-1)),order:1+i}));
  }
  const result=sqlite(file,'BEGIN;\n'+statements.join(';\n')+';\nCOMMIT;');
  assert.equal(result.status,0,result.stderr);
  return file;
 };
 for(const name of ['wide','fan','chain']){
  const small=stepsOf(shape(name,64)),large=stepsOf(shape(name,256));
  assert.ok(large/small<4.6,name+': four times the rows costs about four times the steps, not the square or the cube ('+small+' to '+large+')');
  assert.ok(large<200000,name+': 256 rows of one proposition stay far below the quadratic and cubic cost of the earlier walk ('+large+')');
 }
 // the eligible proof of S2 reuses the same prefix, so the shared fast path has the same bound
 {
  const proofSql='SELECT '+claimLedgerEligibleProofSql();
  const small=stepsOf(shape('chain',64),proofSql),large=stepsOf(shape('chain',256),proofSql);
  assert.ok(large/small<4.6,'eligible proof, chain: four times the rows costs about four times the steps ('+small+' to '+large+')');
  assert.ok(large<200000,'eligible proof, chain of 256: far below the cubic cost ('+large+')');
 }
 // and the answer at that size is still the right one: the 256-link chain is even, so the owner assert is back and lifts restricts
 const long=shape('chain',256);
 assert.equal(one(long,bound(claimLedgerReasonSql()))??null,null);
 assert.equal(one(shape('chain',255),bound(claimLedgerReasonSql())),'identity_evidence_restricted');
}

{ // readiness: seeded random ledgers of one proposition, the SQL and the JS reduction agree on the real schema
 let state=0x2f6e2b1;
 const random=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};
 const pick=list=>list[Math.floor(random()*list.length)];
 const kinds=[
  {polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search'},
  {polarity:'asserts',route:'ratings_diary',method:'page_check'},
  {polarity:'asserts',route:'ratings_diary',method:'page_check',origin:'reconstruction'},
  {polarity:'asserts',route:'owner_action',method:'owner_statement'},
  {polarity:'asserts',route:'owner_action',method:'owner_statement',origin:'reconstruction',rootless:true},
  {polarity:'refutes',route:'owner_action',method:'owner_statement'},
  {polarity:'refutes',route:'ratings_diary',method:'page_check'},
  {polarity:'refutes',route:'owner_action',method:'owner_statement',scoped:true},
  {polarity:'refutes',route:'owner_action',method:'owner_statement',scoped:true},
  {polarity:'refutes',route:'ratings_diary',method:'page_check',scoped:true},
 ];
 const verdicts=new Set();let built=0,reordered=0;
 for(let round=0;round<60;round++){
  const count=2+Math.floor(random()*11);
  const keys=[],specs=[];
  for(let i=0;i<count;i++){
   const kind=pick(kinds),id=key('fz'+round+'-'+i);
   if(kind.scoped&&!keys.length)continue;
   const options={key:id,polarity:kind.polarity,route:kind.route,method:kind.method,root:kind.rootless?null:sha('fz-root'+round+'-'+i),origin:kind.origin||'live'};
   if(kind.route==='owner_action')options.order=1+i;
   if(kind.scoped)options.scope=pick(keys);
   else if(keys.length&&kind.polarity==='asserts'&&kind.route==='owner_action'&&random()<0.15)options.supersedes=pick(keys);
   keys.push(id);specs.push(options);
  }
  // half of the rounds give the rows an explicit, scrambled `seq`: the schema accepts it (0041 only refuses a duplicate), so a withdrawal can sit BEFORE its target in `seq`
  if(round%2===1){const used=new Set();for(const options of specs){let value;do{value=1+Math.floor(random()*5000);}while(used.has(value));used.add(value);options.seq=value;}}
  // a random shape the schema refuses (for example a supersession of a row of another kind) is rebuilt without its supersessions
  let file=database();
  let result=sqlite(file,'BEGIN;\n'+specs.map(evidenceSql).join(';\n')+';\nCOMMIT;');
  if(result.status!==0){
   file=database();
   result=sqlite(file,'BEGIN;\n'+specs.map(options=>evidenceSql({...options,supersedes:null})).join(';\n')+';\nCOMMIT;');
   if(result.status!==0)continue;
  }
  built++;
  const loaded=rows(file,"SELECT seq,evidence_key,polarity,route,method,source_root,scope_evidence_key,supersedes_key,origin FROM film_identity_evidence WHERE relation='same_work' AND subject_kind='letterboxd_lid' AND subject_value='AAA1' AND object_kind='tmdb_movie' AND object_value='1' ORDER BY seq");
  const seqOf=new Map(loaded.map(row=>[row.evidence_key,row.seq]));
  if(loaded.some(row=>row.scope_evidence_key&&seqOf.has(row.scope_evidence_key)&&row.seq<seqOf.get(row.scope_evidence_key)))reordered++;
  const expected=classifyClaimLedger(loaded)?.reason??null;
  assert.equal(one(file,bound(claimLedgerReasonSql()))??null,expected,'round '+round);
  assert.equal(one(file,'SELECT '+bound(claimLedgerGuard('AAA1','1').sql)),expected==null?1:0,'guard, round '+round);
  assert.equal((await readClaimLedgerVeto(envOf(file).DB,{lid:'AAA1',tmdb:'1'}))?.reason??null,expected,'reader, round '+round);
  verdicts.add(expected);
 }
 assert.ok(built>=48,'most random ledgers are valid on the schema ('+built+' of 60)');
 assert.ok(reordered>=6,'enough random ledgers have a withdrawal below its target in seq, so the closure walk is compared too ('+reordered+')');
 assert.ok(verdicts.size>=3,'the random ledgers reach several different verdicts ('+[...verdicts].join(',')+')');
}

{ // readiness: the causal order is not the `seq` order. ADR 0184: a withdrawal withdraws the named key whenever it is present, wherever the two sit in `seq`.
 // The schema accepts an explicit `seq` (0041 refuses only a duplicate) and the scope trigger checks existence and proposition, not order.
 const assign=key('fwd-assign'),w1=key('fwd-w1'),w2=key('fwd-w2');
 const build=(seqs,withLift)=>{
  const file=database();
  evidence(file,{key:assign,polarity:'asserts',route:'owner_action',method:'owner_statement',root:sha('fwd'),order:1,seq:seqs[0]});
  evidence(file,{key:key('fwd-r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('fwd-r')});
  evidence(file,{key:w1,polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('fwd-w1'),scope:assign,order:2,seq:seqs[1]});
  if(seqs[2]!=null)evidence(file,{key:w2,polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('fwd-w2'),scope:w1,order:3,seq:seqs[2]});
  return file;
 };
 // target at seq 100, its withdrawal inserted later at seq 50: the assert is withdrawn, so restricts stands (the earlier reducer answered unresolved)
 const backwards=build([100,50]);
 assert.deepEqual(rows(backwards,"SELECT seq FROM film_identity_evidence WHERE evidence_key='"+assign+"' OR evidence_key='"+w1+"' ORDER BY seq").map(row=>row.seq),[50,100],'the real migrations store a withdrawal below its target in seq');
 await agree(backwards,'identity_evidence_restricted');
 // the same ledger in natural order gives the same answer
 await agree(build([null,null]),'identity_evidence_restricted');
 // a second withdrawal, below the first: an even chain restores the assert, whatever the seq order
 await agree(build([100,50,20]),null);
 await agree(build([20,50,100]),null);
 await agree(build([50,100,20]),null);
 // AIR-807 S2 eligible proof shares the same reduction: the fast walk and the closure answer it alike, whatever the seq order
 const proof=file=>readClaimLedgerEligibleProof(envOf(file).DB,{lid:'AAA1',tmdb:'1'});
 assert.equal(await proof(backwards),false,'a withdrawn owner assert is not an eligible proof, below its target in seq');
 assert.equal(await proof(build([null,null])),false);
 for(const seqs of [[100,50,20],[20,50,100],[50,100,20]])assert.equal(await proof(build(seqs)),true,'a withdrawn withdrawal restores the proof: '+seqs);
 // a row inserted after those gets a seq above every explicit one (the restricts row took 101) and the natural order resumes
 evidence(backwards,{key:key('fwd-later'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:sha('fwd-later')});
 assert.equal(Number(one(backwards,"SELECT seq FROM film_identity_evidence WHERE evidence_key='"+key('fwd-later')+"'")),102);
 await agree(backwards,null);
}

{ // readiness: a cycle cannot be stored by the schema for this proposition, so the closure walk is shown on a database with the target trigger dropped (test-only DDL)
 const file=database();
 assert.equal(sqlite(file,'DROP TRIGGER film_identity_evidence_scope_target').status,0);
 const a=key('cyc-a'),b=key('cyc-b');
 evidence(file,{key:a,polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('cyc-a'),scope:b,order:1});
 evidence(file,{key:b,polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('cyc-b'),scope:a,order:2});
 evidence(file,{key:key('cyc-lift'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:sha('cyc-lift')});
 await agree(file,'identity_evidence_unresolved');
 // and a scoped refutes whose target is absent withdraws nothing and is not a proposition-level refutes: restricts stands
 const dangling=database();
 assert.equal(sqlite(dangling,'DROP TRIGGER film_identity_evidence_scope_target').status,0);
 evidence(dangling,{key:key('dangling'),polarity:'refutes',route:'owner_action',method:'owner_statement',root:sha('dangling'),scope:key('absent'),order:1});
 evidence(dangling,{key:key('d-r'),polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:sha('d-r')});
 await agree(dangling,'identity_evidence_restricted');
}

{ // readiness: a veto that is already there or lands between planning and the ACTUAL fenced claim batch, with the caller's extra `claimLedgerGuard` pin beside the planner's own statement.
 const claim=(file,event,options)=>applyLetterboxdClaim(envOf(file,options),{event,now:()=>T,lid:'AAA1',tmdb:'1',extraGuards:[claimLedgerGuard('AAA1','1')]});
 const claimRows=file=>Number(one(file,"SELECT COUNT(*) FROM film_external_id WHERE scheme='letterboxd'"));
 const receipts=file=>rows(file,'SELECT state,attempts FROM canonical_write_receipt ORDER BY created_at');
 const refused=async(file,event,options)=>{try{await claim(file,event,options);}catch(error){return error.code;}return null;};
 const refute=(file,label)=>evidence(file,{key:key(label),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha(label)});

 const open=database();seed(open);
 assert.equal((await claim(open,'cohort:open')).state,'written');
 assert.equal(claimRows(open),1);

 const early=database();seed(early);refute(early,'early');
 const out=await claim(early,'cohort:early');
 assert.deepEqual([out.state,out.verdict,out.reason],['refused','conflict','identity_evidence_refuted'],'a refutation that is already there is refused by the plan');
 assert.equal(claimRows(early),0);
 assert.deepEqual(receipts(early),[],'nothing was reserved');

 const racing=database();seed(racing);let step=0;
 const options={onBatch:async()=>{step++;if(step===1)refute(racing,'race');}};
 assert.equal(await refused(racing,'cohort:race',options),'film_person_precondition','a refutation that lands between planning and the claim batch rolls the whole batch back');
 assert.equal(claimRows(racing),0);
 assert.equal(Number(one(racing,"SELECT COUNT(*) FROM canonical_revision")),Number(one(early,"SELECT COUNT(*) FROM canonical_revision")),'no revision was consumed by the refused batch');
 const stored=rows(racing,"SELECT value,trusted,conflicting FROM film_external_id WHERE film_id='"+FID+"' ORDER BY scheme");
 assert.deepEqual(stored,[{value:'1',trusted:1,conflicting:0}],'the Film keeps only its trusted TMDB claim');
 assert.deepEqual(receipts(racing).map(row=>row.state),['failed']);
 assert.equal(receipts(racing).length,1,'one receipt for the event, not one per attempt');

 // a caller pin (`extraGuards`) that stops holding mid-flight refuses the batch; the receipt of that event stays failed (deferred, never re-written), a NEW event writes exactly once and a repeat is free
 const pinned=database();seed(pinned);let moved=0;
 const pin={sql:"(SELECT original_title FROM film WHERE id=?)='Kept Title'",params:[FID]};
 const viaPin=(event,options)=>applyLetterboxdClaim(envOf(pinned,options),{event,now:()=>T,lid:'AAA1',tmdb:'1',extraGuards:[pin]});
 await assert.rejects(()=>viaPin('cohort:pin',{onBatch:async()=>{if(++moved===1)assert.equal(sqlite(pinned,"UPDATE film SET original_title='Moved'").status,0);}}),error=>error.code==='film_person_precondition');
 assert.equal(claimRows(pinned),0);
 assert.equal(sqlite(pinned,"UPDATE film SET original_title='Kept Title'").status,0);
 const retried=await viaPin('cohort:pin');
 assert.deepEqual([retried.state,retried.outcomeState],['deferred','failed'],'the refused event is not retried');
 assert.equal(claimRows(pinned),0);
 assert.equal((await viaPin('cohort:pin-again')).state,'written');
 assert.equal(claimRows(pinned),1);
 assert.deepEqual(receipts(pinned).map(row=>row.state).sort(),['applied','failed']);
 assert.equal((await viaPin('cohort:pin-again')).state,'already','a repeat is free');

 // a ledger row after the claim committed does not undo it: a claim is never deleted by the ledger
 const after=database();seed(after);
 assert.equal((await claim(after,'cohort:after')).state,'written');
 evidence(after,{key:key('later'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('later')});
 assert.equal(claimRows(after),1);
 assert.equal((await claim(after,'cohort:after')).state,'already');
}

{ // AIR-826: D1 refuses an expression tree deeper than 100. The veto as an assertion statement of a fenced batch must compile there and keep the verdict:
 // a clean ledger passes, a refuting one sets ok=0 (the CHECK that fails the whole batch). The wrapped `claimLedgerGuard` inside the assertion's nested SELECT is the shape that failed in production.
 const {claimLedgerGuardStatement}=await load('claim-ledger-veto.js');
 const run=(file,sql,params)=>{const DB=d1Standin(file,{exprDepth:100});return DB.batch([DB.prepare(sql).bind(...params)]);};
 const clean=database();seed(clean);
 sqlite(clean,"INSERT INTO film_person_cas (id,ok) VALUES (1,1) ON CONFLICT(id) DO UPDATE SET ok=1");
 const statement=claimLedgerGuardStatement('AAA1','1');
 assert.ok(statement.sql.startsWith('WITH RECURSIVE'),'the reduction is hoisted to the statement\'s own WITH');
 await run(clean,statement.sql,statement.params);
 assert.equal(one(clean,'SELECT ok FROM film_person_cas WHERE id=1'),1,'clean ledger: the assertion holds');
 const refuted=database();seed(refuted);
 evidence(refuted,{key:key('ref'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:sha('ref')});
 sqlite(refuted,"INSERT INTO film_person_cas (id,ok) VALUES (1,1) ON CONFLICT(id) DO UPDATE SET ok=1");
 await assert.rejects(()=>run(refuted,statement.sql,statement.params),/CHECK|constraint/i,'a refuting ledger fails the batch specifically by the CHECK on ok (not any other error)');
 const noRow=database();seed(noRow);
 assert.equal(sqlite(noRow,'DROP TRIGGER film_person_cas_no_delete;DELETE FROM film_person_cas').status,0);
 assert.equal(one(noRow,'SELECT count(*) FROM film_person_cas'),0,'the fence row is gone');
 await assert.rejects(()=>run(noRow,statement.sql,statement.params),/CHECK|constraint/i,'a missing fence row fails the batch by the same CHECK');
 const wrapped=claimLedgerGuard('AAA1','1');
 await assert.rejects(()=>run(clean,"INSERT INTO film_person_cas (id,ok) VALUES (1,(SELECT CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND ("+wrapped.sql+") THEN 1 ELSE 0 END)) ON CONFLICT(id) DO UPDATE SET ok=excluded.ok",wrapped.params),/too large|expr/i,'the wrapped shape is over the D1 depth limit (this is why production never committed)');
}
