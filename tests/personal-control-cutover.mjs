import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-912: Stage C catch-up, parity and the atomic flip. Scratch SQLite on the real migration chain. No production call.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {sectionDigest} from '../src/personal-baseline.js';
import {DOCUMENT_KEYS,assembleFreezeBundle,rowSetDigest} from '../src/personal-control-freeze.js';
import {planControlBaseline,buildImportPackage,createImportRun} from '../src/personal-control-import.js';
import {planControlCutover,applyCatchUp,classifyAttempt,proveParity,flipStageC,SYNTHETIC,PersonalControlCutoverError} from '../src/personal-control-cutover.js';
import {effectGuardStatement,reservationGuard,reservationGuardFor,documentGuardsCondition} from '../src/personal-guards.js';
import {writeObservation,observe} from '../src/personal-facts.js';
import {flipReadback,executionClosure,acceptCutover,intentFromReceipt} from '../scripts/personal-control-production.mjs';
import {world,sql,one,markerSql} from './personal-control-support.mjs';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const AT='2026-12-20T18:00:00.000Z';
const hex=ch=>ch.repeat(64);
const SHA=hex('a');
const HASH=createHash('sha256').update(JSON.stringify([{lid:'eee',tmdb:null,facts:{rating:4,watched:true},effectiveOn:{}}])).digest('hex');
const OBS_R=hex('c');
const OBS_W=hex('d');
const HASH_OPEN=hex('e');
const OBS_LATER=hex('f');
const ratedKey=`letterboxd/imports/${SHA}/rated-candidates.json`;
const intentKey=`letterboxd/imports/${SHA}/chunks/0.intent.json`;
const receiptKey=`letterboxd/imports/${SHA}/chunks/0.receipt.json`;
const openIntentKey=`letterboxd/imports/${SHA}/chunks/1.intent.json`;
const candidatesKey=`letterboxd/imports/${SHA}/chunks/2.candidates.json`;

const docRows=(key,value,etag='e1',size=4000)=>{const body=JSON.stringify(value);const out=[];for(let i=0,p=0;i<Math.max(body.length,1);i+=size,p++)out.push({key,part:p,body:body.slice(i,i+size),etag});return out;};

