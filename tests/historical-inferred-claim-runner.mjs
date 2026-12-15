// Section 6 (runner: one approval, bounded resumable invocations, replay) of the historical inferred claim suite.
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
import {U,root,sqlite,rows,one,template,VERIFY,EMPTY,BASELINE,database,envOf,q,sha,T,FID,seedFilm,evidenceSql,legacyRestrict,REQ,ext,SRC_REF,BASIS,ENTRY,putDoc,getDoc,seedRetained,FROZEN,freezeOf,world,plan,apply,claims,histRows,completeIndex,authorityOf,receipts,snapshot,hookAfterPlan,memProgress,CORR,correct,writeOne,assertTemplateContract} from './historical-inferred-claim-support.mjs';
await assertTemplateContract();

// --- 6. runner: one approval over one manifest, bounded resumable invocations, replay, unknown/drift ---
async function resumable(N){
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
await resumable(H.HISTORICAL_RUN_CAP+1);
await nonFunctional('historical-inferred-claim-runner-cohort',async()=>{
 await resumable(H.HISTORICAL_RUN_CAP+5);
});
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

console.log('section 6 ok');
