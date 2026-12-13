// ADR 0255 (Accepted, option A) / AIR-930: the dormant `historical_inferred_v1` planner, writer and correction (src/historical-inferred-claim.js) on the real migration chain over the sqlite3-CLI D1 stand-in.
// SYNTHETIC ids only. No Worker, R2, D1 or Cloudflare access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import * as V from '../src/claim-ledger-veto.js';
import {fenced} from '../src/canonical-mutations.js';
import {sqliteSync} from './sqlite-session.mjs';
import * as H from '../src/historical-inferred-claim.js';
import {readYearWitness} from '../src/historical-inferred-ledger.js';
import * as R from '../scripts/historical-inferred-runner.mjs';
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
// EVERY database access of this file runs at D1's real expression-depth limit (review P1.4): the sqlite3 CLI allows 1000, D1 refuses a tree deeper than 100.
const envOf=(file,options)=>({DB:d1Standin(file,{exprDepth:100,...options})});
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const T='2026-12-12T10:00:00.000Z',U='2026-11-01T00:00:00.000Z';
const FID=k=>'film:tmdb:'+k;
const seedFilm=(file,k,{title='Kept Title',year=2001,ids=null}={})=>{
 const claims=ids||[['tmdb',String(k),1,0]];
 assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+FID(k)+"',2,'tmdb:"+k+"',"+q(title)+",'"+U+"');"+claims.map(([s,v,t,c])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID(k)+"','"+s+"','"+v+"',"+t+","+c+",NULL);").join('')+(year==null?'':"INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('"+FID(k)+"',1,"+year+",'[]','{}','"+U+"');")).status,0,sqlite(file,'SELECT 1').stderr);
};
let seq=0;
const evidenceSql=({key,film=FID(1),lid='L1',tmdb='1',polarity,route,method,root:r='r',scope=null,scopeKey=null,order=null})=>
 "INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES ("+[q(key),q(film),"'letterboxd_lid'",q(lid),"'same_work'","'tmdb_movie'",q(tmdb),q(polarity),q(route),q(method),q(sha(r)),q(scope),q(scopeKey),'NULL',q(U),"'live'",q('req-'+key),q(U),order==null?'NULL':order].join(',')+")";
const legacyRestrict=(file,{lid='AAA1',tmdb='1',tag='x'}={})=>{const r=sqlite(file,evidenceSql({key:sha('legacy'+tag+lid+tmdb),lid,tmdb,polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:'legacy'+tag}));assert.equal(r.status,0,r.stderr);};

