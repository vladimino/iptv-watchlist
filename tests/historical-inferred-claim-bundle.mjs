// Sections 8-10 (expression depth, same-year recomputed, ORIGINAL bundle cohort) of the historical inferred claim suite.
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
import {nonFunctional} from './suite-gate.mjs';
import {U,root,sqlite,rows,one,template,VERIFY,EMPTY,BASELINE,database,envOf,q,sha,T,FID,seedFilm,evidenceSql,legacyRestrict,REQ,ext,SRC_REF,BASIS,ENTRY,putDoc,getDoc,seedRetained,FROZEN,freezeOf,world,plan,apply,claims,histRows,completeIndex,authorityOf,receipts,snapshot,hookAfterPlan,memProgress,CORR,correct,writeOne} from './historical-inferred-claim-support.mjs';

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
async function sameYear(N){
 const EXE='d'.repeat(40);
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
}
await sameYear(6);
await nonFunctional('historical-inferred-claim-bundle-cohort',async()=>{
 await sameYear(H.HISTORICAL_RUN_CAP+3);
});
{
 const EXE='d'.repeat(40);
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
console.log('sections 8-10 ok');
