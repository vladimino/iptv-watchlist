// ADR 0255 (Accepted, option A) / AIR-930: the dormant `historical_inferred_v1` planner, writer and correction (src/historical-inferred-claim.js) on the real migration chain over the sqlite3-CLI D1 stand-in.
// SYNTHETIC ids only. No Worker, R2, D1 or Cloudflare access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as H from '../src/historical-inferred-claim.js';
import {readAcceptedPairDecision,readHistoricalPairState} from '../src/claim-ledger-veto.js';
import {database as dbOf} from '../src/film-person-authority.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-hist-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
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
function database(stage='open'){
 const file=path.join(root,'c-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 if(['prepared','open','held'].includes(stage))assert.equal(sqlite(file,VERIFY).status,0);
 if(['prepared','open','held'].includes(stage))assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 if(stage==='open'||stage==='held')assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 if(stage==='open')assert.equal(sqlite(file,BASELINE).status,0);
 if(stage==='held')assert.equal(sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1").status,0);
 return file;
}
const envOf=(file,options)=>({DB:d1Standin(file,options)});
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const T='2026-12-12T10:00:00.000Z',U='2026-11-01T00:00:00.000Z';
const FID=k=>'film:tmdb:'+k;
const seedFilm=(file,k,{title='Kept Title',year=2001,ids=null}={})=>{
 const claims=ids||[['tmdb',String(k),1,0]];
 assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+FID(k)+"',2,'tmdb:"+k+"',"+q(title)+",'"+U+"');"+claims.map(([s,v,t,c])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID(k)+"','"+s+"','"+v+"',"+t+","+c+",NULL);").join('')+(year==null?'':"INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('"+FID(k)+"',1,"+year+",'[]','{}','"+U+"');")).status,0,sqlite(file,'SELECT 1').stderr);
};
let seq=0;
const evidenceSql=({key,film=FID(1),lid='AAA1',tmdb='1',polarity,route,method,root:r='r',scope=null,scopeKey=null,order=null})=>
 "INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES ("+[q(key),q(film),"'letterboxd_lid'",q(lid),"'same_work'","'tmdb_movie'",q(tmdb),q(polarity),q(route),q(method),q(sha(r)),q(scope),q(scopeKey),'NULL',q(U),"'live'",q('req-'+key),q(U),order==null?'NULL':order].join(',')+")";
const legacyRestrict=(file,{lid='AAA1',tmdb='1',tag='x'}={})=>{const r=sqlite(file,evidenceSql({key:sha('legacy'+tag+lid+tmdb),lid,tmdb,polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:'legacy'+tag}));assert.equal(r.status,0,r.stderr);};
const ENTRY=over=>({letterboxd:'AAA1',tmdb:'1',kind:'inferred',basis:H.COHORT_MARK_BASIS,sourceRef:sha('export'),recordRef:'rec-1',raw:{name:'Kept Title',year:2001},...over});
const pinOf=async(entries=[ENTRY()])=>{const checked=entries.map(e=>H.normalizeCohortEntry(e).entry);return {freezeDigest:sha('freeze'),cohortDigest:await H.cohortDigestOf(checked),frozenAt:'2026-11-18T00:00:00.000Z',ruleDigest:await H.ruleDigest()};};
const ext=(file,k=1)=>rows(file,"SELECT scheme,value,trusted,conflicting,provenance_json FROM film_external_id WHERE film_id='"+FID(k)+"' ORDER BY scheme,value");
const proved=(over={})=>{const file=database();seedFilm(file,1,over.film);legacyRestrict(file);return file;};
const REQ={event:'cohort:test',now:()=>T};
const hits=sql=>one(proved(),sql);
void hits;void seq;void readAcceptedPairDecision;void dbOf;

