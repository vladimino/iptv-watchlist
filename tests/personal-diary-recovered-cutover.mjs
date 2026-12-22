import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-907: Stage B cutover from a RECOVERED base (the retained capture of imported I4 rows) instead of the lost AIR-906 plan and package.
// Scratch SQLite on the real migration chain. Incomplete later overlap is leftover baseline for G2 catch-up DELETE, not a hasher refusal. No production call, no credential.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {assembleFreezeBundle,rowSetDigest,DOCUMENT_KEYS} from '../src/personal-diary-freeze.js';
import {planDiaryBaseline,buildImportPackage,createImportRun} from '../src/personal-diary-import.js';
import {collectDiaryRecoveryCapture,recoverFromCapture,ACCEPTED_AIR_906} from '../src/personal-diary-recovery-capture.js';
import {planDiaryCutover,applyCatchUp,proveParity,flipStageB,assertBound,SYNTHETIC,RECOVERED_TEST,PersonalDiaryCutoverError} from '../src/personal-diary-cutover.js';
import {executionClosure,acceptCutover,readPrivate} from '../scripts/personal-diary-cutover-production.mjs';
import {readPrivateFile} from '../scripts/private-file-read.mjs';
import {world,sql,one,claimSql,markerSql} from './personal-facts-support.mjs';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const AT='2026-12-21T01:00:00.000Z';
const EVENT='events/items/1733400000000-run1.json';
const EVENT_EARLY='events/items/1733300000000-run0.json';
const EVENT_GONE='events/items/1733200000000-gone.json';
const hex=ch=>ch.repeat(64);
const sha256=b=>createHash('sha256').update(b).digest('hex');
const code=async fn=>{try{await fn();}catch(e){return e.code||e.message;}return 'no_error';};
const docRows=(key,value,etag='e1',size=4000)=>{const body=JSON.stringify(value);const out=[];for(let i=0,p=0;i<Math.max(body.length,1);i+=size,p++)out.push({key,part:p,body:body.slice(i,i+size),etag});return out;};
const viewing=(over={})=>({key:over.key??'viewing:1001',keyBasis:over.keyBasis??'viewing_id',viewingId:over.viewingId??'1001',identity:{type:'letterboxd_lid',value:over.lid??'lidA'},aliases:[{type:'letterboxd_slug',value:over.slug??'film-a',firstObservedAt:T(1)}],watchedDate:over.watchedDate??'2026-11-02',viewings:over.viewings??1,viewingsCertain:true,ratingAtEntry:over.ratingAtEntry??3,ratingsAtEntry:[over.ratingAtEntry??3],rewatch:over.rewatch??false,firstObservedAt:T(1),observedAt:T(2),page:1,changes:[],...over});

