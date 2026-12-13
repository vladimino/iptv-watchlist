// Sections 1-4 of the AIR-930 historical inferred claim suite (shared fixtures: tests/historical-inferred-claim-support.mjs).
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
import {U,root,sqlite,rows,one,template,VERIFY,EMPTY,BASELINE,database,envOf,q,sha,T,FID,seedFilm,evidenceSql,legacyRestrict,REQ,ext,SRC_REF,BASIS,ENTRY,putDoc,getDoc,seedRetained,FROZEN,freezeOf,world,plan,apply,claims,histRows,completeIndex,authorityOf,receipts,snapshot,hookAfterPlan,memProgress,CORR,correct,writeOne} from './historical-inferred-claim-support.mjs';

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

console.log('sections 1-4 ok');