// --- 1. happy path, persisted_basis (no raw) and recomputed (raw consistent + candidate index) ---
{
 const file=proved();
 const env=envOf(file);
 const pin=await pinOf([ENTRY({raw:undefined})]);
 const plan=await H.planHistoricalInferredClaim(env,{entry:ENTRY({raw:undefined}),pin});
 assert.equal(plan.verdict,'pass',JSON.stringify(plan));
 assert.equal(plan.basis,'persisted_basis');
 const r=await H.applyHistoricalInferredClaim(env,{...REQ,entry:ENTRY({raw:undefined}),pin});
 assert.equal(r.state,'written',JSON.stringify(r));
 const claim=ext(file).find(c=>c.scheme==='letterboxd');
 assert.equal(claim.value,'AAA1');assert.equal(claim.trusted,1);
 const prov=JSON.parse(claim.provenance_json);
 assert.equal(prov.rule,'historical_inferred_v1');assert.equal(prov.basis,'persisted_basis');
 const state=await readHistoricalPairState(dbOf(env),{lid:'AAA1',tmdb:'1'});
 assert.equal(state.acceptedHistorical,true);
 // replay writes nothing
 const again=await H.applyHistoricalInferredClaim(env,{...REQ,entry:ENTRY({raw:undefined}),pin});
 assert.equal(again.state,'already');
}
{
 const file=proved();const env=envOf(file);const pin=await pinOf();
 const r=await H.applyHistoricalInferredClaim(env,{...REQ,entry:ENTRY(),pin,candidates:async()=>[]});
 assert.equal(r.state,'written',JSON.stringify(r));assert.equal(r.basis,'recomputed');
 const crit=await H.planHistoricalInferredClaim(envOf(proved()),{entry:ENTRY(),pin});
 assert.equal(crit.basis,'persisted_basis');assert.equal(crit.recomputedUnavailable,'candidate_index_absent');
}
// --- 2. contradiction / ambiguity / refusals ---
{
 const env=envOf(proved());const pin=await pinOf([ENTRY({raw:{name:'Other',year:2001}})]);
 const p=await H.planHistoricalInferredClaim(env,{entry:ENTRY({raw:{name:'Other',year:2001}}),pin,candidates:async()=>[]});
 assert.equal(p.verdict,'conflict');assert.equal(p.reason,'raw_contradicts_match');
 const amb=await H.planHistoricalInferredClaim(env,{entry:ENTRY(),pin:await pinOf(),candidates:async()=>['2']});
 assert.equal(amb.verdict,'not_proved');assert.equal(amb.reason,'ambiguous_candidates');
 const tv=await H.planHistoricalInferredClaim(env,{entry:ENTRY({tmdbType:'tv'}),pin:await pinOf()});
 assert.equal(tv.reason,'tmdb_not_movie');
 const badPin=await H.planHistoricalInferredClaim(env,{entry:ENTRY(),pin:{...(await pinOf()),ruleDigest:sha('x')}});
 assert.equal(badPin.reason,'rule_pin_mismatch');
}
// --- 3. correction: removal ---
{
 const file=proved();const env=envOf(file);const pin=await pinOf();
 const w=await H.applyHistoricalInferredClaim(env,{...REQ,entry:ENTRY(),pin});
 assert.equal(w.state,'written');
 const c=await H.correctHistoricalInferredClaim(env,{...REQ,lid:'AAA1',tmdb:'1',filmId:FID(1),evidenceKey:w.evidenceKey,correctionRef:'owner-approved-1'});
 assert.equal(c.state,'removed',JSON.stringify(c));
 assert.equal(ext(file).filter(x=>x.scheme==='letterboxd').length,0);
 // all rows retained
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM film_identity_evidence")),3);
 const re=await H.planHistoricalInferredClaim(env,{entry:ENTRY(),pin});
 assert.equal(re.verdict,'conflict');assert.equal(re.reason,'accepted_inference_retired');
 const rep=await H.correctHistoricalInferredClaim(env,{...REQ,lid:'AAA1',tmdb:'1',filmId:FID(1),evidenceKey:w.evidenceKey,correctionRef:'owner-approved-1'});
 assert.equal(rep.state,'already');
}