function diaryDocs({later=false}={}){
 return {
  [DOCUMENT_KEYS.diaryHistory]:{schemaVersion:1,entries:{
   'viewing:1001':viewing(later?{ratingAtEntry:4,ratingsAtEntry:[4]}:{}),
   'viewing:1002':viewing({key:'viewing:1002',viewingId:'1002',lid:'lidB',slug:'film-b',watchedDate:'2026-11-04'}),
   'viewing:1099':viewing({key:'viewing:1099',viewingId:'1099',lid:later?'lidA':'lidZ',slug:later?'film-a':'film-z',watchedDate:'2026-11-05'}),
   ...(later?{'viewing:1003':viewing({key:'viewing:1003',viewingId:'1003',watchedDate:'2026-11-07'})}:{}),
  }},
  [DOCUMENT_KEYS.diaryState]:{schemaVersion:2,coverage:{newestWatchedDate:later?'2026-11-10':'2026-11-09',oldestWatchedDate:'2026-11-01',reachedEnd:false,window:'recent'},resumePage:later?4:3,lastAttemptAt:T(later?8:3),lastSuccessAt:T(later?8:3),lastOutcome:'partial',stopReason:'step_budget',counts:{pages:later?2:1,rows:50},writer:{runId:later?'r2':'r1',step:'diary'}},
  [DOCUMENT_KEYS.removalQueue]:{schemaVersion:2,droppedRefs:later?3:2,pausedUntil:T(8),pausedBy:'rate_limited',legacyLink:{ids:['lidA'],cursor:null,startedAt:T(2)},
   films:{
    lidA:{url:'https://letterboxd.com/film/film-a/',state:'pending',attempts:later?2:1,enqueuedAt:T(2),nextAttemptAt:T(4),lastAttemptAt:T(3),lastResult:'claimed',claim:{token:'tok1',at:T(3)},
     refs:[{eventKey:EVENT,sourceRunId:'run1',at:T(2),resolved:later},{eventKey:EVENT_EARLY,sourceRunId:'run0',at:T(2),resolved:later}]},
    lidB:{url:'https://letterboxd.com/film/film-b/',state:'rated',attempts:1,enqueuedAt:T(1),nextAttemptAt:null,lastAttemptAt:T(2),lastResult:'diary',rating:4,checkedAt:T(2),legacy:true,legacyLink:{done:true,at:T(2),matched:0},refs:[]},
    ...(later?{lidC:{url:'https://letterboxd.com/film/film-c/',state:'pending',attempts:0,enqueuedAt:T(9),nextAttemptAt:T(9),lastAttemptAt:null,lastResult:null,refs:[{eventKey:'events/items/1733600000000-run3.json',sourceRunId:'run3',at:T(9),resolved:false}]}}:{lidGone:{url:'https://letterboxd.com/film/film-gone/',state:'pending',attempts:0,enqueuedAt:T(1),nextAttemptAt:T(1),lastAttemptAt:null,lastResult:null,refs:[{eventKey:EVENT_GONE,sourceRunId:'run0',at:T(1),resolved:false}]}}),
   }},
 };
}
const CLAIMS=[
 {film_id:'film:a',scheme:'letterboxd',value:'lidA',trusted:1,conflicting:0},
 {film_id:'film:b',scheme:'letterboxd',value:'lidB',trusted:1,conflicting:0},
 {film_id:'film:a',scheme:'letterboxd',value:'lidC',trusted:1,conflicting:0},
 {film_id:'film:a',scheme:'letterboxd',value:'lidGone',trusted:1,conflicting:0},
];
async function rawDiary({later=false,generation=7}={}){
 const documents=Object.entries(diaryDocs({later})).flatMap(([k,v])=>docRows(k,v,'r-'+k.slice(-12),80));
 return {pins:{before:{ratings:{mode:'d1',cutover:'open',generation},stageA:{stage:'A',state:'open',generation:1,flip_generation:1},stageB:{stage:'B',state:'closed',generation:1,flip_generation:null}},after:{}},documents,claims:CLAIMS};
}
const setsOf=raw=>({documents:raw.documents,claims:raw.claims});
const digestsOf=async raw=>Object.fromEntries(await Promise.all(Object.entries(setsOf(raw)).map(async([k,v])=>[k,await rowSetDigest(v)])));
const inventoryOf=raw=>{
 const enc=new TextEncoder();
 return {documents:{parts:raw.documents.length,keys:new Set(raw.documents.map(d=>d.key)).size,bytes:raw.documents.reduce((n,d)=>n+enc.encode(d.body).length,0)},
  claims:{n:raw.claims.length,trusted:raw.claims.reduce((n,c)=>n+Number(c.trusted),0),conflicting:raw.claims.reduce((n,c)=>n+Number(c.conflicting),0)}};
};
const repin=async raw=>{
 const pin={ratings:raw.pins.before.ratings,stageA:raw.pins.before.stageA??null,stageB:raw.pins.before.stageB??null,inventory:inventoryOf(raw),rowSets:await digestsOf(raw)};
 return {...raw,pins:{before:pin,after:JSON.parse(JSON.stringify(pin))}};
};
const freeze=async(raw,id)=>assembleFreezeBundle(await repin(raw),{manifestId:id,frozenAt:T(7)});
const planOf=async(raw,id)=>planDiaryBaseline(await freeze(raw,id));

const FILMS=['film:a','film:b'];
const scratch=()=>{
 const w=world({films:FILMS,stageA:true,stageB:false});
 sql(w.file,markerSql('B',{state:'closed',generation:1,flip:null}));
 sql(w.file,claimSql('film:a','letterboxd','lidA')+claimSql('film:a','letterboxd','lidC')+claimSql('film:a','letterboxd','lidGone')+claimSql('film:b','letterboxd','lidB'));
 return {...w,db:w.env.DB};
};

