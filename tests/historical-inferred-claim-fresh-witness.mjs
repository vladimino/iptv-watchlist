// Section 12 (AIR-930 fresh-witness matrix) of the historical inferred claim suite.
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