const REQ={event:'cohort:test',now:()=>T};
const ext=(file,k)=>rows(file,"SELECT * FROM film_external_id WHERE film_id='"+FID(k)+"'");
const SRC_REF=sha('export-archive');
const BASIS=H.COHORT_MARK_BASIS;
const ENTRY=(k=1,over={})=>({letterboxd:'L'+k,tmdb:String(k),kind:'inferred',basis:BASIS,sourceRef:SRC_REF,recordRef:'lb-L'+k,...over});
const putDoc=(file,key,value)=>{const text=JSON.stringify(value),tag=sha(text);assert.equal(sqlite(file,"DELETE FROM ratings_document WHERE key="+q(key)+";INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ("+q(key)+",0,"+q(text)+",'"+tag+"','"+U+"')").status,0);};
const getDoc=(file,key)=>{const r=rows(file,"SELECT body FROM ratings_document WHERE key="+q(key));return r.length?JSON.parse(r[0].body):null;};
// The retained Ratings side of one inferred pair: the link index (both aliases to ONE record key) and the fact record carrying the persisted `inferredPairs` mark (or `identity`).
const seedRetained=(file,k,{key='lb-L'+k,mark='pairs',sourceRef=SRC_REF,basis=BASIS,extraPairs=[],links=null}={})=>{
 const index=getDoc(file,'letterboxd/facts/links.json')||{};
 index['letterboxd:L'+k]=key;index['tmdb:'+k]=key;
 putDoc(file,'letterboxd/facts/links.json',index);
 const record={schemaVersion:1,factKey:key,links:links||{letterboxd:'L'+k,tmdb:String(k)},redirectTo:null,migrating:null};
 if(mark==='identity')record.identity={kind:'inferred',basis,sourceRef};
 if(mark==='pairs')record.inferredPairs=[{kind:'inferred',basis,sourceRef,letterboxd:'L'+k,tmdb:String(k)},...extraPairs];
 putDoc(file,'letterboxd/facts/films/'+key+'.json',record);
};
const FROZEN='2026-11-18T00:00:00.000Z';
const freezeOf=async(entries,frozenAt=FROZEN)=>{
 const sealed=await H.sealFreeze({schemaVersion:1,frozenAt,entries});assert.equal(sealed.ok,true,JSON.stringify(sealed));
 return {freeze:sealed.freeze,pin:{freezeDigest:sealed.freeze.digest,frozenAt,ruleDigest:await H.ruleDigest()}};
};
// A world: Films 1..count (tmdb claim, stored title/year), the legacy inference-only restriction, the retained Ratings pair. `n`: the number of pairs.
const world=(count=1,over={})=>{
 const file=database();
 for(let k=1;k<=count;k++){seedFilm(file,k,{title:'Title '+k,year:2000+k,...(over.film||{})});legacyRestrict(file,{lid:'L'+k,tmdb:String(k)});seedRetained(file,k,over.retained||{});}
 return file;
};
const plan=async(file,k=1,over={})=>{
 const {freeze,pin}=over.fp||await freezeOf([ENTRY(k,over.entry||{})]);
 return {result:await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L'+k,tmdb:String(k)},freeze,pin,candidates:over.candidates}),freeze,pin};
};
const apply=async(file,k=1,over={})=>{
 const fp=over.fp||await freezeOf([ENTRY(k,over.entry||{})]);
 const env=over.env||envOf(file,over.standin);
 return H.applyHistoricalInferredClaim(env,{...REQ,pair:{letterboxd:'L'+k,tmdb:String(k)},freeze:fp.freeze,pin:fp.pin,candidates:over.candidates,expect:over.expect,approvedPins:over.approvedPins,noReplay:over.noReplay});
};
const claims=(file,k=1)=>ext(file,k).filter(x=>x.scheme==='letterboxd');
const histRows=file=>Number(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE source_scope='historical_inferred_v1'"));
const completeIndex=(ids,file)=>async({year})=>({complete:true,ids,witness:await readYearWitness(dbOf(envOf(file)),year)});

// --- 1. happy path: persisted_basis (no raw) and recomputed (raw consistent + a complete index), every write at depth 100 ---
{
 const file=world();
 const p=await plan(file);
 assert.equal(p.result.verdict,'pass',JSON.stringify(p.result));assert.equal(p.result.basis,'persisted_basis');
 const r=await apply(file);assert.equal(r.state,'written',JSON.stringify(r));
 const claim=claims(file)[0];assert.equal(claim.trusted,1);
 const prov=JSON.parse(claim.provenance_json);assert.equal(prov.rule,'historical_inferred_v1');assert.equal(prov.basis,'persisted_basis');
 assert.equal((await readHistoricalPairState(dbOf(envOf(file)),{lid:'L1',tmdb:'1'})).acceptedHistorical,true);
 assert.equal((await apply(file)).state,'already','replay writes nothing');
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE origin='historical_inferred_claim' AND state='applied'")),1);
 // recomputed
 const f2=world();
 const entry=ENTRY(1,{raw:{name:'title 1',year:2001}});
 const fp=await freezeOf([entry]);
 const w=await apply(f2,1,{fp,candidates:completeIndex(['1'],f2)});assert.equal(w.state,'written',JSON.stringify({s:w.state,r:w.reason,d:w.detail}));assert.equal(w.basis,'recomputed');
}
// --- 2. raw and candidate rules: no fallback ---
{
 const file=world();
 const withRaw=(raw)=>({entry:{raw}});
 let v=(await plan(file,1,{...withRaw({name:'Title 1',year:2001})})).result;
 assert.equal(v.reason,'candidate_index_unavailable');assert.equal(v.verdict,'not_proved');
 v=(await plan(file,1,{...withRaw({name:'Title 1',year:2001}),candidates:async()=>({ids:[]})})).result;assert.equal(v.reason,'candidate_index_incomplete');
 v=(await plan(file,1,{...withRaw({name:'Title 1',year:2001}),candidates:async()=>{throw new Error('down');}})).result;assert.equal(v.reason,'candidate_index_unavailable');
 v=(await plan(file,1,{...withRaw({name:'Title 1',year:2001}),candidates:completeIndex(['1','7'],file)})).result;assert.equal(v.reason,'ambiguous_candidates');
 v=(await plan(file,1,withRaw({name:'Other',year:2001}))).result;assert.equal(v.verdict,'conflict');assert.equal(v.reason,'raw_contradicts_match');
 v=(await plan(file,1,withRaw({name:'Title 1',year:1999}))).result;assert.equal(v.reason,'raw_contradicts_match');
 // only one raw part retained: persisted_basis (a missing part is neither required nor a contradiction)
 v=(await plan(file,1,withRaw({name:'Title 1',year:null}))).result;assert.equal(v.verdict,'pass');assert.equal(v.basis,'persisted_basis');
 assert.equal((await H.sealFreeze({schemaVersion:1,frozenAt:FROZEN,entries:[ENTRY(1,{raw:{name:'Title 1',year:'x'}})]})).ok,false,'a damaged raw never seals into a freeze');
}
// --- 3. P1.1: the freeze is the authority, not caller JSON ---
{
 const file=world(2);
 const {freeze,pin}=await freezeOf([ENTRY(1)]);
 // a pair outside the pinned freeze (created after it)
 let v=await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L2',tmdb:'2'},freeze,pin});assert.equal(v.reason,'not_in_cohort');
 // an unsealed, caller-built object and a pin of another freeze
 v=await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L1',tmdb:'1'},freeze:{entries:new Map(),competing:new Set()},pin});assert.equal(v.reason,'freeze_not_sealed');
 const other=await freezeOf([ENTRY(1),ENTRY(2)]);
 v=await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L1',tmdb:'1'},freeze,pin:other.pin});assert.equal(v.reason,'freeze_pin_mismatch');
 v=await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L1',tmdb:'1'},freeze,pin:{...pin,ruleDigest:sha('x')}});assert.equal(v.reason,'rule_pin_mismatch');
 // a fabricated recordRef, a re-sourced mark, a record with no mark, a record carrying another pair
 assert.equal((await plan(file,1,{entry:{recordRef:'lb-forged'}})).result.reason,'record_ref_differs');
 assert.equal((await plan(file,1,{entry:{sourceRef:sha('other-archive')}})).result.reason,'mark_differs_from_freeze');
 const bare=world();seedRetained(bare,1,{mark:'none'});assert.equal((await plan(bare)).result.reason,'not_marked_inferred');
 const comp=world();seedRetained(comp,1,{extraPairs:[{kind:'inferred',basis:BASIS,sourceRef:SRC_REF,letterboxd:'L1',tmdb:'9'}]});assert.equal((await plan(comp)).result.reason,'competing_pair_on_record');
 const ident=world();seedRetained(ident,1,{mark:'identity'});assert.equal((await plan(ident)).result.verdict,'pass');
 const alias=world();{const idx=getDoc(alias,'letterboxd/facts/links.json');idx['letterboxd:B2']='lb-L1';putDoc(alias,'letterboxd/facts/links.json',idx);}
 assert.equal((await plan(alias)).result.reason,'ratings_link_ambiguous');
 const ptr=world();{const idx=getDoc(ptr,'letterboxd/facts/links.json');idx['tmdb:1']='lb-other';putDoc(ptr,'letterboxd/facts/links.json',idx);}
 assert.equal((await plan(ptr)).result.reason,'ratings_link_points_elsewhere');
 // competition INSIDE the freeze: A->n and B->n, A->n and A->n' are both conflicts before any selection
 const dup=world(2);
 const fp1=await freezeOf([ENTRY(1),ENTRY(2,{tmdb:'1',recordRef:'lb-L2'})]);
 for(const k of [[ 'L1','1'],['L2','1']])assert.equal((await H.planHistoricalInferredClaim(envOf(dup),{pair:{letterboxd:k[0],tmdb:k[1]},freeze:fp1.freeze,pin:fp1.pin})).reason,'competing_in_freeze');
 const fp2=await freezeOf([ENTRY(1),ENTRY(1,{tmdb:'2'})]);
 assert.equal((await H.planHistoricalInferredClaim(envOf(dup),{pair:{letterboxd:'L1',tmdb:'1'},freeze:fp2.freeze,pin:fp2.pin})).reason,'competing_in_freeze');
 assert.equal(claims(dup,1).length,0);assert.equal(histRows(dup),0);
 {const {freeze}=await freezeOf([ENTRY(1)]);assert.throws(()=>freeze.entries.set('x',1));assert.throws(()=>freeze.entries.delete('L1|1'));assert.throws(()=>freeze.competing.add('x'));assert.throws(()=>freeze.entries.clear(),'a sealed freeze cannot be mutated');}
 assert.equal((await H.sealFreeze({schemaVersion:2,frozenAt:FROZEN,entries:[]})).ok,false);
 assert.equal((await H.sealFreeze({schemaVersion:1,frozenAt:FROZEN,entries:[ENTRY(1),ENTRY(1)]})).ok,false);
}
// --- 4. competition, vetoes, refusals: typed, nothing written ---
{
 const verdictOf=async(file,over)=>(await plan(file,1,over)).result;
 let f=world();assert.equal(sqlite(f,evidenceSql({key:sha('o'),lid:'B2',tmdb:'1',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search'})).status,0);
 let v=await verdictOf(f);assert.equal(v.reason,'competing_export_code');
 f=world();assert.equal(sqlite(f,evidenceSql({key:sha('m'),lid:'L1',tmdb:'2',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search'})).status,0);
 assert.equal((await verdictOf(f)).reason,'lid_linked_to_other_tmdb');
 f=world();assert.equal(sqlite(f,evidenceSql({key:sha('a'),lid:'B2',tmdb:'1',polarity:'asserts',route:'ratings_diary',method:'page_check',root:'pc'})).status,0);
 assert.equal((await verdictOf(f)).reason,'contradicting_evidence');
 f=world();assert.equal(sqlite(f,evidenceSql({key:sha('r'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:'rf'})).status,0);
 assert.equal((await verdictOf(f)).verdict,'conflict');
 f=world();assert.equal(sqlite(f,evidenceSql({key:sha('oa'),polarity:'refutes',route:'owner_action',method:'owner_statement',root:'oa',order:1})).status,0);
 assert.notEqual((await verdictOf(f)).verdict,'pass');
 f=world(2);{const adm=sqlite(f,"INSERT INTO film_lid_admission (lid,film_id,route,admitted_at,receipt_key,proof_version,final_url,slug,canonical_path,shortlink,type_marker,id_block_outcome,completeness_outcome,title,year,proof_digest,checked_at,redirect_status,page_status) VALUES ('L1','"+FID(2)+"','watchlist_admission','"+T+"','admission:lid:L1',1,'u','s','/p','L1','film','absent','complete','t',2001,'"+sha('pd')+"','"+T+"',301,200)");assert.equal(adm.status,0,adm.stderr);}
 assert.equal((await verdictOf(f)).verdict,'conflict');
 f=world(2);assert.equal(sqlite(f,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID(2)+"','letterboxd','L1',1,0,NULL)").status,0);
 assert.notEqual((await verdictOf(f)).verdict,'pass');
 f=world();assert.equal(sqlite(f,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID(1)+"','letterboxd','ZZZ9',1,0,NULL)").status,0);
 assert.notEqual((await verdictOf(f)).verdict,'pass');
 f=world();assert.equal((await verdictOf(f,{entry:{tmdbType:'tv'}})).reason,'tmdb_not_movie');
}

// ---- shared helpers for the race, runner and correction sections ----
const authorityOf=file=>({filmPersonGeneration:Number(one(file,'SELECT generation FROM film_person_authority WHERE id=1')),schemaVersion:Number(one(file,'SELECT version FROM schema_contract WHERE id=1')),ownerReviewGeneration:Number(one(file,'SELECT generation FROM owner_review_authority WHERE id=1')),ownerReviewWrites:String(one(file,'SELECT writes FROM owner_review_authority WHERE id=1'))});
const receipts=file=>Number(one(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE origin='historical_inferred_claim' AND state='applied'"));
const snapshot=file=>JSON.stringify([ext(file,1),histRows(file),receipts(file)]);
const hookAfterPlan=(file,mutateSql,{times=1}={})=>{
 // The stand-in runs the batch after the planner's reads: a statement executed on the FIRST batch() call models a late movement between plan and commit.
 const standin=d1Standin(file,{exprDepth:100});let fired=0;
 const wrapped={prepare:s=>standin.prepare(s),batch:async list=>{if(fired<times&&list.length>3){fired++;{const m=sqlite(file,mutateSql);assert.equal(m.status,0,String(m.stderr)+mutateSql.slice(0,120));}}return standin.batch(list);},exec:(...a)=>standin.exec?.(...a)};
 return {DB:wrapped};
};

// --- 5. P1.1 races between plan and commit: zero claim/evidence writes, no silent replan ---
{
 const RACES=[
  ['source document changed',"UPDATE ratings_document SET etag='"+sha('moved')+"' WHERE key='letterboxd/facts/links.json'"],
  ['source record changed',"UPDATE ratings_document SET etag='"+sha('moved2')+"' WHERE key='letterboxd/facts/films/lb-L1.json'"],
  ['generation moved (held)',"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1"],
  ['late competitor on the code',evidenceSql({key:sha('late-c'),lid:'B2',tmdb:'1',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:'late'})],
  ['late veto',evidenceSql({key:sha('late-v'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:'late-v'})],
  ['film revision moved',"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+FID(1)+"',1,'"+T+"') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1"],
  ['film facts changed',"UPDATE film SET original_title='Changed' WHERE id='"+FID(1)+"'"],
 ];
 for(const [name,sql] of RACES){
  const file=world();const before=snapshot(file);
  const fp=await freezeOf([ENTRY(1)]);
  const r=await H.applyHistoricalInferredClaim(hookAfterPlan(file,sql),{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,noReplay:true});
  assert.notEqual(r.state,'written','race "'+name+'" must not write: '+JSON.stringify(r));
  assert.equal(claims(file).length,0,name);assert.equal(histRows(file),0,name);assert.equal(receipts(file),0,name);
 }
 // pins: an approved item whose fresh plan differs (here: the Film's stored facts) is a `drift` refusal before any batch
 const file=world();const fp=await freezeOf([ENTRY(1)]);
 const pl=await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin});
 const pins=H.pinsOf(pl);
 {const idx=getDoc(file,'letterboxd/facts/links.json');idx['letterboxd:UNRELATED']='lb-unrelated';putDoc(file,'letterboxd/facts/links.json',idx);}
 const d=await apply(file,1,{fp,expect:pins,noReplay:true});assert.equal(d.state,'refused');assert.equal(d.reason,'drift');assert.equal(claims(file).length,0);
}

// P1.1a: the uniqueness answer carries the witness it was read under, and the write asserts it
{
 const raw={name:'Title 1',year:2001};
 const file=world();
 let v=(await plan(file,1,{entry:{raw},candidates:async()=>({complete:true,ids:['1']})})).result;assert.equal(v.reason,'candidate_index_incomplete');
 // stale: the cached answer predates a same-title/year Film that arrived afterwards
 const cached=await completeIndex(['1'],file)({year:2001});
 seedFilm(file,9,{title:'Title 1',year:2001});
 v=(await plan(file,1,{entry:{raw},candidates:async()=>cached})).result;assert.equal(v.reason,'candidate_index_stale');
 // late: the answer is current at plan time, a competing Film lands between the plan and the batch -> the batch fails whole
 const f2=world();const fp=await freezeOf([ENTRY(1,{raw})]);
 const st=hookAfterPlan(f2,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:77',2,'tmdb:77','Title 1','"+U+"');INSERT INTO film_metadata (film_id,schema_version,genres_json,payload_json,year,updated_at) VALUES ('film:tmdb:77',1,'[]','{}',2001,'"+U+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:77','tmdb','77',1,0,NULL);");
 const r=await H.applyHistoricalInferredClaim(st,{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,candidates:completeIndex(['1'],f2),noReplay:true});
 assert.notEqual(r.state,'written',JSON.stringify(r));assert.equal(claims(f2).length,0);assert.equal(histRows(f2),0);
}
// P1.2c: the witness is the EXACT read-set, not a checksum. A trusted Film of the same year whose title changes between the plan and the commit to a title of the SAME length, first and last code point as before
// ('Tilde 1' -> 'Title 1': identical count, total length and edge checksums) now makes the pair have two candidates; the guarded commit must refuse it. So must a moved trusted TMDB ownership with every title unchanged.
for(const [label,seed,mutate] of [
 ['same-length rename',{title:'Tilde 1'},"UPDATE film SET original_title='Title 1' WHERE id='film:tmdb:5';"],
 ['untrusted same-title Film becomes a trusted owner (every title unchanged)',{title:'Title 1',ids:[['tmdb','5',0,0]]},"UPDATE film_external_id SET trusted=1 WHERE film_id='film:tmdb:5' AND scheme='tmdb';"],
 ['trusted ownership moves to another Film (every title unchanged)',{title:'Tilde 1'},"UPDATE film_external_id SET film_id='film:tmdb:6' WHERE film_id='film:tmdb:5' AND scheme='tmdb';"],
 ['titles swapped between two Films (the exact read-set moved: fail closed)',{title:'Tilde 1'},"UPDATE film SET original_title='Tilde 2' WHERE id='film:tmdb:5';UPDATE film SET original_title='Tilde 1' WHERE id='film:tmdb:6';"],
]){
 const f=world();seedFilm(f,5,{year:2001,...seed});seedFilm(f,6,{title:'Tilde 2',year:2001});
 const fp=await freezeOf([ENTRY(1,{raw:{name:'Title 1',year:2001}})]);
 const st=hookAfterPlan(f,mutate);
 const r=await H.applyHistoricalInferredClaim(st,{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,candidates:completeIndex(['1'],f),noReplay:true});
 assert.equal(r.state,'refused',label+': '+JSON.stringify(r));assert.equal(r.reason,'moved_during_commit',label);assert.equal(claims(f).length,0,label);assert.equal(histRows(f),0,label);
}
// the same exact read-set survives unrelated writes: another LID write and a Film revision of a different year leave the pair provable
{
 const f=world();seedFilm(f,5,{title:'Tilde 1',year:2001});seedFilm(f,8,{title:'Other',year:1999});
 const fp=await freezeOf([ENTRY(1,{raw:{name:'Title 1',year:2001}})]);
 const st=hookAfterPlan(f,"UPDATE film SET updated_at='2026-12-01T00:00:00.000Z' WHERE id='film:tmdb:8';UPDATE film SET original_title='Another' WHERE id='film:tmdb:8';");
 const r=await H.applyHistoricalInferredClaim(st,{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,candidates:completeIndex(['1'],f),noReplay:true});
 assert.equal(r.state,'written',JSON.stringify(r));
}
// a year too large to witness is not provable
{
 const f=world();const fp=await freezeOf([ENTRY(1,{raw:{name:'Title 1',year:2001}})]);
 const v=(await plan(f,1,{entry:{raw:{name:'Title 1',year:2001}},candidates:async()=>({complete:true,ids:['1'],witness:{count:1,text:'x'}})})).result;
 assert.equal(v.reason,'candidate_index_stale','a forged or outdated witness text never equals the stored read-set');
}
const memProgress=()=>{let rec=null;return {load:async()=>rec&&structuredClone(rec),save:async r=>{rec=structuredClone(r);},peek:()=>rec};};
// --- 6. runner: one approval over one manifest, bounded resumable invocations, replay, unknown/drift ---
{

 const N=H.HISTORICAL_RUN_CAP+5;
 const file=world(N);
 const env=envOf(file);
 const fp=await freezeOf(Array.from({length:N},(_,i)=>ENTRY(i+1)));
 const EXE='a'.repeat(40);
 const built=await R.buildManifest(env,{freeze:fp.freeze,pin:fp.pin,executable:EXE,actualExecutable:EXE,authority:authorityOf(file)});
 assert.equal((await R.buildManifest(env,{freeze:fp.freeze,pin:fp.pin,executable:EXE,actualExecutable:'b'.repeat(40),authority:authorityOf(file)})).refused,'executable_mismatch','the executable is checked at build too');
 assert.ok(built.manifest,JSON.stringify(built));assert.equal(built.aggregate.selected,N);assert.equal(built.aggregate.writes,0);assert.equal(histRows(file),0,'H2 writes nothing');
 assert.ok(!JSON.stringify(built.aggregate).includes('L1"'),'the aggregate carries no ids');
 const prog=memProgress();
 const run=extra=>R.executeManifest(envOf(file),{manifest:built.manifest,freeze:fp.freeze,pin:fp.pin,expectedDigest:built.manifest.digest,confirmGo:true,requestId:'req-1',executable:EXE,actualExecutable:EXE,now:()=>T,progress:prog,...extra});
 assert.equal((await run({progress:null})).reason,'progress_required');
 // gates
 assert.equal((await run({confirmGo:false})).reason,'apply_gate_missing');
 assert.equal((await run({expectedDigest:sha('other')})).reason,'manifest_pin_mismatch');
 assert.equal((await run({executable:'b'.repeat(40)})).reason,'executable_mismatch');
 assert.equal((await run({actualExecutable:'b'.repeat(40)})).reason,'executable_mismatch','the checked-out executable, not the CLI string, is pinned');
 assert.equal((await R.buildManifest(env,{freeze:fp.freeze,pin:fp.pin,executable:EXE,actualExecutable:EXE,authority:{...authorityOf(file),ownerReviewGeneration:99}})).refused,'authority_pin_mismatch','every authority pin is compared with the live stores');
 assert.equal(built.manifest.dispositions.length,N,'private per-pair dispositions are retained');
 assert.equal((await run({limit:H.HISTORICAL_RUN_CAP+1})).reason,'limit_invalid');
 assert.equal(histRows(file),0);
 // invocation 1: bounded
 const r1=await run({});assert.equal(r1.writtenNow,H.HISTORICAL_RUN_CAP);assert.equal(r1.state,'partial');assert.equal(r1.pending,N-H.HISTORICAL_RUN_CAP);assert.equal(r1.done,H.HISTORICAL_RUN_CAP);
 assert.equal(r1.done+r1.pending+r1.unknown+r1.drift,r1.total,'accounting sums to the total');
 // invocation 2: the SAME approval resumes; the earlier items are recognized exactly (done), not rewritten
 const r2=await run({});assert.equal(r2.state,'complete');assert.equal(r2.writtenNow,N-H.HISTORICAL_RUN_CAP);assert.equal(r2.done,N);
 const after=histRows(file),rc=receipts(file);assert.equal(after,N);assert.equal(rc,N);
 // replay: no write, no receipt
 const r3=await run({});assert.equal(r3.state,'complete');assert.equal(r3.writtenNow,0);assert.equal(r3.done,N);assert.equal(histRows(file),after);assert.equal(receipts(file),rc);
}
{
 // late movement between manifest and execution: STOP on drift, nothing further written
 const file=world(3);const fp=await freezeOf([1,2,3].map(k=>ENTRY(k)));const EXE='c'.repeat(40);
 const built=await R.buildManifest(envOf(file),{freeze:fp.freeze,pin:fp.pin,executable:EXE,actualExecutable:EXE,authority:authorityOf(file)});
 const first=built.manifest.items[0];
 {const key='letterboxd/facts/films/lb-L'+first.lid.slice(1)+'.json';const rec=getDoc(file,key);rec.note='moved';putDoc(file,key,rec);}
 const r=await R.executeManifest(envOf(file),{manifest:built.manifest,freeze:fp.freeze,pin:fp.pin,expectedDigest:built.manifest.digest,confirmGo:true,requestId:'r',executable:EXE,actualExecutable:EXE,now:()=>T,progress:memProgress()});
 assert.equal(r.state,'stopped');assert.equal(r.drift,1);assert.equal(r.writtenNow,0);assert.equal(histRows(file),0);assert.equal(r.done+r.pending+r.unknown+r.drift,r.total);
 // loss BEFORE the commit: the receipt is reserved but the batch never ran; the next invocation meets the SAME exact receipt (stable per-item event) and STOPS, it never reserves a new one
 const f3=world(2);const fp3=await freezeOf([1,2].map(k=>ENTRY(k)));
 const b3=await R.buildManifest(envOf(f3),{freeze:fp3.freeze,pin:fp3.pin,executable:EXE,actualExecutable:EXE,authority:authorityOf(f3)});
 const in3=d1Standin(f3,{exprDepth:100});let dropped=false;
 const dropping={DB:{prepare:s=>in3.prepare(s),batch:async list=>{if(!dropped&&list.length>10){dropped=true;throw Object.assign(new Error('lost'),{code:'d1_lost'});}return in3.batch(list);}}};
 const prog3=memProgress();
 const run3=env=>R.executeManifest(env,{manifest:b3.manifest,freeze:fp3.freeze,pin:fp3.pin,expectedDigest:b3.manifest.digest,confirmGo:true,requestId:'any-'+Math.random(),executable:EXE,actualExecutable:EXE,now:()=>T,progress:prog3});
 const l1=await run3(dropping);assert.equal(histRows(f3),0);assert.ok(l1.unknown>=1||l1.state==='stopped',JSON.stringify(l1));
 const pendingBefore=Number(one(f3,"SELECT COUNT(*) FROM canonical_write_receipt WHERE origin='historical_inferred_claim'"));
 const l2=await run3(envOf(f3));
 assert.equal(Number(one(f3,"SELECT COUNT(*) FROM canonical_write_receipt WHERE origin='historical_inferred_claim'")),pendingBefore,'a different invocation request id reserves NO new receipt');
 assert.equal(l2.state,'stopped');assert.equal(histRows(f3),0);assert.equal(l2.done+l2.pending+l2.unknown+l2.drift,l2.total);
 // lost response: the batch committed but the caller saw an error -> the next invocation recognizes the exact state and does not rewrite it
 const f2=world(2);const fp2=await freezeOf([1,2].map(k=>ENTRY(k)));
 const b2=await R.buildManifest(envOf(f2),{freeze:fp2.freeze,pin:fp2.pin,executable:EXE,actualExecutable:EXE,authority:authorityOf(f2)});
 const inner=d1Standin(f2,{exprDepth:100});let lost=false;
 const lossy={DB:{prepare:s=>inner.prepare(s),batch:async list=>{const out=await inner.batch(list);if(!lost&&list.length>10){lost=true;throw Object.assign(new Error('lost'),{code:'d1_lost'});}return out;}}};
 const prog2=memProgress();
 const u=await R.executeManifest(lossy,{manifest:b2.manifest,freeze:fp2.freeze,pin:fp2.pin,expectedDigest:b2.manifest.digest,confirmGo:true,requestId:'r',executable:EXE,actualExecutable:EXE,now:()=>T,progress:prog2});
 assert.ok(['partial','stopped','complete'].includes(u.state));assert.equal(u.done+u.pending+u.unknown+u.drift,u.total);
 const rcBefore=receipts(f2);
 const again=await R.executeManifest(envOf(f2),{manifest:b2.manifest,freeze:fp2.freeze,pin:fp2.pin,expectedDigest:b2.manifest.digest,confirmGo:true,requestId:'r2',executable:EXE,actualExecutable:EXE,now:()=>T,progress:prog2});
 assert.equal(again.state,'complete');assert.equal(histRows(f2),2);assert.equal(receipts(f2)-rcBefore,again.writtenNow,'only items not already in place are written');
}

// --- 7. correction (P1.3): both branches inside the unit; the exact key; replay; races between plan and batch ---
const CORR={...REQ,lid:'L1',tmdb:'1',filmId:FID(1),correctionRef:'owner-approved-1'};
const correct=(file,key,over={})=>H.correctHistoricalInferredClaim(over.env||envOf(file),{...CORR,evidenceKey:key,...over.args});
const writeOne=async file=>{const w=await apply(file);assert.equal(w.state,'written',JSON.stringify(w));return w;};
{
 const file=world();const w=await writeOne(file);
 // an exact-key mismatch refuses and keeps the claim
 assert.equal((await correct(file,sha('nope'))).state,'refused');assert.equal(claims(file).length,1);
 const c=await correct(file,w.evidenceKey);assert.equal(c.state,'removed',JSON.stringify(c));
 assert.equal(claims(file).length,0);
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE evidence_key="+q(w.evidenceKey)+" AND polarity='asserts'")),1,'the accepted row is retained');
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE scope_evidence_key="+q(w.evidenceKey))),1,'one scoped withdrawal');
 assert.equal((await correct(file,w.evidenceKey)).state,'already','exact replay is a no-op');
 assert.equal(claims(file).length,0);
 // the retired exact pair is never re-admitted by this rule
 assert.equal((await plan(file)).result.reason,'accepted_inference_retired');
 // consumers see the pair as not accepted again
 const d=await readAcceptedPairDecision(dbOf(envOf(file)),{lid:'L1',tmdb:'1'});assert.equal(d.identityAccepted,false);assert.equal(d.acceptedHistorical,false);
}
{
 // an independent authoritative proof: only the accepted row is withdrawn, the claim stays, replay is still a no-op
 const file=world();const w=await writeOne(file);
 assert.equal(sqlite(file,evidenceSql({key:sha('auth'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:'auth'})).status,0);
 const c=await correct(file,w.evidenceKey);assert.equal(c.state,'withdrawn',JSON.stringify(c));
 assert.equal(claims(file).length,1,'the independently proven claim stays');
 assert.equal((await correct(file,w.evidenceKey)).state,'already');assert.equal(claims(file).length,1);
}
{
 // races between the correction plan and its batch: proof/claim/withdrawal changes -> the batch fails whole, nothing is lost
 const RACES=[
  ['late independent proof (removal branch)',evidenceSql({key:sha('late-auth'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:'late-auth'})],
  ['claim removed',"DELETE FROM film_external_id WHERE film_id='"+FID(1)+"' AND scheme='letterboxd'"],
  ['claim provenance changed',"UPDATE film_external_id SET provenance_json='{}' WHERE film_id='"+FID(1)+"' AND scheme='letterboxd'"],
 ];
 for(const [name,sql] of RACES){
  const file=world();const w=await writeOne(file);
  const wd=()=>Number(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE scope_evidence_key IS NOT NULL"));const before=wd();
  const r=await H.correctHistoricalInferredClaim(hookAfterPlan(file,sql),{...CORR,evidenceKey:w.evidenceKey}).catch(e=>({state:'threw',code:e.code}));
  assert.ok(!['removed','withdrawn'].includes(r.state),name+': '+JSON.stringify(r));
  assert.equal(wd(),before,name+': no withdrawal row written');
 }
}
{
 // the evidence-only (independent proof) branch: P1.3a — the guards, the approved pins and noReplay are on the FIRST write, so each late movement fails the batch whole
 const RACES=[
  ['independent proof withdrawn late',evidenceSql({key:sha('wd-auth'),polarity:'refutes',route:'ratings_diary',method:'page_check',root:'wd-auth',scopeKey:sha('auth'),scope:null})],
  ['claim provenance changed',"UPDATE film_external_id SET provenance_json='{\"moved\":1}' WHERE film_id='"+FID(1)+"' AND scheme='letterboxd'"],
  ['claim removed',"DELETE FROM film_external_id WHERE film_id='"+FID(1)+"' AND scheme='letterboxd'"],
  ['authority moved (held)',"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1"],
 ];
 for(const [name,sql] of RACES){
  const file=world();const w=await writeOne(file);
  assert.equal(sqlite(file,evidenceSql({key:sha('auth'),polarity:'asserts',route:'ratings_diary',method:'page_check',root:'auth'})).status,0);
  const wd=()=>Number(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE scope_evidence_key="+q(w.evidenceKey)));
  const r=await H.correctHistoricalInferredClaim(hookAfterPlan(file,sql),{...CORR,evidenceKey:w.evidenceKey,approvedPins:authorityOf(file)}).catch(e=>({state:'threw',code:e.code}));
  assert.ok(!['removed','withdrawn'].includes(r.state),name+': '+JSON.stringify(r));
  assert.equal(wd(),0,name+': no withdrawal row written');
 }
}
{
 // wrong pair -> correction -> the pair is normally admitted to ANOTHER Film (ADR 0255 decision 7)
 const file=world(2);const w=await writeOne(file);
 assert.equal((await correct(file,w.evidenceKey)).state,'removed');
 assert.equal(claims(file,1).length,0);
 // the correct pair is the SAME export code on the OTHER Film: an independent authoritative proof, then the ordinary Letterboxd claim writer (this rule is not involved)
 // (Ratings, the owner of the links, repoints its retained pair first: that is the owner action behind the correction)
 {const idx=getDoc(file,'letterboxd/facts/links.json');delete idx['tmdb:1'];delete idx['tmdb:2'];idx['tmdb:2']='lb-L1';putDoc(file,'letterboxd/facts/links.json',idx);
  const rec=getDoc(file,'letterboxd/facts/films/lb-L1.json');rec.links={letterboxd:'L1',tmdb:'2'};delete rec.inferredPairs;putDoc(file,'letterboxd/facts/films/lb-L1.json',rec);
  sqlite(file,"DELETE FROM ratings_document WHERE key='letterboxd/facts/films/lb-L2.json'");}
 const {planLetterboxdClaim,applyLetterboxdClaim}=await import('../src/canonical-letterboxd-claim.js');
 assert.equal(sqlite(file,evidenceSql({key:sha('right'),film:FID(2),lid:'L1',tmdb:'2',polarity:'asserts',route:'ratings_diary',method:'page_check',root:'right'})).status,0);
 const p2=await planLetterboxdClaim(envOf(file),{lid:'L1',tmdb:'2'});
 assert.equal(p2.verdict,'pass',JSON.stringify(p2));
 const a2=await applyLetterboxdClaim(envOf(file),{event:'reassign:1',lid:'L1',tmdb:'2',now:()=>T,root:sha('right')});
 assert.ok(['written','applied','already'].includes(a2.state)||a2.state,JSON.stringify(a2));
 assert.equal(claims(file,1).length,0,'the wrong Film no longer claims the code');
 assert.equal(claims(file,2).length,1,'the right Film holds it through the ordinary route');
 assert.equal(histRows(file),2,'the historical rows stay as evidence');
}

// --- 8. P1.4: the provider's expression-depth limit. The recursive reduction nested in a fence wrapper is refused at depth 100; the hoisted statement form is accepted and decides the same ---
{
 const file=world();const w=await writeOne(file);
 await sqlite(file,'INSERT OR IGNORE INTO film_person_cas (id,ok) VALUES (1,1)');
 const guard=V.claimLedgerAcceptedPairGuard('L1','1');
 const nested=fenced.assertSql(guard.sql);
 await assert.rejects(()=>envOf(file).DB.prepare(nested).bind(...guard.params).run(),e=>/expression tree is too large/i.test(String(e.message)),'the nested form is refused at D1 depth 100');
 const st=V.claimLedgerAcceptedPairStatement('L1','1');
 await envOf(file).DB.prepare(st.sql).bind(...st.params).run();
 const gone=await H.correctHistoricalInferredClaim(envOf(file),{...CORR,evidenceKey:w.evidenceKey});
 assert.equal(gone.state,'removed');
 await assert.rejects(()=>envOf(file).DB.prepare(st.sql).bind(...st.params).run(),e=>!/expression tree/i.test(String(e.message)),'the hoisted statement fails its CHECK (not the depth) once the acceptance is retired');
}

// --- 9. P1.2b: recomputed items of the SAME year across invocations with the ACTUAL candidate index; applying one claim must not invalidate the approved manifest; a late same-title competitor still must ---
{
 const N=H.HISTORICAL_RUN_CAP+3;const EXE='d'.repeat(40);
 const file=database();
 for(let k=1;k<=N;k++){seedFilm(file,k,{title:'Distinct '+k,year:2005});legacyRestrict(file,{lid:'L'+k,tmdb:String(k)});seedRetained(file,k);}
 const fp=await freezeOf(Array.from({length:N},(_,i)=>ENTRY(i+1,{raw:{name:'Distinct '+(i+1),year:2005}})));
 const built=await R.buildManifest(envOf(file),{freeze:fp.freeze,pin:fp.pin,candidates:R.catalogCandidates(envOf(file)),executable:EXE,actualExecutable:EXE,authority:authorityOf(file)});
 assert.equal(built.aggregate.selected,N);assert.deepEqual(built.aggregate.bases,{recomputed:N});
 const prog9=memProgress();
 const run=(extra={})=>R.executeManifest(envOf(file),{manifest:built.manifest,freeze:fp.freeze,pin:fp.pin,candidates:R.catalogCandidates(envOf(file)),expectedDigest:built.manifest.digest,confirmGo:true,requestId:'q',executable:EXE,actualExecutable:EXE,now:()=>T,progress:prog9,...extra});
 const first=await run({limit:5});assert.equal(first.writtenNow,5);assert.equal(first.drift,0);assert.equal(first.state,'partial');
 // a fresh invocation (the cache restarted) sees other Films' claims applied and still matches the approved pins
 const second=await run();assert.equal(second.drift,0,JSON.stringify(second));assert.equal(second.state,'complete');assert.equal(histRows(file),N);
 // an empty complete answer is not proof of the target
 const empty=world();const fpE=await freezeOf([ENTRY(1,{raw:{name:'Title 1',year:2001}})]);
 const vE=await H.planHistoricalInferredClaim(envOf(empty),{pair:{letterboxd:'L1',tmdb:'1'},freeze:fpE.freeze,pin:fpE.pin,candidates:async({year})=>({complete:true,ids:[],witness:await readYearWitness(dbOf(envOf(empty)),year)})});
 assert.equal(vE.reason,'candidate_target_absent');
 // a late same-title competitor of ONE item (after the manifest) is a drift/stale for THAT item and writes nothing for it
 const f2=database();
 for(let k=1;k<=3;k++){seedFilm(f2,k,{title:'Distinct '+k,year:2005});legacyRestrict(f2,{lid:'L'+k,tmdb:String(k)});seedRetained(f2,k);}
 const fp2=await freezeOf([1,2,3].map(k=>ENTRY(k,{raw:{name:'Distinct '+k,year:2005}})));
 const b2=await R.buildManifest(envOf(f2),{freeze:fp2.freeze,pin:fp2.pin,candidates:R.catalogCandidates(envOf(f2)),executable:EXE,actualExecutable:EXE,authority:authorityOf(f2)});
 seedFilm(f2,50,{title:'Distinct 2',year:2005});
 const r2=await R.executeManifest(envOf(f2),{manifest:b2.manifest,freeze:fp2.freeze,pin:fp2.pin,candidates:R.catalogCandidates(envOf(f2)),expectedDigest:b2.manifest.digest,confirmGo:true,requestId:'q',executable:EXE,actualExecutable:EXE,now:()=>T,progress:memProgress()});
 assert.equal(claims(f2,2).length,0,'the item with a late same-title competitor is never written');
}

// --- 10. P1.1b: the cohort is extracted from the ORIGINAL AIR-902 bundle, verified against its section pins and canonical manifest digest ---
{
 const {freezeFromBundle}=await import('../src/historical-inferred-bundle.js');
 const {sectionDigest}=await import('../src/personal-baseline.js');
 const {manifestDigest}=await import('../src/personal-baseline-freeze.js');
 const mkBundle=async({pairs=[1,2],links=null,records=null}={})=>{
  const recs=records||pairs.map(k=>({factKey:'lb-L'+k,record:{factKey:'lb-L'+k,links:{letterboxd:'L'+k,tmdb:String(k)},inferredPairs:[{kind:'inferred',basis:BASIS,sourceRef:SRC_REF,letterboxd:'L'+k,tmdb:String(k)}]}}));
  const idx=links||Object.fromEntries(pairs.flatMap(k=>[['letterboxd:L'+k,'lb-L'+k],['tmdb:'+k,'lb-L'+k]]));
  const documents={links:idx,records:recs,claims:[],conflicts:null};
  const sections=[];for(const key of Object.keys(documents).sort())sections.push({key,sha256:await sectionDigest(documents[key]??null)});
  const bundle={manifest:{id:'m1',complete:true,frozenAt:FROZEN,documents:sections,freeze:{version:1}},documents};
  return {bundle,digest:await manifestDigest(bundle)};
 };
 const {bundle,digest}=await mkBundle();
 const ok=await freezeFromBundle(bundle,{expectedManifestDigest:digest});assert.equal(ok.ok,true,JSON.stringify(ok));assert.equal(ok.freeze.count,2);assert.equal(ok.freeze.bundleDigest,digest);
 const pin={freezeDigest:ok.freeze.digest,frozenAt:FROZEN,ruleDigest:await H.ruleDigest(),bundleDigest:digest};
 const file=world(3);
 // the pin carries the bundle digest; a pin without it is refused
 assert.equal((await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L1',tmdb:'1'},freeze:ok.freeze,pin:{...pin,bundleDigest:undefined}})).reason,'bundle_pin_mismatch');
 assert.equal((await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L1',tmdb:'1'},freeze:ok.freeze,pin})).verdict,'pass');
 // a valid-shaped pair that exists NOW in Ratings but is absent from the bundle at the cutoff is not in the cohort
 assert.equal((await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L3',tmdb:'3'},freeze:ok.freeze,pin})).reason,'not_in_cohort');
 // altered section pins / contents / digest
 assert.equal((await freezeFromBundle(bundle,{expectedManifestDigest:sha('other')})).reason,'bundle_manifest_digest_mismatch');
 const tampered=structuredClone(bundle);tampered.documents.records.push({factKey:'lb-L9',record:{links:{letterboxd:'L9',tmdb:'9'},inferredPairs:[{kind:'inferred',basis:BASIS,sourceRef:SRC_REF,letterboxd:'L9',tmdb:'9'}]}});
 assert.equal((await freezeFromBundle(tampered,{expectedManifestDigest:digest})).reason,'bundle_section_pin_mismatch');
 const repinned=structuredClone(bundle);repinned.manifest.documents[0].sha256=sha('x');
 assert.equal((await freezeFromBundle(repinned,{expectedManifestDigest:digest})).reason,'bundle_section_pin_mismatch');
 const dropped=structuredClone(bundle);dropped.manifest.documents.pop();
 assert.equal((await freezeFromBundle(dropped,{expectedManifestDigest:digest})).reason,'bundle_sections_differ_from_pins');
 const incomplete=structuredClone(bundle);incomplete.manifest.complete=false;
 assert.equal((await freezeFromBundle(incomplete,{expectedManifestDigest:digest})).reason,'bundle_malformed');
 // P1.1c: a pinned link index that does not tie the aliases to the record is a typed per-pair exclusion, never a whole-cohort abort
 const bad=await mkBundle({links:{'letterboxd:L1':'lb-L1','tmdb:1':'lb-other'},pairs:[1]});
 const badOut=await freezeFromBundle(bad.bundle,{expectedManifestDigest:bad.digest});
 assert.equal(badOut.ok,true);assert.equal(badOut.freeze.count,0);assert.deepEqual(badOut.excluded.map(e=>[e.letterboxd,e.tmdb,e.verdict,e.reason]),[['L1','1','not_proved','not_linked_in_frozen_index']]);
 // P1.1c: the producer's DUAL mark (record.identity and the exact inferredPairs entry, same pair and same export source) is ONE entry; a failed historical attempt beside a valid pair is accounted per item
 const mark=(k,extra={})=>({kind:'inferred',basis:BASIS,sourceRef:SRC_REF,letterboxd:'L'+k,tmdb:String(k),...extra});
 const dual=await mkBundle({records:[
  {factKey:'lb-L1',record:{links:{letterboxd:'L1',tmdb:'1'},identity:{kind:'inferred',basis:BASIS,sourceRef:SRC_REF},inferredPairs:[mark(1),mark(1)]}},
  {factKey:'lb-L2',record:{links:{letterboxd:'L2',tmdb:'2'},identity:{kind:'inferred',basis:BASIS,sourceRef:SRC_REF},inferredPairs:[mark(2),mark(2,{tmdb:'7'})]}}, // the failed attempt (L2 with movie 7) is kept by the append-only list and is not linked
 ],links:{'letterboxd:L1':'lb-L1','tmdb:1':'lb-L1','letterboxd:L2':'lb-L2','tmdb:2':'lb-L2'}});
 const dualOut=await freezeFromBundle(dual.bundle,{expectedManifestDigest:dual.digest});
 assert.equal(dualOut.ok,true,JSON.stringify(dualOut));assert.equal(dualOut.freeze.count,2,'deterministic deduplication: both valid pairs, each ONE entry');
 assert.deepEqual([...dualOut.freeze.entries.keys()],['L1|1','L2|2']);
 assert.deepEqual(dualOut.excluded.map(e=>[e.letterboxd,e.tmdb,e.verdict,e.reason]),[['L2','7','not_proved','not_linked_in_frozen_index']],'the failed attempt is a typed disposition, the valid pairs are still accounted');
 const dualAgain=await freezeFromBundle(structuredClone(dual.bundle),{expectedManifestDigest:dual.digest});assert.equal(dualAgain.freeze.digest,dualOut.freeze.digest,'the extraction is deterministic');
 // the same pair marked with two different export sources is a typed conflict (never silently one of them), and a pair that shares its code or movie with it is not decided by order either
 const otherSrc=sha('another-export');
 const clash=await mkBundle({records:[
  {factKey:'lb-L1',record:{links:{letterboxd:'L1',tmdb:'1'},identity:{kind:'inferred',basis:BASIS,sourceRef:otherSrc},inferredPairs:[mark(1)]}},
  {factKey:'lb-L3',record:{links:{letterboxd:'L3',tmdb:'3'},inferredPairs:[mark(3)]}},
 ],links:{'letterboxd:L1':'lb-L1','tmdb:1':'lb-L1','letterboxd:L3':'lb-L3','tmdb:3':'lb-L3'}});
 const clashOut=await freezeFromBundle(clash.bundle,{expectedManifestDigest:clash.digest});
 assert.equal(clashOut.ok,true);assert.deepEqual([...clashOut.freeze.entries.keys()],['L3|3']);assert.deepEqual(clashOut.excluded.map(e=>[e.letterboxd,e.tmdb,e.verdict,e.reason]),[['L1','1','conflict','conflicting_marks']]);
 // H2 accounts every excluded pair as a disposition (selected:false), beside the valid pairs
 {
  const f=world(3);const EXE='a'.repeat(40);
  const fpD=await freezeOf([ENTRY(1),ENTRY(2)]);
  const built=await R.buildManifest(envOf(f),{freeze:fpD.freeze,pin:fpD.pin,excluded:dualOut.excluded,executable:EXE,actualExecutable:EXE,authority:authorityOf(f)});
  assert.ok(built.manifest,JSON.stringify(built));assert.equal(built.aggregate.excluded,1);assert.deepEqual(built.aggregate.excludedReasons,{not_linked_in_frozen_index:1});assert.equal(built.manifest.dispositions.length,3);
  assert.equal(built.manifest.dispositions.filter(d=>d.reason==='excluded:not_linked_in_frozen_index'&&d.selected===false).length,1);assert.equal(built.manifest.items.length,2);
 }
 // another basis is not in the cohort
 const other=await mkBundle({records:[{factKey:'lb-L1',record:{links:{letterboxd:'L1',tmdb:'1'},inferredPairs:[{kind:'inferred',basis:'other_basis',sourceRef:SRC_REF,letterboxd:'L1',tmdb:'1'}]}}],links:{'letterboxd:L1':'lb-L1','tmdb:1':'lb-L1'}});
 assert.equal((await freezeFromBundle(other.bundle,{expectedManifestDigest:other.digest})).freeze.count,0);
}
console.log('sections 1-8 ok');

// --- 11. operational fix: the cost of an invocation is bounded by its own write budget, never by the cohort (review of H2: the first design re-read every approved item on every invocation) ---
{
 const EXE='d'.repeat(40);
 const countingEnv=(file,counter)=>{
  const inner=d1Standin(file,{exprDepth:100});
  const count=bound=>({...bound,first:(...a)=>{counter.n++;return bound.first(...a);},all:(...a)=>{counter.n++;return bound.all(...a);},run:(...a)=>{counter.n++;return bound.run(...a);}});
  return {DB:{prepare:sql=>{const p=inner.prepare(sql);return {...p,bind:(...a)=>count(p.bind(...a))};},batch:async list=>{counter.n+=list.length;return inner.batch(list);}}};
 };
 const setup=async(N)=>{const file=world(N);const fp=await freezeOf(Array.from({length:N},(_,i)=>ENTRY(i+1)));const built=await R.buildManifest(envOf(file),{freeze:fp.freeze,pin:fp.pin,executable:EXE,actualExecutable:EXE,authority:authorityOf(file)});return {file,fp,built};};
 const runner=({file,fp,built},prog,extra={})=>R.executeManifest(extra.env||envOf(file),{manifest:built.manifest,freeze:fp.freeze,pin:fp.pin,expectedDigest:built.manifest.digest,confirmGo:true,requestId:'op-'+Math.random(),executable:EXE,actualExecutable:EXE,now:()=>T,progress:prog,...extra});
 // (a) LINEAR cost: the physical statements of one invocation do not grow with the number of items already done; a replay over a finished cohort reads a constant handful
 {
  const LIM=3,N=12,S=await setup(N),prog=memProgress(),perInvocation=[];
  for(let i=0;i<N/LIM;i++){const c={n:0};const r=await runner(S,prog,{env:countingEnv(S.file,c),limit:LIM});perInvocation.push(c.n);assert.equal(r.writtenNow,LIM);assert.equal(r.state,i===N/LIM-1?'complete':'partial');assert.equal(r.done,(i+1)*LIM);}
  const replay={n:0};const rr=await runner(S,prog,{env:countingEnv(S.file,replay),limit:LIM});assert.equal(rr.state,'complete');assert.equal(rr.writtenNow,0);
  assert.ok(Math.max(...perInvocation)<=Math.min(...perInvocation)*1.2,'a write invocation costs the same first or last: '+perInvocation.join(','));
  assert.ok(replay.n<=perInvocation[0]/LIM*2+40,'a finished cohort reads a constant handful, not the cohort: '+replay.n+' vs '+perInvocation[0]);
  // the whole run is LINEAR in the cohort: total physical statements grow with N, not with N x invocations
  const total=perInvocation.reduce((a,b)=>a+b,0);assert.ok(total<=N*perInvocation[0]/LIM*1.3,'total '+total+' for '+N+' items');
 }
 // (b) interrupted before the checkpoint: the claim is committed but the checkpoint save fails -> STOP; the resume reconciles that exact item (one read) and writes it NEVER again
 {
  const S=await setup(5),inner=memProgress();let saves=0;
  const flaky={load:inner.load,save:async r=>{saves++;if(saves===4)throw new Error('disk');return inner.save(r);}}; // save 1: inFlight L1, 2: done 1, 3: inFlight L2, 4: done 2 (fails)
  const r1=await runner(S,flaky);assert.equal(r1.state,'stopped');assert.equal(r1.stopped.reason,'progress_unwritable');assert.equal(histRows(S.file),2,'the second claim is committed');
  assert.equal(inner.peek().done,1);assert.ok(inner.peek().inFlight);
  assert.equal(r1.done,1,'done is the last DURABLE checkpoint');assert.equal(r1.unknown,1);assert.equal(r1.committedUnconfirmed,1);assert.equal(r1.writtenNow,2,'the committed item is counted as written');assert.equal(r1.pending,3);assert.equal(r1.remaining,4);assert.equal(r1.done+r1.pending+r1.unknown+r1.drift,r1.total);assert.equal(r1.stopped.key,S.built.manifest.items[1].key,'the failure is attributed to the exact in-flight item');
  const receiptsBefore=receipts(S.file);
  const r2=await runner(S,inner);assert.equal(r2.state,'complete');assert.equal(r2.writtenNow,3,'the reconciled item is not written again');assert.equal(histRows(S.file),5);assert.equal(receipts(S.file),receiptsBefore+3);
 }
 // (c) a progress record that is not this approval, is corrupt, or disagrees with the store is never trusted
 {
  const S=await setup(3),prog=memProgress();
  await runner(S,prog,{limit:2});
  const rec=prog.peek();
  assert.equal((await runner(S,{load:async()=>({...rec,manifestDigest:sha('other')}),save:async()=>{}})).reason,'progress_mismatch');
  assert.equal((await runner(S,{load:async()=>({...rec,executable:'e'.repeat(40)}),save:async()=>{}})).reason,'progress_mismatch');
  assert.equal((await runner(S,{load:async()=>({...rec,done:99}),save:async()=>{}})).reason,'progress_corrupt');
  assert.equal((await runner(S,{load:async()=>({...rec,inFlight:sha('x')}),save:async()=>{}})).reason,'progress_corrupt');
  assert.equal((await runner(S,{load:async()=>{throw new Error('io');},save:async()=>{}})).reason,'progress_unreadable');
  // the file says 2 done but the store has lost the second claim: the continuity read STOPS the run (done is the confirmed prefix only)
  sqlite(S.file,"DELETE FROM film_external_id WHERE film_id='"+S.built.manifest.items[1].pins.filmId+"' AND scheme='letterboxd'");
  const bad=await runner(S,prog);assert.equal(bad.state,'stopped');assert.equal(bad.stopped.reason,'checkpoint_not_confirmed');assert.equal(bad.done,1);assert.equal(bad.unknown,1);assert.equal(bad.done+bad.pending+bad.unknown+bad.drift,bad.total);assert.equal(bad.writtenNow,0);
 }
 // (d) healthy partial is not a STOP; real drift mid-cohort is: done stays the confirmed prefix, nothing after the drifted item is touched
 {
  const S=await setup(6),prog=memProgress();
  const p1=await runner(S,prog,{limit:2});assert.equal(p1.state,'partial');assert.equal(R.EXIT[p1.state],3);assert.equal(R.EXIT.stopped,4);assert.equal(R.EXIT.complete,0);assert.equal(R.EXIT.refused,2);
  const third=S.built.manifest.items[2];{const key='letterboxd/facts/films/lb-L'+third.lid.slice(1)+'.json';const rec=getDoc(S.file,key);rec.note='moved';putDoc(S.file,key,rec);}
  const p2=await runner(S,prog,{limit:2});assert.equal(p2.state,'stopped');assert.equal(R.EXIT[p2.state],4);assert.equal(p2.drift,1);assert.equal(p2.done,2);assert.equal(p2.pending,3);assert.equal(p2.writtenNow,0);assert.equal(histRows(S.file),2);assert.equal(prog.peek().done,2);assert.equal(prog.peek().inFlight,null);
 }
 // (e) a rate limit (429) or an unreadable store is a STOP with the reason, never a retry loop and never a skipped item
 {
  const S=await setup(3),prog=memProgress();
  const limited={DB:{prepare:sql=>{const inner=envOf(S.file).DB.prepare(sql);return {...inner,bind:(...a)=>{const b=inner.bind(...a);return {...b,first:async()=>{if(/film_identity_evidence|canonical_write_receipt/.test(sql)&&/SELECT/i.test(sql)&&limited.on)throw Object.assign(new Error('limited'),{code:'request',details:{status:429}});return b.first();},all:async()=>{if(limited.on&&/film_identity_evidence/.test(sql))throw Object.assign(new Error('limited'),{code:'request',details:{status:429}});return b.all();},run:(...x)=>b.run(...x)};}};},batch:async list=>envOf(S.file).DB.batch(list)}};
  limited.on=true;
  const r=await runner(S,prog,{env:limited});assert.equal(r.state,'stopped');assert.equal(r.stopped.reason,'rate_limited');assert.equal(r.writtenNow,0);assert.equal(histRows(S.file),0);assert.equal(r.done+r.pending+r.unknown+r.drift,r.total);
 }
 // (e2) the LAST item: its post-readback save fails -> no negative or overlapping counts; the resume completes without a rewrite
 {
  const S=await setup(2),inner=memProgress();let saves=0;
  const flaky={load:inner.load,save:async r=>{saves++;if(saves===4)throw new Error('disk');return inner.save(r);}}; // 1 inFlight, 2 done 1, 3 inFlight, 4 done 2 (fails)
  const r1=await runner(S,flaky);assert.equal(r1.state,'stopped');assert.equal(r1.stopped.reason,'progress_unwritable');
  assert.deepEqual([r1.done,r1.unknown,r1.pending,r1.remaining,r1.committedUnconfirmed,r1.writtenNow],[1,1,0,1,1,2],JSON.stringify(r1));
  const rows=histRows(S.file),receiptsBefore=receipts(S.file);
  const r2=await runner(S,inner);assert.equal(r2.state,'complete');assert.equal(r2.writtenNow,0);assert.equal(histRows(S.file),rows);assert.equal(receipts(S.file),receiptsBefore);
 }
 // (e4) the latch is tested before any terminal status: last item, write-budget boundary, and a failed checkpoint on the resume of a confirmed in-flight item
 {
  const S=await setup(1),prog=memProgress();
  const r=await runner(S,prog,{halted:()=>histRows(S.file)>=1?'rate_limited':null});
  assert.equal(r.state,'stopped');assert.equal(R.EXIT[r.state],4,'a halted final item is never exit 0');assert.equal(r.stopped.reason,'rate_limited');assert.equal(r.stopped.state,'halted');assert.equal(r.stopped.key,S.built.manifest.items[0].key);
  assert.deepEqual([r.done,r.unknown,r.pending,r.writtenNow],[1,0,0,1],'the confirmed item keeps its accounting');
 }
 {
  const S=await setup(3),prog=memProgress();
  const r=await runner(S,prog,{limit:1,halted:()=>histRows(S.file)>=1?'write_uncertain':null});
  assert.equal(r.state,'stopped');assert.equal(R.EXIT[r.state],4,'a halted budget boundary is never exit 3');assert.equal(r.stopped.reason,'write_uncertain');assert.equal(r.stopped.key,S.built.manifest.items[0].key,'attributed to the item that met the signal, not the next one');
  assert.deepEqual([r.done,r.unknown,r.writtenNow,histRows(S.file)],[1,0,1,1]);assert.equal(r.done+r.pending+r.unknown+r.drift,r.total);
 }
 {
  const S=await setup(2),inner=memProgress();let saves=0;
  const flaky={load:inner.load,save:async r=>{saves++;if(saves===4)throw new Error('disk');return inner.save(r);}};
  await runner(S,flaky);
  const rows=histRows(S.file);
  const broken={load:inner.load,save:async()=>{throw new Error('disk');}};
  const r=await runner(S,broken);
  assert.equal(r.state,'stopped');assert.equal(r.stopped.reason,'progress_unwritable');assert.equal(r.committedUnconfirmed,1,'the reconciled in-flight item is committed but not checkpointed');assert.deepEqual([r.done,r.unknown],[1,1]);assert.equal(r.done+r.pending+r.unknown+r.drift,r.total);assert.equal(histRows(S.file),rows);
 }
 // (e3) a REAL REST adapter path: HTTP 429 on the claim batch (the batch committed, the reply is the 429) -> the settled item is checkpointed, NO further item is started, the 429 is latched at the metered fetch
 {
  const {createD1Adapter}=await import('../scripts/d1-adapter.mjs');
  const P=await import('../scripts/published-epg-production.mjs');
  const Q=await import('../scripts/letterboxd-claim-historical-production.mjs');
  const S=await setup(3),prog=memProgress();let limited=false,writes=0;
  const json=text=>{const out=sqliteSync(['-json','-bail',S.file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26}).stdout.trim();return out?JSON.parse(out):[];};
  const fetchImpl=async(url,init={})=>{
   if((init.method||'GET')==='GET')return new Response(JSON.stringify({success:true,result:{uuid:P.PRODUCTION_DATABASE_ID,name:P.PRODUCTION_DATABASE_NAME}}),{status:200});
   const body=JSON.parse(init.body),statements=(body.batch||[{sql:body.sql}]).map(item=>item.sql.replace(/;?\s*$/,''));
   if(statements.every(t=>/^\s*(SELECT|WITH)/i.test(t)))return new Response(JSON.stringify({success:true,result:statements.map(t=>({success:true,results:json(t),meta:{}}))}),{status:200});
   writes++;
   const r=sqliteSync(['-bail',S.file],{input:'PRAGMA foreign_keys=ON;\nBEGIN;\n'+statements.map(t=>t+';').join('\n')+'\nCOMMIT;',encoding:'utf8',maxBuffer:1<<26});
   if(r.status!==0)return new Response(JSON.stringify({success:false,errors:[{message:String(r.stderr).slice(0,80)}]}),{status:400});
   if(!limited&&statements.some(t=>/INSERT INTO film_external_id/.test(t))){limited=true;return new Response(JSON.stringify({success:false,errors:[{message:'rate limited'}]}),{status:429});}
   return new Response(JSON.stringify({success:true,result:statements.map(()=>({success:true,results:[],meta:{}}))}),{status:200});
  };
  const ctx={writeState:'none',transport:{requests:0,rowsRead:0,rowsWritten:0}};
  const adapter=await Q.trackWrites(createD1Adapter({target:P.productionTarget({D1_BACKFILL_ACCOUNT_ID:P.PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'dummy-not-a-credential'}),databaseId:P.PRODUCTION_DATABASE_ID,fetchImpl:Q.meteredFetch(fetchImpl,ctx.transport),retries:0}),ctx);
  const env={DB:await Q.strictBinding(adapter)};
  const halted=()=>ctx.transport.halted?'rate_limited':(Q.writeStateOf(ctx)==='unknown'?'write_uncertain':null);
  const r=await runner(S,prog,{env,halted});
  assert.equal(limited,true);assert.equal(ctx.transport.halted,true,'the 429 is latched at the metered fetch');
  assert.equal(r.state,'stopped');assert.equal(R.EXIT[r.state],4);
  assert.equal(histRows(S.file),1,'the committed item is the only one; no next item was started');
  assert.equal(r.done+r.pending+r.unknown+r.drift,r.total,JSON.stringify(r));assert.ok(r.done<=1);
  const stopped=r.stopped.reason;assert.ok(['rate_limited','write_uncertain'].includes(stopped),stopped);
  assert.equal(writes<=3,true,'no write after the 429: '+writes);
 }
 // (f) the one final independent full-cohort readback
 {
  const S=await setup(4),prog=memProgress();
  assert.equal((await runner(S,prog,{limit:4})).state,'complete');
  const v=await R.verifyManifest(envOf(S.file),{manifest:S.built.manifest,expectedDigest:S.built.manifest.digest});assert.equal(v.state,'verified');assert.equal(v.verified,4);
  assert.equal((await R.verifyManifest(envOf(S.file),{manifest:S.built.manifest,expectedDigest:sha('other')})).reason,'manifest_pin_mismatch');
  sqlite(S.file,"DELETE FROM film_external_id WHERE film_id='"+S.built.manifest.items[2].pins.filmId+"' AND scheme='letterboxd'");
  const w=await R.verifyManifest(envOf(S.file),{manifest:S.built.manifest,expectedDigest:S.built.manifest.digest});assert.equal(w.state,'incomplete');assert.equal(w.verified,3);assert.equal(w.notDone,1);assert.equal(w.unexamined,0);
  {const lim={DB:{prepare:sql=>{const inner=envOf(S.file).DB.prepare(sql);return {...inner,bind:(...x)=>{const b=inner.bind(...x);const boom=async()=>{throw Object.assign(new Error('limited'),{code:'request',details:{status:429}});};return {...b,first:boom,all:boom};}};}}};const u=await R.verifyManifest(lim,{manifest:S.built.manifest,expectedDigest:S.built.manifest.digest});assert.equal(u.state,'incomplete');assert.equal(u.unreadable,1);assert.equal(u.unexamined,S.built.manifest.items.length-1);assert.equal(u.verified+u.notDone+u.unreadable+u.unexamined,u.total);}
 }
 // (g) a new executable SHA without a new selection: the same items and pins, only the executable and the derived digest change
 {
  const S=await setup(3);const NEW='f'.repeat(40);
  const re=await R.rebaseManifest(S.built.manifest,{executable:NEW});
  assert.ok(re.manifest,JSON.stringify(re));assert.equal(re.aggregate.equalItemsAndPins,true);assert.equal(re.manifest.executable,NEW);assert.notEqual(re.manifest.digest,S.built.manifest.digest);assert.equal(re.manifest.rebasedFrom,S.built.manifest.digest);
  assert.deepEqual(re.manifest.items,S.built.manifest.items);assert.equal(re.manifest.freezeDigest,S.built.manifest.freezeDigest);assert.deepEqual(re.manifest.authority,S.built.manifest.authority);assert.equal(re.manifest.rule,S.built.manifest.rule);
  assert.equal((await R.rebaseManifest(S.built.manifest,{executable:EXE})).refused,'executable_unchanged');
  assert.equal((await R.rebaseManifest(S.built.manifest,{executable:'zz'})).refused,'executable_invalid');
  const tampered=structuredClone(S.built.manifest);tampered.items[0].pins.filmId='film:other';assert.equal((await R.rebaseManifest(tampered,{executable:NEW})).refused,'manifest_invalid');
  // the rebased manifest executes under the new executable; the old executable is refused for it
  const prog=memProgress();
  const ok=await R.executeManifest(envOf(S.file),{manifest:re.manifest,freeze:S.fp.freeze,pin:S.fp.pin,expectedDigest:re.manifest.digest,confirmGo:true,requestId:'rb',executable:NEW,actualExecutable:NEW,now:()=>T,progress:prog});assert.equal(ok.state,'complete');assert.equal(histRows(S.file),3);
  assert.equal((await R.executeManifest(envOf(S.file),{manifest:re.manifest,freeze:S.fp.freeze,pin:S.fp.pin,expectedDigest:re.manifest.digest,confirmGo:true,requestId:'rb',executable:EXE,actualExecutable:EXE,now:()=>T,progress:memProgress()})).reason,'executable_mismatch');
 }
 // (h) the private progress file: atomic, mode 0600, round trip
 {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'h930-'));const file=path.join(dir,'progress.json');const fp=R.fileProgress(file);
  assert.equal(await fp.load(),null);await fp.save({v:1,done:3,inFlight:null});assert.deepEqual(await fp.load(),{v:1,done:3,inFlight:null});assert.equal(fs.statSync(file).mode&0o777,0o600);assert.ok(!fs.existsSync(file+'.tmp'));
  fs.writeFileSync(file,'{not json');await assert.rejects(()=>fp.load());fs.rmSync(dir,{recursive:true});
 }
}
console.log('section 11 ok');

// --- 12. AIR-930 owner-approved H3 contract: `witnesses:'fresh'` for persisted_basis (immutable identity pins, mutable witnesses are diagnostics) ---
{
 const EXE='e'.repeat(40);
 const setup=async(N)=>{const file=world(N);const fp=await freezeOf(Array.from({length:N},(_,i)=>ENTRY(i+1)));const built=await R.buildManifest(envOf(file),{freeze:fp.freeze,pin:fp.pin,executable:EXE,actualExecutable:EXE,authority:authorityOf(file)});return {file,fp,built};};
 const runner=({file,fp,built},prog,extra={})=>R.executeManifest(extra.env||envOf(file),{manifest:built.manifest,freeze:fp.freeze,pin:fp.pin,expectedDigest:built.manifest.digest,confirmGo:true,requestId:'op-'+Math.random(),executable:EXE,actualExecutable:EXE,now:()=>T,progress:prog,...extra});
 const filmOf=(S,i)=>S.built.manifest.items[i].pins.filmId,lidOf=(S,i)=>S.built.manifest.items[i].lid;
 const moveFilm=(file,id)=>sqlite(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+id+"',1,'"+T+"') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;UPDATE film SET original_title='Retitled' WHERE id='"+id+"'");
 // the manifest items are persisted_basis with no year witness
 {const S=await setup(2);assert.ok(S.built.manifest.items.every(item=>item.pins.basis==='persisted_basis'&&item.pins.yearWitness===null));}
 // A. revision and facts moved since H2: pinned -> drift; fresh -> the same claim, evidence and receipt, with the moved witness NAMES (aggregate only)
 {
  const S=await setup(2);moveFilm(S.file,filmOf(S,0));
  const strict=await runner(S,memProgress());assert.equal(strict.state,'stopped');assert.equal(strict.drift,1);assert.equal(histRows(S.file),0,'pinned mode: nothing written');
  const prog=memProgress();
  const r=await runner(S,prog,{witnesses:'fresh'});assert.equal(r.state,'complete');assert.equal(r.writtenNow,2);assert.equal(r.witnesses,'fresh');
  assert.deepEqual(r.witnessMoved,{items:1,fields:{filmRevision:1,factsDigest:1}});assert.ok(!JSON.stringify(r).includes('Retitled'),'names only, no values');
  assert.equal(histRows(S.file),2);assert.equal(receipts(S.file),2);assert.equal(prog.peek().witnesses,'fresh');
  const v=await R.verifyManifest(envOf(S.file),{manifest:S.built.manifest,expectedDigest:S.built.manifest.digest});assert.equal(v.state,'verified');
  // the stored evidence key is the APPROVED one (immutable identity, not recomputed from the moved facts)
  for(const item of S.built.manifest.items)assert.equal(Number(one(S.file,"SELECT COUNT(*) FROM film_identity_evidence WHERE evidence_key='"+item.pins.evidenceKey+"'")),1);
 }
 // B. document ETags moved with the mark unchanged -> PASS; a removed pair, a changed mark or a competitor -> no write
 {
  const S=await setup(1);const idx=getDoc(S.file,'letterboxd/facts/links.json');idx['letterboxd:UNRELATED']='lb-unrelated';putDoc(S.file,'letterboxd/facts/links.json',idx);
  const rec=getDoc(S.file,'letterboxd/facts/films/lb-'+lidOf(S,0)+'.json');rec.note='touched';putDoc(S.file,'letterboxd/facts/films/lb-'+lidOf(S,0)+'.json',rec);
  const r=await runner(S,memProgress(),{witnesses:'fresh'});assert.equal(r.state,'complete');assert.deepEqual(r.witnessMoved.fields,{linksEtag:1,recordEtag:1});assert.equal(histRows(S.file),1);
 }
 for(const [label,mutate] of [
  ['removed pair',S=>{const idx=getDoc(S.file,'letterboxd/facts/links.json');delete idx['letterboxd:'+lidOf(S,0)];delete idx['tmdb:'+S.built.manifest.items[0].tmdb];putDoc(S.file,'letterboxd/facts/links.json',idx);}],
  ['changed mark',S=>{const k='letterboxd/facts/films/lb-'+lidOf(S,0)+'.json';const rec=getDoc(S.file,k);rec.inferredPairs[0].sourceRef=sha('other-export');putDoc(S.file,k,rec);}],
  ['late competitor',S=>sqlite(S.file,evidenceSql({key:sha('c-fresh'),film:filmOf(S,0),lid:'B9',tmdb:S.built.manifest.items[0].tmdb,polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:'c-fresh'}))],
  ['late veto',S=>sqlite(S.file,evidenceSql({key:sha('v-fresh'),film:filmOf(S,0),lid:lidOf(S,0),tmdb:S.built.manifest.items[0].tmdb,polarity:'refutes',route:'ratings_diary',method:'page_check',root:'v-fresh'}))],
 ]){
  const S=await setup(1);mutate(S);const r=await runner(S,memProgress(),{witnesses:'fresh'});
  assert.equal(r.state,'stopped',label+': '+JSON.stringify(r));assert.equal(histRows(S.file),0,label);assert.equal(receipts(S.file),0,label);
 }
 // C. fail closed: unknown mode, malformed or missing pins, a non-persisted basis, a year witness
 {
  const S=await setup(1),item=S.built.manifest.items[0];
  const call=over=>H.applyHistoricalInferredClaim(envOf(S.file),{...REQ,pair:{letterboxd:item.lid,tmdb:item.tmdb},freeze:S.fp.freeze,pin:S.fp.pin,noReplay:true,expect:item.pins,witnesses:'fresh',...over});
  await assert.rejects(()=>call({witnesses:'loose'}),/film_person_invalid/);
  await assert.rejects(()=>call({expect:null}),/film_person_invalid/);
  for(const bad of [{evidenceKey:undefined},{sourceRoot:''},{recordKey:null},{filmId:7},{basis:'recomputed'},{yearWitness:'w'},{filmRevision:'1'},{linksEtag:undefined},{factsDigest:undefined}])await assert.rejects(()=>call({expect:{...item.pins,...bad}}),/film_person_invalid/,JSON.stringify(Object.keys(bad)));
  assert.equal(histRows(S.file),0,'nothing written by a refused call');
  // runner: unknown mode and a manifest that holds a non-persisted item
  assert.equal((await runner(S,memProgress(),{witnesses:'loose'})).reason,'witness_mode_invalid');
  const odd=structuredClone(S.built.manifest);odd.items[0].pins.basis='recomputed';odd.digest=await R.manifestDigestOf(odd);
  assert.equal((await R.executeManifest(envOf(S.file),{manifest:odd,freeze:S.fp.freeze,pin:S.fp.pin,expectedDigest:odd.digest,confirmGo:true,requestId:'x',executable:EXE,actualExecutable:EXE,now:()=>T,progress:memProgress(),witnesses:'fresh'})).reason,'witness_mode_not_applicable');
 }
 // C2. the whole cohort is admitted before anything is read, checkpointed or written; the digests are real digests
 {
  const S=await setup(3),good=S.built.manifest.items[0].pins;
  assert.equal(H.validFreshPins(good),true);
  for(const bad of [{factsDigest:'not-a-digest'},{linksEtag:'ABCDEF'+'0'.repeat(58)},{recordEtag:'a'.repeat(63)},{evidenceKey:'z'.repeat(64)},{sourceRoot:'abc'}])assert.equal(H.validFreshPins({...good,...bad}),false,JSON.stringify(Object.keys(bad)));
  const broken=structuredClone(S.built.manifest);broken.items[2].pins.factsDigest='not-a-digest';broken.digest=await R.manifestDigestOf(broken);
  const prog=memProgress(),touched={n:0};
  const dead={DB:{prepare:()=>{touched.n++;throw new Error('no read allowed');},batch:async()=>{touched.n++;throw new Error('no write allowed');}}};
  const r=await R.executeManifest(dead,{manifest:broken,freeze:S.fp.freeze,pin:S.fp.pin,expectedDigest:broken.digest,confirmGo:true,requestId:'adm',executable:EXE,actualExecutable:EXE,now:()=>T,progress:prog,witnesses:'fresh'});
  assert.equal(r.reason,'witness_mode_not_applicable');assert.equal(touched.n,0,'no store call');assert.equal(prog.peek(),null,'no checkpoint');assert.equal(histRows(S.file),0);
  assert.equal(R.witnessAdmission(S.built.manifest,'fresh'),null);assert.equal(R.witnessAdmission(broken,'fresh'),'witness_mode_not_applicable');assert.equal(R.witnessAdmission(broken,'pinned'),null,'pinned mode is unchanged');
 }
 // C3. an `already` plan has no source or facts: a fresh replay is the typed already (no TypeError, no write); an independent or unreceipted claim is a typed STOP, never an artificial unknown
 {
  const file=world(1);const fp=await freezeOf([ENTRY(1)]);
  const pl=await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin});const pins=H.pinsOf(pl);assert.equal(H.validFreshPins(pins),true,JSON.stringify(pins));
  const first=await H.applyHistoricalInferredClaim(envOf(file),{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,noReplay:true,expect:pins,witnesses:'fresh'});assert.equal(first.state,'written');
  const rows=histRows(file),rc=receipts(file);
  const again=await H.applyHistoricalInferredClaim(envOf(file),{...REQ,event:'cohort:again',pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,noReplay:true,expect:pins,witnesses:'fresh'});
  assert.equal(again.state,'already');assert.equal(again.witnessMoved,undefined);assert.equal(histRows(file),rows);assert.equal(receipts(file),rc);
  const other=await H.applyHistoricalInferredClaim(envOf(file),{...REQ,event:'cohort:other',pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,noReplay:true,expect:{...pins,evidenceKey:'b'.repeat(64)},witnesses:'fresh'});
  assert.equal(other.state,'refused');assert.equal(other.reason,'drift');assert.equal(histRows(file),rows);
  // runner race: the claim lands between the runner's initial exact read and its fresh plan (the first applied-receipt read answers 'not done'): the plan is `already` -> the typed outcome, the exact readback reconciles it; no TypeError, no extra write
  const S=await setup(1);
  const done=await runner(S,memProgress(),{witnesses:'fresh'});assert.equal(done.state,'complete');
  const before=histRows(S.file),rc2=receipts(S.file);let swallowed=false;
  const inner=envOf(S.file);
  const racing={DB:{batch:l=>inner.DB.batch(l),prepare:sql=>{const p=inner.DB.prepare(sql);if(!/canonical_write_receipt/.test(sql)||!/state='applied'/.test(sql))return p;return {...p,bind:(...a)=>{const b=p.bind(...a);return {...b,first:async()=>{if(!swallowed){swallowed=true;return null;}return b.first();},all:b.all};}};}}};
  const r=await runner(S,memProgress(),{witnesses:'fresh',env:racing});
  assert.equal(swallowed,true);assert.equal(r.state,'complete',JSON.stringify(r));assert.equal(r.writtenNow,0);assert.equal(histRows(S.file),before);assert.equal(receipts(S.file),rc2);assert.equal(r.done+r.pending+r.unknown+r.drift,r.total);
 }
 // D. a basis shift is never adapted to: raw becomes comparable (Film stored facts + raw present) -> the fresh plan is `recomputed`, which is a refusal in fresh mode
 {
  const file=world(1);const fp=await freezeOf([ENTRY(1)]);const pl=await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin});
  const fp2=await freezeOf([ENTRY(1,{raw:{name:'Title 1',year:2001}})]);
  const r=await H.applyHistoricalInferredClaim(envOf(file),{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp2.freeze,pin:fp2.pin,candidates:completeIndex(['1'],file),noReplay:true,expect:H.pinsOf(pl),witnesses:'fresh'});
  assert.equal(r.state,'refused');assert.equal(r.reason,'drift');assert.equal(claims(file).length,0);assert.equal(histRows(file),0);
  // a raw contradiction of the Film is a conflict whatever the mode
  const fp3=await freezeOf([ENTRY(1,{raw:{name:'Another title',year:2001}})]);
  const c=await H.applyHistoricalInferredClaim(envOf(file),{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp3.freeze,pin:fp3.pin,candidates:completeIndex(['1'],file),noReplay:true,expect:H.pinsOf(pl),witnesses:'fresh'});
  assert.equal(c.state,'refused');assert.equal(c.reason,'raw_contradicts_match');assert.equal(histRows(file),0);
 }
 // E. the race between the fresh plan and the commit still refuses and writes nothing, in fresh mode too (the atomic batch carries the CURRENT revision, title/year and document witnesses)
 for(const [name,sql] of [
  ['film revision moved',"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+FID(1)+"',1,'"+T+"') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1"],
  ['film facts changed',"UPDATE film SET original_title='Changed' WHERE id='"+FID(1)+"'"],
  ['source document changed',"UPDATE ratings_document SET etag='"+sha('moved-f')+"' WHERE key='letterboxd/facts/links.json'"],
  ['late competitor on the code',evidenceSql({key:sha('late-cf'),lid:'B2',tmdb:'1',polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:'late-cf'})],
 ]){
  const file=world();const fp=await freezeOf([ENTRY(1)]);
  const pl=await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin});
  const r=await H.applyHistoricalInferredClaim(hookAfterPlan(file,sql),{...REQ,pair:{letterboxd:'L1',tmdb:'1'},freeze:fp.freeze,pin:fp.pin,noReplay:true,expect:H.pinsOf(pl),witnesses:'fresh'});
  assert.notEqual(r.state,'written','race "'+name+'" must not write: '+JSON.stringify(r));assert.equal(claims(file).length,0,name);assert.equal(histRows(file),0,name);assert.equal(receipts(file),0,name);
 }
 // F. the mode is bound to the progress record: it cannot change on a resume, in either direction; a pinned legacy record (no field) is `pinned`
 {
  const S=await setup(3),prog=memProgress();
  const a=await runner(S,prog,{witnesses:'fresh',limit:1});assert.equal(a.state,'partial');assert.equal(prog.peek().witnesses,'fresh');
  assert.equal((await runner(S,prog)).reason,'progress_mismatch');assert.equal(histRows(S.file),1);
  const legacy=memProgress();const first=await runner(S,legacy,{limit:1});assert.equal(first.state,'partial');
  assert.equal((await runner(S,legacy,{witnesses:'fresh'})).reason,'progress_mismatch');
  const rec=legacy.peek();delete rec.witnesses;assert.equal((await runner(S,{load:async()=>rec,save:async()=>{}})).state,'complete','a record without the field is pinned (not refused)');
 }
 // G. the transport of main: strictBinding is rendered-only and the uncertainty latch has no bypass
 {
  const Q=await import('../scripts/letterboxd-claim-historical-production.mjs');
  const calls=[];const adapter={describe:async()=>({}),allStrict:async()=>[],executeRendered:async()=>{calls.push('rendered');},executeEntries:async()=>{calls.push('entries');},run:async()=>{},get:async()=>null,all:async()=>[],readBatch:async()=>[]};
  const ctx={writeState:'none'};const tracked=await Q.trackWrites(adapter,ctx);
  assert.equal(tracked.executeEntries,undefined,'no bound-statement path in the operator transport');
  const binding=await Q.strictBinding(tracked);assert.deepEqual(Object.keys(binding).sort(),['batch','prepare']);
  await binding.batch([binding.prepare('INSERT INTO film (id) VALUES (?)').bind('x')]);assert.deepEqual(calls,['rendered']);
  const failing=await Q.trackWrites({...adapter,executeRendered:async()=>{throw new Error('lost');}},ctx);
  await assert.rejects(()=>failing.executeRendered(['INSERT INTO film (id) VALUES (\'y\')']));assert.equal(Q.writeStateOf(ctx),'unknown','the latch holds');
 }
}
console.log('section 12 ok');
// Production-size SYNTHETIC proof (opt-in, offline, not part of the default suite): H930_SCALE=1785 node tests/historical-inferred-claim.mjs. Counts the physical statements the operator sends for the WHOLE approved cohort in bounded invocations, then the final independent full readback.
if(process.env.H930_SCALE){
 const N=Number(process.env.H930_SCALE),EXE='d'.repeat(40);
 const started=Date.now();
 const file=world(N);const fp=await freezeOf(Array.from({length:N},(_,i)=>ENTRY(i+1)));
 const built=await R.buildManifest(envOf(file),{freeze:fp.freeze,pin:fp.pin,executable:EXE,actualExecutable:EXE,authority:authorityOf(file)});
 const prog=memProgress();const per=[];let done=0,invocations=0;
 const meter=()=>{const c={reads:0,writeStatements:0,batches:0};const inner=d1Standin(file,{exprDepth:100});
  const count=bound=>({...bound,first:(...a)=>{c.reads++;return bound.first(...a);},all:(...a)=>{c.reads++;return bound.all(...a);},run:(...a)=>{c.writeStatements++;return bound.run(...a);}});
  return {c,env:{DB:{prepare:sql=>{const p=inner.prepare(sql);return {...p,bind:(...a)=>count(p.bind(...a))};},batch:async list=>{c.batches++;c.writeStatements+=list.length;return inner.batch(list);}}}};};
 for(;;){
  const m=meter();
  const r=await R.executeManifest(m.env,{manifest:built.manifest,freeze:fp.freeze,pin:fp.pin,expectedDigest:built.manifest.digest,confirmGo:true,requestId:'scale',executable:EXE,actualExecutable:EXE,now:()=>T,progress:prog});
  invocations++;per.push({...m.c,written:r.writtenNow});done=r.done;
  assert.ok(['partial','complete'].includes(r.state),JSON.stringify(r));
  if(r.state==='complete')break;
 }
 const replay=meter();const rr=await R.executeManifest(replay.env,{manifest:built.manifest,freeze:fp.freeze,pin:fp.pin,expectedDigest:built.manifest.digest,confirmGo:true,requestId:'scale',executable:EXE,actualExecutable:EXE,now:()=>T,progress:prog});
 const verifyMeter=meter();const v=await R.verifyManifest(verifyMeter.env,{manifest:built.manifest,expectedDigest:built.manifest.digest});
 assert.equal(v.state,'verified');assert.equal(histRows(file),N);assert.equal(receipts(file),N);
 const sum=k=>per.reduce((a,b)=>a+b[k],0);const written=per.filter(x=>x.written>0);
 console.log(JSON.stringify({scaleProof:{items:N,cap:H.HISTORICAL_RUN_CAP,invocations,written:sum('written'),done,
  physical:{readsTotal:sum('reads'),writeStatementsTotal:sum('writeStatements'),batchesTotal:sum('batches'),readsPerWrittenItem:+(sum('reads')/N).toFixed(2),
   readsPerInvocationMin:Math.min(...written.map(x=>x.reads)),readsPerInvocationMax:Math.max(...written.map(x=>x.reads)),firstInvocationReads:per[0].reads,lastWritingInvocationReads:written[written.length-1].reads,replayOfFinishedCohortReads:replay.c.reads,replayState:rr.state,finalFullReadbackReads:verifyMeter.c.reads},
  firstDesignLowerBoundReads:N*Math.ceil(N/H.HISTORICAL_RUN_CAP),elapsedSeconds:Math.round((Date.now()-started)/1000)}}));
}