const base=await planOf(await rawDiary(),'base-b');
const nextFreeze=await freeze(await rawDiary({later:true}),'next-b');
const next=await planDiaryBaseline(nextFreeze);
assert.ok(base.pending.length>=1,'the fixture holds a pending viewing I4 does not store');

const pkg=await buildImportPackage(base,{at:AT,manifestDigest:hex('7')});
const accepted={[RECOVERED_TEST]:true,pins:{planDigest:pkg.planDigest,manifestId:pkg.manifestId,manifestDigest:hex('7'),at:AT,chunkStatements:pkg.chunkStatements,packageDigest:pkg.packageDigest,chunks:pkg.chunks.length,rows:pkg.accounting.rows},
 counts:{personal_viewing:base.viewings.length,personal_removal_lookup:base.lookups.length,personal_removal_ref:base.refs.length,personal_removal_control:1,personal_diary_cursor:1}};
const prepare=async()=>{
 const w=scratch();
 assert.ok((await (await createImportRun(pkg,base,{packageDigest:pkg.packageDigest})).runAll(w.db)).every(r=>r.outcome==='applied'));
 sql(w.file,'UPDATE ratings_domain_authority SET generation=7 WHERE id=1');
 return w;
};
const w1=await prepare();
const capture=await collectDiaryRecoveryCapture(w1.db,{pageSize:2});
const lidARefs=base.refs.filter(r=>r.lid==='lidA').map(r=>r.eventKey);
assert.ok(lidARefs.length>=2,'the hasher fixture holds ≥2 refs on one lookup');
assert.notDeepEqual(lidARefs,[...lidARefs].sort(),'document array order is not PK (event_key) order');
assert.equal(await code(()=>recoverFromCapture(capture,accepted)),'recovery_ref_order_required');
const pkOrder=[...capture.tables.personal_removal_ref].map(r=>({lid:r.lid,eventKey:r.event_key}))
 .sort((a,b)=>a.lid<b.lid?-1:a.lid>b.lid?1:a.eventKey<b.eventKey?-1:a.eventKey>b.eventKey?1:0);
assert.equal(await code(()=>recoverFromCapture(capture,accepted,{refOrder:pkOrder})),'recovery_commitment_mismatch');
const documentOrder=base.refs;
const {baselineRows:_rows,...summary}=await recoverFromCapture(capture,accepted,{refOrder:documentOrder});
assert.equal(summary.kind,'recovered_baseline_evidence');
assert.equal(summary.packageDigest,pkg.packageDigest);
assert.equal((await recoverFromCapture(capture,accepted,{refOrder:[...documentOrder,{lid:'lidZ',eventKey:'events/items/1733999999999-extra.json'}]})).packageDigest,pkg.packageDigest,'later extra keys in the witness are ignored');
assert.equal((await recoverFromCapture(capture,accepted,{refOrder:next.refs})).packageDigest,pkg.packageDigest,'later extra keys in nextPlan.refs are ignored; overlapping captured refs keep document order');
const laterMinusEarly=next.refs.filter(r=>r.eventKey!==EVENT_EARLY);
assert.ok(laterMinusEarly.length<next.refs.length,'the freeze-C-shaped witness drops one captured ref');
assert.equal((await recoverFromCapture(capture,accepted,{refOrder:laterMinusEarly})).packageDigest,pkg.packageDigest,'a captured key missing from the later freeze stays in the recovered baseline; leftover is PK-appended');
assert.notEqual(await code(()=>recoverFromCapture(capture,accepted,{refOrder:laterMinusEarly})),'recovery_ref_order_incomplete');
assert.equal(await code(()=>recoverFromCapture(capture,accepted,{refOrder:documentOrder.filter(r=>r.eventKey!==EVENT)})),'recovery_commitment_mismatch','dropping a non-last document-order ref of a ≥2-ref lid cannot reconstruct package order');
assert.equal(summary.pendingRecovered,false);
assert.equal(summary.excludedRecovered,false);
assert.ok(summary.doesNotRecover.includes('pending keys'));
const bytes=new TextEncoder().encode(JSON.stringify({kind:'recovery_capture',tables:capture.tables,evidence:summary})+'\n');
const captureSha256=sha256(bytes);

const stageImage={A:{n:1,state:'open',generation:1,flip:1},C:{n:0,state:'closed',generation:0,flip:null}};
const approved={ratingsGeneration:7,stages:stageImage};
const recoveredOf=()=>({bytes,captureSha256,accepted});
const plan=()=>planDiaryCutover(null,next,{approved,nextFreeze,recovered:recoveredOf()});