function controlDocs({later=false}={}){
 const origin={archiveSha256:SHA,generatedAt:T(1),generatedAtSource:'archive_name'};
 const intent={schemaVersion:1,archiveSha256:SHA,chunk:0,itemsHash:HASH,origin,films:['eee'],openedAt:T(1)};
 const receipt={schemaVersion:1,archiveSha256:SHA,chunk:0,itemsHash:HASH,origin,committedAt:T(2),films:1,conflicts:0,
  entries:[{lid:'eee',factKey:'lb-eee',conflict:false,filmId:'film:e',observations:[{fact:'rating',observationId:OBS_R},{fact:'watched',observationId:OBS_W}],outcomes:[{fact:'rating',outcome:'new'},{fact:'watched',outcome:'new'}]}]};
 const keys=[{key:ratedKey},{key:intentKey},{key:receiptKey},{key:candidatesKey}];
 const manifest={schemaVersion:1,complete:true,count:keys.length,keys,inventorySha256:'x'.repeat(64)};
 const films={aaa:{reason:'checking',class:'not_now',slug:'film-aaa',attempts:0,streak:0,queuedAt:T(1),nextAttemptAt:T(1),lastAttemptAt:null,reservation:{checkId:'chk-hold',until:T(2),route:'ratings_diary'}}};
 if(later)films.zzz={reason:'deferred',class:'not_now',slug:'zzz',attempts:0,streak:0,queuedAt:T(9),nextAttemptAt:T(9)};
 return {
  [DOCUMENT_KEYS.diaryIdentity]:{schemaVersion:1,films,backlog:{bbb:{slug:'film-bbb',queuedAt:T(1),attempts:1}}},
  [ratedKey]:{schemaVersion:1,archiveSha256:SHA,generatedAt:T(1),revision:later?3:2,checkpoint:{cursor:'ccc',stopped:null},
   candidates:{ccc:{code:'ccc',state:'pending',rating:4,observedAt:T(1),name:'Cee',year:2020,historicalTmdb:'101'},
    ddd:{code:'ddd',state:'admitting',rating:3.5,observedAt:T(1),name:'Dee',year:2019,historicalTmdb:'202',intendedTmdb:'202',sourceAttempts:2}}},
  [intentKey]:intent,
  [receiptKey]:receipt,
  [openIntentKey]:{schemaVersion:1,archiveSha256:SHA,chunk:1,itemsHash:HASH_OPEN,origin,films:['fff'],openedAt:T(3)},
  ...(later?{[ `letterboxd/imports/${SHA}/chunks/1.receipt.json` ]:{schemaVersion:1,archiveSha256:SHA,chunk:1,itemsHash:HASH_OPEN,origin,committedAt:T(4),films:1,conflicts:0,
    entries:[{lid:'fff',factKey:'lb-fff',conflict:false,filmId:null,observations:[{fact:'rating',observationId:OBS_LATER}],outcomes:[{fact:'rating',outcome:'new'}]}]}}:{}),
  [candidatesKey]:{schemaVersion:1,archiveSha256:SHA,chunk:2,kind:'candidates',codes:['ccc']},
  [DOCUMENT_KEYS.migration]:{schemaVersion:1,dead:true},
  [DOCUMENT_KEYS.documentsManifest]:manifest,
  [DOCUMENT_KEYS.executor]:{schemaVersion:1,mode:'external',target:null,epoch:0,drain:null},
  [DOCUMENT_KEYS.orchestration]:{schemaVersion:1,runKey:null,series:0,instanceId:null,epoch:null,phase:'idle',runId:null,checkpoint:null,budget:{consecutive:0,total:0},cooldownUntil:null,quarantine:null,failure:null,lastDurableProgressAt:null,nextWakeAt:null,lastStep:null,doneAt:null,updatedAt:T(1)},
  [DOCUMENT_KEYS.run]:{schemaVersion:1,runId:'run-1',trigger:'cron',state:'finished',phase:'diary',epoch:0,lease:{step:null,expiresAt:null},diaryPagesRead:later?5:3,startedAt:T(1),finishedAt:T(2)},
 };
}
async function rawControl({later=false,generation=7}={}){
 const documents=Object.entries(controlDocs({later})).flatMap(([k,v])=>docRows(k,v,'r-'+k.slice(-12),80));
 return {pins:{before:{ratings:{mode:'d1',cutover:'open',generation},stageC:null},after:{}},documents};
}
const setsOf=raw=>({documents:raw.documents});
const digestsOf=async raw=>Object.fromEntries(await Promise.all(Object.entries(setsOf(raw)).map(async([k,v])=>[k,await rowSetDigest(v)])));
const repin=async raw=>{
 const enc=new TextEncoder();
 const pin={ratings:raw.pins.before.ratings,stageC:raw.pins.before.stageC??null,
  inventory:{documents:{parts:raw.documents.length,keys:new Set(raw.documents.map(d=>d.key)).size,bytes:raw.documents.reduce((n,d)=>n+enc.encode(d.body).length,0)}},
  rowSets:await digestsOf(raw)};
 return {...raw,pins:{before:pin,after:JSON.parse(JSON.stringify(pin))}};
};
const freeze=async(raw,id)=>assembleFreezeBundle(await repin(raw),{manifestId:id,frozenAt:T(7)});
const planOf=async(raw,id)=>planControlBaseline(await freeze(raw,id));

const FILMS=['film:a','film:e'];
const scratch=(opts={})=>{const w=world({films:FILMS,stageA:true,stageC:false,...opts});return {...w,db:w.env.DB};};

const base=await planOf(await rawControl(),'base-c');
const next=await planOf(await rawControl({later:true}),'next-c');
await assert.rejects(planControlCutover(base,next,{}),e=>e instanceof PersonalControlCutoverError&&e.code==='generation_unpinned');
await assert.rejects(planControlCutover(base,next,{approved:{ratingsGeneration:7,stages:{A:{n:1,state:'open',generation:1,flip:1},B:{n:0,state:'closed',generation:0,flip:null}}}}),e=>e.code==='package_required');
await assert.rejects(planControlCutover(base,next,{synthetic:true,approved:{ratingsGeneration:7,stages:{A:{n:1,state:'open',generation:1,flip:1},B:{n:0,state:'closed',generation:0,flip:null}}}}),e=>e.code==='synthetic_refused');