const verdictOf=async(file,over={})=>{const env=envOf(file);const entry=ENTRY({raw:undefined,...over});return H.planHistoricalInferredClaim(env,{entry,pin:await pinOf([entry])});};
const evId=(tag)=>sha('ev'+tag);
// --- 4. competition and vetoes: typed, nothing written ---
{
 let f=proved();assert.equal(sqlite(f,evidenceSql({key:evId('o'),lid:'BBB2',tmdb:'1',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search'})).status,0);
 let v=await verdictOf(f);assert.equal(v.verdict,'conflict');assert.equal(v.reason,'competing_export_code');
 f=proved();assert.equal(sqlite(f,evidenceSql({key:evId('m'),lid:'AAA1',tmdb:'2',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search'})).status,0);
 v=await verdictOf(f);assert.equal(v.verdict,'conflict');assert.equal(v.reason,'lid_linked_to_other_tmdb');
 f=proved();assert.equal(sqlite(f,evidenceSql({key:evId('a'),lid:'BBB2',tmdb:'1',polarity:'asserts',route:'ratings_diary',method:'page_check',root:'pc'})).status,0);
 v=await verdictOf(f);assert.equal(v.verdict,'conflict');assert.equal(v.reason,'contradicting_evidence');
 f=proved();assert.equal(sqlite(f,evidenceSql({key:evId('r'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:'rf'})).status,0);
 v=await verdictOf(f);assert.equal(v.verdict,'conflict',JSON.stringify(v));
 f=proved();assert.equal(sqlite(f,evidenceSql({key:evId('oa'),polarity:'refutes',route:'owner_action',method:'owner_statement',root:'oa',order:1})).status,0);
 v=await verdictOf(f);assert.notEqual(v.verdict,'pass');
 // lid admitted to another film / rated admission elsewhere
 f=proved();seedFilm(f,2);const adm=sqlite(f,"INSERT INTO film_lid_admission (lid,film_id,route,admitted_at,receipt_key,proof_version,final_url,slug,canonical_path,shortlink,type_marker,id_block_outcome,completeness_outcome,title,year,proof_digest,checked_at,redirect_status,page_status) VALUES ('AAA1','"+FID(2)+"','watchlist_admission','"+T+"','admission:lid:AAA1',1,'u','s','/p','AAA1','film','absent','complete','t',2001,'"+sha('pd')+"','"+T+"',301,200)");assert.equal(adm.status,0,adm.stderr);
 v=await verdictOf(f);assert.equal(v.verdict,'conflict');
 // another Film already claims the lid
 f=proved();seedFilm(f,2,{ids:[['tmdb','2',1,0],['letterboxd','AAA1',1,0]]});
 v=await verdictOf(f);assert.notEqual(v.verdict,'pass');
 // the Film holds a different letterboxd value
 f=proved();assert.equal(sqlite(f,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID(1)+"','letterboxd','ZZZ9',1,0,NULL)").status,0);
 v=await verdictOf(f);assert.notEqual(v.verdict,'pass');
 // no stored film for n
 f=database();legacyRestrict(f);v=await verdictOf(f);assert.equal(v.verdict,'not_proved');
 // unchanged: nothing written by any refusal
 assert.equal(Number(one(f,'SELECT COUNT(*) FROM film_external_id')),0);
}
// --- 5. authority not open: typed failure, never a verdict ---
{
 const f=database('held');const env=envOf(f);
 const heldPin=await pinOf();
 await assert.rejects(()=>H.planHistoricalInferredClaim(env,{entry:ENTRY(),pin:heldPin}),e=>e.code==='film_person_not_open'||/not_open|unavailable/.test(String(e.code)));
}
// --- 6. dry run writes nothing, batch counts, bound ---
{
 const f=proved();const env=envOf(f);const pin=await pinOf();
 const before=Number(one(f,'SELECT COUNT(*) FROM canonical_write_receipt'));
 const dry=await H.applyHistoricalInferredClaims(env,{event:'e',items:[{entry:ENTRY()}],pin,dryRun:true});
 assert.equal(dry.wouldWrite,1);assert.equal(dry.written,0);
 assert.equal(Number(one(f,'SELECT COUNT(*) FROM canonical_write_receipt')),before);
 assert.equal(ext(f).filter(x=>x.scheme==='letterboxd').length,0);
 await assert.rejects(()=>H.applyHistoricalInferredClaims(env,{event:'e',items:Array.from({length:H.HISTORICAL_RUN_CAP+1},(_,i)=>({entry:ENTRY({letterboxd:'L'+i})})),pin,dryRun:true}),e=>e.code==='film_person_bounded');
 const live=await H.applyHistoricalInferredClaims(env,{...REQ,items:[{entry:ENTRY()}],pin});
 assert.equal(live.written,1);
}
// --- 7. a source that moves between plan and commit fails the whole batch (nothing but the retry receipt) ---
{
 const f=proved();let step=0;
 const env=envOf(f,{onBatch:async()=>{step++;if(step===1)sqlite(f,evidenceSql({key:evId('late'),lid:'BBB2',tmdb:'1',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search'}));}});
 const r=await H.applyHistoricalInferredClaim(env,{...REQ,entry:ENTRY(),pin:await pinOf(),noReplay:true}).catch(e=>({state:'threw',code:e.code}));
 assert.notEqual(r.state,'written',JSON.stringify(r));
 assert.equal(ext(f).filter(x=>x.scheme==='letterboxd').length,0);
 assert.equal(Number(one(f,"SELECT COUNT(*) FROM film_identity_evidence WHERE source_scope='historical_inferred_v1'")),0);
}
// --- 8. consumers: the accepted pair is accepted for identity use; the plain pair is not; correction restores ---
{
 const f=proved();const env=envOf(f);const pin=await pinOf();
 let d=await readAcceptedPairDecision(dbOf(env),{lid:'AAA1',tmdb:'1'});
 assert.equal(d.identityAccepted,false);assert.equal(d.acceptedHistorical,false);
 const w=await H.applyHistoricalInferredClaim(env,{...REQ,entry:ENTRY(),pin});
 d=await readAcceptedPairDecision(dbOf(env),{lid:'AAA1',tmdb:'1'});
 assert.equal(d.identityAccepted,true);assert.equal(d.acceptedHistorical,true);assert.equal(d.eligible,false,'upstream eligibility unchanged');
 const c=await H.correctHistoricalInferredClaim(env,{...REQ,lid:'AAA1',tmdb:'1',filmId:FID(1),evidenceKey:w.evidenceKey,correctionRef:'ref-1'});
 assert.equal(c.state,'removed');
 d=await readAcceptedPairDecision(dbOf(env),{lid:'AAA1',tmdb:'1'});
 assert.equal(d.identityAccepted,false);assert.equal(d.acceptedHistorical,false);
}
// --- 9. correction with a pinned-but-wrong key is refused; an independent authoritative proof only withdraws the accepted row ---
{
 const f=proved();const env=envOf(f);const pin=await pinOf();
 const w=await H.applyHistoricalInferredClaim(env,{...REQ,entry:ENTRY(),pin});
 const bad=await H.correctHistoricalInferredClaim(env,{...REQ,lid:'AAA1',tmdb:'1',filmId:FID(1),evidenceKey:sha('nope'),correctionRef:'ref-1'});
 assert.equal(bad.state,'refused');
 assert.equal(ext(f).filter(x=>x.scheme==='letterboxd').length,1);
 assert.equal(sqlite(f,evidenceSql({key:evId('auth'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:'auth'})).status,0);
 const c=await H.correctHistoricalInferredClaim(env,{...REQ,lid:'AAA1',tmdb:'1',filmId:FID(1),evidenceKey:w.evidenceKey,correctionRef:'ref-2'});
 assert.equal(c.state,'withdrawn',JSON.stringify(c));
 assert.equal(ext(f).filter(x=>x.scheme==='letterboxd').length,1,'authoritatively proven claim stays');
}
console.log('ok');
// --- 10. the offline runner contract: dry run, pinned apply, STOP, replay, remainder ---
{
 const {runHistoricalInferred}=await import('../scripts/historical-inferred-runner.mjs');
 const f=proved();seedFilm(f,2,{title:'Two'});legacyRestrict(f,{lid:'BBB2',tmdb:'2'});
 const env=envOf(f);
 const entries=[ENTRY(),ENTRY({letterboxd:'BBB2',tmdb:'2',recordRef:'rec-2',raw:undefined})];
 const pin=await pinOf(entries);
 const dry=await runHistoricalInferred(env,{entries,pin});
 assert.equal(dry.state,'dry_run');assert.equal(dry.writes,0);assert.equal(dry.verdicts.pass,2,JSON.stringify(dry));
 assert.equal(JSON.stringify(dry).includes('AAA1'),false,'no ids in aggregate output');
 const refused=await runHistoricalInferred(env,{entries,pin,apply:true,confirmGo:true,requestId:'r1',expected:{count:2,cohortDigest:dry.cohortDigest,planDigest:sha('x')},...REQ});
 assert.equal(refused.reason,'pin_mismatch');assert.equal(ext(f).filter(x=>x.scheme==='letterboxd').length,0);
 const noGo=await runHistoricalInferred(env,{entries,pin,apply:true,expected:{}});
 assert.equal(noGo.reason,'apply_gate_missing');
 const applied=await runHistoricalInferred(env,{entries,pin,apply:true,confirmGo:true,requestId:'r1',expected:{count:2,cohortDigest:dry.cohortDigest,planDigest:dry.planDigest},...REQ});
 assert.equal(applied.state,'complete',JSON.stringify(applied));assert.equal(applied.written,2);assert.equal(applied.verified,2);
 const replay=await runHistoricalInferred(env,{entries,pin});
 assert.equal(replay.verdicts.pass,2);assert.equal(replay.already,2);
 // a wrong cohort digest is refused before any read
 const wrong=await runHistoricalInferred(env,{entries:[entries[0]],pin});
 assert.equal(wrong.reason,'cohort_digest_mismatch');
}

// --- 11. pure/SQL parity: seeded random ledgers, the SQL projections and classifyAcceptedPair agree on the real schema ---
{
 const {classifyAcceptedPair}=await import('../src/claim-ledger-veto.js');
 let state=0x51a7e3;
 const random=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};
 const pick=list=>list[Math.floor(random()*list.length)];
 const RULE='historical_inferred_v1';
 const kinds=[
  {polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search'},
  {polarity:'asserts',route:'letterboxd_export_import',method:'title_year',scope:RULE},
  {polarity:'asserts',route:'letterboxd_export_import',method:'title_year',scope:RULE},
  {polarity:'asserts',route:'ratings_diary',method:'page_check'},
  {polarity:'refutes',route:'ratings_diary',method:'page_check'},
  {polarity:'refutes',route:'owner_action',method:'owner_statement',withdraw:true},
  {polarity:'refutes',route:'owner_action',method:'owner_statement',withdraw:true},
  {polarity:'asserts',route:'owner_action',method:'owner_statement'},
 ];
 let built=0;const seen=new Set();
 for(let round=0;round<80;round++){
  const specs=[];const accepted=[];
  const count=1+Math.floor(random()*6);
  for(let i=0;i<count;i++){
   const kind=pick(kinds);
   if(kind.withdraw&&!accepted.length)continue;
   const spec={key:sha('par'+round+'-'+i),polarity:kind.polarity,route:kind.route,method:kind.method,root:'par'+round+'-'+i};
   if(kind.scope){spec.scope=kind.scope;accepted.push(spec.key);}
   if(kind.route==='owner_action')spec.order=1+i;
   if(kind.withdraw){spec.scope=RULE;spec.scopeKey=pick(accepted);}
   specs.push(spec);
  }
  if(!specs.length)continue;
  const file=database();
  const result=sqlite(file,'BEGIN;\n'+specs.map(evidenceSql).join(';\n')+';\nCOMMIT;');
  if(result.status!==0)continue;
  built++;
  const loaded=rows(file,"SELECT seq,evidence_key,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,origin FROM film_identity_evidence WHERE relation='same_work' AND subject_kind='letterboxd_lid' AND subject_value='AAA1' AND object_kind='tmdb_movie' AND object_value='1' ORDER BY seq");
  const pure=classifyAcceptedPair(loaded);
  const db=dbOf(envOf(file));
  const decision=await readAcceptedPairDecision(db,{lid:'AAA1',tmdb:'1'});
  const hist=await readHistoricalPairState(db,{lid:'AAA1',tmdb:'1'});
  const label='round '+round+' '+JSON.stringify(pure);
  assert.equal(decision.acceptedHistorical,pure.acceptedHistorical,label);
  assert.equal(decision.identityAccepted,pure.identityAccepted,label);
  assert.equal(decision.eligible,pure.eligible,label);
  assert.equal((decision.veto?.reason)??null,pure.veto?.reason??null,label);
  assert.equal((decision.identityVeto?.reason)??null,pure.identityVeto?.reason??null,label);
  assert.equal(hist.candidateOk,pure.candidateOk,label);
  assert.equal(hist.retiredAccepted,pure.retiredAccepted,label);
  seen.add([pure.acceptedHistorical,pure.candidateOk,pure.retiredAccepted,pure.identityAccepted].join());
 }
 assert.ok(built>=50,'most random ledgers are valid on the schema ('+built+')');
 assert.ok(seen.size>=4,'the random ledgers reach several distinct states ('+[...seen].join(' | ')+')');
}
console.log('parity ok');