const cutover=await plan();
const originalCutover=await planDiaryCutover(base,next,{approved,nextFreeze,baselinePackage:pkg});
assert.equal(cutover.plan.version,2);assert.equal(cutover.plan.base.kind,'recovered');assert.equal(cutover.plan.base.captureSha256,captureSha256);
assert.equal(cutover.plan.basePlanDigest,null);assert.equal(cutover.plan.packageDigest,pkg.packageDigest,'the accepted commitment, not a made-up package');
assert.equal(cutover.plan.base.pendingRecovered,false);assert.equal(cutover.plan.base.excludedRecovered,false);
assert.equal(cutover.basePlan,null);assert.equal(cutover.baselinePackage,null);
assert.equal(originalCutover.plan.version,1);assert.equal('base' in originalCutover.plan,false,'the original plan shape is unchanged');
assert.equal(cutover.delta.pendingUnrecovered,true);
assert.equal(cutover.delta.detail.pending.unrecovered,true);
assert.deepEqual(cutover.delta.detail.pending.added,[]);
assert.ok(!JSON.stringify(cutover.delta.detail.pending).includes('viewing:1099')||cutover.delta.detail.pending.unrecovered,'pending keys are not invented');
assert.ok(cutover.delta.detail.viewings.added.some(k=>k.endsWith('|viewing:1003')));
assert.ok(cutover.delta.detail.viewings.added.some(k=>k.endsWith('|viewing:1099')),'a later-attributed viewing is added, not a guessed pending.promoted key');
assert.ok(cutover.delta.detail.lookups.removed.includes('lidGone'),'23nq-style vanished imported lookup is applied, not a blocker');
assert.ok(cutover.delta.detail.refs.removed.some(k=>k.startsWith('lidGone|')));
assert.ok(cutover.delta.detail.lookups.added.includes('lidC'));
assert.equal(originalCutover.delta.detail.pending.promoted?.some(k=>k.includes('viewing:1099')),true);
assert.equal(cutover.delta.safeForCatchUp,true,JSON.stringify(cutover.delta.blockers));
assert.equal((await plan()).plan.digest,cutover.plan.digest,'deterministic');

assert.equal(await code(()=>planDiaryCutover(base,next,{approved,nextFreeze,recovered:recoveredOf()})),'base_variant_mixed');
assert.equal(await code(()=>planDiaryCutover(null,next,{approved,nextFreeze,baselinePackage:pkg,recovered:recoveredOf()})),'base_variant_mixed');
assert.equal(await code(()=>planDiaryCutover(null,next,{approved,synthetic:SYNTHETIC,recovered:recoveredOf()})),'recovered_synthetic_refused');
assert.match(await code(()=>planDiaryCutover(null,next,{approved,nextFreeze,recovered:{bytes,captureSha256}})),/^(recovery_|capture_)/,'the fixed production envelope never accepts a scratch capture');
assert.equal(await code(()=>planDiaryCutover(null,next,{approved,nextFreeze,recovered:{bytes,captureSha256,accepted:{pins:accepted.pins,counts:accepted.counts}}})),'recovered_envelope_refused');
assert.equal(await code(()=>planDiaryCutover(null,next,{approved,nextFreeze,recovered:{bytes:JSON.parse(JSON.stringify(Array.from(bytes))),captureSha256,accepted}})),'recovered_input_required');
assert.equal(await code(()=>planDiaryCutover(null,next,{approved,nextFreeze,recovered:{bytes,captureSha256:hex('1'),accepted}})),'capture_provenance');
assert.ok(ACCEPTED_AIR_906.pins.packageDigest==='ea73fdf3d85ce157e172fada894a11b18406764798f932323e5e861a28d09532');