const {file,env,db}=scratch();
const stageImage={A:{n:1,state:'open',generation:1,flip:1},B:{n:0,state:'closed',generation:0,flip:null}};
const approved={ratingsGeneration:7,stages:stageImage};
const cutover=await planControlCutover(base,next,{synthetic:SYNTHETIC,approved});
assert.equal(cutover.delta.safeForCatchUp,true,JSON.stringify(cutover.delta.blockers));
assert.ok(cutover.delta.detail.diaryIdentity.added.includes('zzz'));
assert.ok(cutover.delta.detail.pending.promoted?.length>=1);
const pkg=await buildImportPackage(base,{at:AT,manifestDigest:null});
const nextFreeze=await freeze(await rawControl({later:true}),'next-c');
const verified=await planControlCutover(base,next,{approved,baselinePackage:pkg,nextFreeze});
await assert.rejects(planControlCutover(base,next,{approved:{...approved,ratingsGeneration:9},baselinePackage:pkg,nextFreeze}),e=>e.code==='freeze_generation_mismatch');
assert.equal(verified.plan.packageDigest,pkg.packageDigest);
assert.deepEqual(verified.plan.holdpoints,['scoped_freeze','quiet_generation','l3_flip']);

assert.ok((await (await createImportRun(pkg,base,{packageDigest:pkg.packageDigest})).runAll(db)).every(r=>r.outcome==='applied'));
sql(file,'UPDATE ratings_domain_authority SET generation=7 WHERE id=1');

const closureDigest=createHash('sha256').update(executionClosure().join('\n')).digest('hex');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stage-c-'));
fs.writeFileSync(path.join(dir,'base.json'),JSON.stringify(base));
fs.writeFileSync(path.join(dir,'next.json'),JSON.stringify(next));
fs.writeFileSync(path.join(dir,'pins.json'),JSON.stringify(approved));
fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify(pkg));
fs.writeFileSync(path.join(dir,'freeze.json'),JSON.stringify(nextFreeze));
const cli=spawnSync(process.execPath,['scripts/personal-control-cutover.mjs','plan',path.join(dir,'base.json'),path.join(dir,'next.json'),'--pins',path.join(dir,'pins.json'),'--package',path.join(dir,'package.json'),'--freeze',path.join(dir,'freeze.json')],{encoding:'utf8'});
assert.equal(cli.status,0,cli.stderr);
const emitted=JSON.parse(cli.stdout);
assert.equal(emitted.plan.digest,verified.plan.digest);
await acceptCutover(emitted,{expectDigest:emitted.plan.digest,closureDigest});
await assert.rejects(acceptCutover(verified,{expectDigest:verified.plan.digest,closureDigest:'0'.repeat(64)}),e=>e.message==='closure_mismatch');

const batches=[];
const lostPath=path.join(dir,'lost-before.jsonl');
const lostFd=fs.openSync(lostPath,'wx',0o600);
const lostBefore={prepare:text=>db.prepare(text),async batch(){const error=new Error('lost before commit');error.code='outcome_unknown';throw error;}};
await assert.rejects(applyCatchUp(lostBefore,verified,{at:AT,onBatch:batch=>fs.writeSync(lostFd,JSON.stringify({at:AT,batch})+'\n')}));
fs.closeSync(lostFd);
const lostIntent=intentFromReceipt(fs.readFileSync(lostPath,'utf8'));
assert.equal(await classifyAttempt(db,lostIntent),'unknown');

const first=await applyCatchUp(db,verified,{at:AT,onBatch:batch=>batches.push(batch)});
const intent=batches.find(batch=>batch.phase==='intent'&&batch.items?.length);
assert.ok(intent.items.every(item=>item.table&&item.key&&item.expect&&Object.hasOwn(item,'preimage')));
assert.ok(first.written>=1);
const replay=await applyCatchUp(db,verified,{at:AT});
assert.equal(replay.written,0);
assert.ok(replay.replay>=1);
const parity=await proveParity(db,verified);
assert.equal(parity.ok,true,parity.mismatches.join(','));
assert.equal(one(file,"SELECT lid FROM personal_diary_identity WHERE lid='zzz'").lid,'zzz');
assert.ok(one(file,`SELECT chunk_no FROM personal_import_intent WHERE archive_sha256='${SHA}' AND chunk_no=1`));

