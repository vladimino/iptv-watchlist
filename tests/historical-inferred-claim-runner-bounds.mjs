import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// Section 11 (runner bounds/recovery) of the historical inferred claim suite, plus the opt-in H930_SCALE proof.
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
// Production-size SYNTHETIC proof (opt-in, offline, not part of the default suite): H930_SCALE=1785 node tests/historical-inferred-claim-runner-bounds.mjs. Counts the physical statements the operator sends for the WHOLE approved cohort in bounded invocations, then the final independent full readback.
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