const wCatch=await prepare();
const first=await applyCatchUp(wCatch.db,cutover,{at:AT});
assert.ok(first.written>=1);
const replay=await applyCatchUp(wCatch.db,cutover,{at:AT});
assert.equal(replay.written,0);
const parity=await proveParity(wCatch.db,cutover);
assert.equal(parity.ok,true,parity.mismatches.join(','));
assert.equal(one(wCatch.file,"SELECT viewing_key FROM personal_viewing WHERE viewing_key='viewing:1003'").viewing_key,'viewing:1003');
assert.equal(one(wCatch.file,"SELECT viewing_key FROM personal_viewing WHERE viewing_key='viewing:1099'").viewing_key,'viewing:1099');
assert.equal(one(wCatch.file,"SELECT lid FROM personal_removal_lookup WHERE lid='lidC'").lid,'lidC');
assert.equal(one(wCatch.file,"SELECT lid FROM personal_removal_lookup WHERE lid='lidGone'"),undefined,'vanished imported lookup is deleted');
assert.equal(one(wCatch.file,"SELECT lid FROM personal_removal_ref WHERE lid='lidGone'"),undefined,'vanished imported sole ref is deleted');
const flipped=await flipStageB(wCatch.db,cutover,{at:AT});
assert.equal(flipped.outcome,'flipped');

{
 const json=JSON.parse(JSON.stringify(cutover));
 assert.equal(await code(()=>assertBound(json)),'recovered_input_required','the JSON never carries the bytes');
 json.recovered={bytes,captureSha256};
 assert.match(await code(()=>assertBound(json)),/^(recovery_|capture_)/,'without the test symbol the fixed envelope applies');
}

{
 const closureDigest=sha256(executionClosure().join('\n'));
 const json=()=>JSON.parse(JSON.stringify(cutover));
 const accept=(extra={},cut=json())=>acceptCutover(cut,{expectDigest:cut.plan.digest,closureDigest,captureSha256,retainedBytes:bytes,...extra});
 assert.equal(await code(()=>accept({retainedBytes:undefined})),'retained_required');
 assert.equal(await code(()=>accept({captureSha256:hex('9')})),'capture_pin_mismatch');
 assert.equal(await code(()=>accept({closureDigest:hex('0')})),'closure_mismatch');
 const original=JSON.parse(JSON.stringify(originalCutover));
 assert.equal(await code(()=>acceptCutover(original,{expectDigest:original.plan.digest,closureDigest,captureSha256,retainedBytes:bytes})),'base_variant_mixed');
 const refusal=await code(()=>accept());
 assert.ok(/^(recovery_|capture_|envelope_)/.test(refusal),'typed refusal, got '+refusal);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stage-b-recovered-'));
 const good=path.join(dir,'capture.json');fs.writeFileSync(good,bytes);fs.chmodSync(good,0o600);
 assert.equal(sha256(readPrivate(good)),captureSha256);
 const open=path.join(dir,'open.json');fs.writeFileSync(open,bytes,{mode:0o644});
 assert.throws(()=>readPrivate(open),/retained_unreadable/);
 fs.writeFileSync(path.join(dir,'next.json'),JSON.stringify(next));
 fs.writeFileSync(path.join(dir,'pins.json'),JSON.stringify(approved));
 fs.writeFileSync(path.join(dir,'freeze.json'),JSON.stringify(nextFreeze));
 const cli=(...extra)=>spawnSync(process.execPath,['scripts/personal-diary-cutover.mjs','plan-recovered',path.join(dir,'next.json'),'--retained',good,'--capture-sha256',captureSha256,'--pins',path.join(dir,'pins.json'),'--freeze',path.join(dir,'freeze.json'),...extra],{encoding:'utf8'});
 assert.equal(cli('--synthetic').status,2);
 assert.equal(cli('--package','x').status,2);
 assert.equal(cli('--apply').status,2);
 const production=cli();
 assert.notEqual(production.status,0,'the production CLI uses the fixed envelope, which this scratch capture cannot satisfy');
 fs.rmSync(dir,{recursive:true,force:true});
}

{
 const closure=executionClosure();
 for(const file of ['src/personal-diary-recovery-delta.js','src/personal-diary-recovery.js','src/personal-diary-recovery-capture.js','src/personal-diary-cutover.js'])assert.ok(closure.some(line=>line.startsWith(file+' ')),file+' is in the pinned closure');
 assert.throws(()=>executionClosure(undefined,{limit:3}),/closure_too_large/);
}
for(const fileName of ['src/worker.js','build.mjs']){
 const text=fs.readFileSync(fileName,'utf8');
 assert.equal(/personal-diary-recovery|personal-diary-cutover/.test(text),false,fileName);
}
console.log('personal-diary-recovered-cutover ok');