const aBefore=one(file,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'");
assert.equal(aBefore.state,'open');
const flipped=await flipStageC(db,verified,{at:AT});
assert.equal(flipped.outcome,'flipped');
assert.equal(flipped.generation,1);
const again=await flipStageC(db,verified,{at:AT});
assert.equal(again.outcome,'already_open');
const aAfter=one(file,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'");
assert.equal(aAfter.state,aBefore.state);
assert.equal(Number(aAfter.generation),Number(aBefore.generation));
assert.equal(aAfter.flip_generation,aBefore.flip_generation);
assert.equal(one(file,"SELECT state FROM personal_stage WHERE stage='B'"),undefined);
await assert.rejects(applyCatchUp(db,verified,{at:AT}),e=>e.code==='catchup_after_flip');

sql(file,`UPDATE personal_stage SET state='held' WHERE stage='C';`);
await assert.rejects(flipStageC(db,verified,{at:AT}),e=>e.code==='roll_forward_only');
sql(file,`UPDATE personal_stage SET state='open' WHERE stage='C';`);

const obs=async(factKey,fact,value,observedAt,source)=>observe({factKey,fact,value,observedAt,source,sourceRef:null});
const rowsGuard=[effectGuardStatement(reservationGuardFor('chk-hold','rows'))];
assert.deepEqual(documentGuardsCondition(rowsGuard),[]);
assert.equal((await writeObservation(env,{filmId:'film:a',kind:'rating',observation:await obs('lb-rows-a','rating',4,T(9),'letterboxd_export'),sourceKey:'lb-rows-a',guards:rowsGuard})).outcome,'new');
await assert.rejects(writeObservation(env,{filmId:'film:a',kind:'watched',observation:await obs('lb-doc-a','watched',true,T(9),'letterboxd_export'),sourceKey:'lb-doc-a',guards:[effectGuardStatement(reservationGuard('chk-hold'))],attempts:2}),e=>e.code==='write_contention');

const genMoved=scratch();
assert.ok((await (await createImportRun(pkg,base,{packageDigest:pkg.packageDigest})).runAll(genMoved.db)).every(r=>r.outcome==='applied'));
sql(genMoved.file,'UPDATE ratings_domain_authority SET generation=7 WHERE id=1');
await applyCatchUp(genMoved.db,verified,{at:AT});
sql(genMoved.file,'UPDATE ratings_domain_authority SET generation=8 WHERE id=1');
await assert.rejects(flipStageC(genMoved.db,verified,{at:AT}),e=>e.code==='ratings_generation_moved');
assert.equal(one(genMoved.file,"SELECT flip_generation FROM personal_stage WHERE stage='C'"),undefined);

const bMoved=scratch();
sql(bMoved.file,markerSql('B',{state:'closed',generation:0,flip:null}));
assert.ok((await (await createImportRun(pkg,base,{packageDigest:pkg.packageDigest})).runAll(bMoved.db)).every(r=>r.outcome==='applied'));
sql(bMoved.file,'UPDATE ratings_domain_authority SET generation=7 WHERE id=1');
await applyCatchUp(bMoved.db,verified,{at:AT});
await assert.rejects(flipStageC(bMoved.db,verified,{at:AT}),e=>e.code==='other_stage_moved');

assert.equal(flipReadback({stage:{state:'open',generation:1,flip_generation:1},ratings:{generation:8},expected:{flipGeneration:1,compatGeneration:8}}),'applied_after_error');
assert.equal(run('scripts/personal-control-cutover.mjs',['plan']).status,2);
function run(script,args){return spawnSync(process.execPath,[script,...args],{encoding:'utf8'});}
assert.ok(!/personal-control-cutover|personal-control-production/.test(fs.readFileSync('build.mjs','utf8')));
assert.ok(!/personal-control-cutover|personal-control-production/.test(fs.readFileSync('src/worker.js','utf8')));
const importers=fs.readdirSync('src').filter(f=>f.endsWith('.js')&&!f.startsWith('personal-control-')&&/personal-control-cutover/.test(fs.readFileSync('src/'+f,'utf8')));
assert.deepEqual(importers,[]);
fs.rmSync(dir,{recursive:true,force:true});
console.log('personal-control-cutover: all sections passed');
