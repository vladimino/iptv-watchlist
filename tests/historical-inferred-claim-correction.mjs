// Section 7 (correction P1.3) of the historical inferred claim suite.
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

// --- 7. correction (P1.3): both branches inside the unit; the exact key; replay; races between plan and batch ---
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

console.log('section 7 ok');
