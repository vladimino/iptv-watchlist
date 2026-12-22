import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-907: Stage B catch-up, parity and the atomic flip. Scratch SQLite on the real migration chain. No production call.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {assembleFreezeBundle,rowSetDigest,DOCUMENT_KEYS} from '../src/personal-diary-freeze.js';
import {planDiaryBaseline,buildImportPackage,createImportRun} from '../src/personal-diary-import.js';
import {planDiaryCutover,applyCatchUp,classifyAttempt,proveParity,flipStageB,SYNTHETIC,PersonalDiaryCutoverError} from '../src/personal-diary-cutover.js';
import {sliceFenceStatement} from '../src/ratings-d1.js';
import {flipReadback,executionClosure,acceptCutover,intentFromReceipt} from '../scripts/personal-diary-cutover-production.mjs';
import {world,sql,one,claimSql,markerSql} from './personal-facts-support.mjs';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const AT='2026-12-21T01:00:00.000Z';
const EVENT='events/items/1733400000000-run1.json';
const EVENT_GONE='events/items/1733200000000-gone.json';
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
    lidA:{url:'https://letterboxd.com/film/film-a/',state:'pending',attempts:later?2:1,enqueuedAt:T(2),nextAttemptAt:T(4),lastAttemptAt:T(3),lastResult:'claimed',claim:{token:'tok1',at:T(3)},refs:[{eventKey:EVENT,sourceRunId:'run1',at:T(2),resolved:later}]},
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
const scratch=(opts={})=>{
 const w=world({films:FILMS,stageA:true,stageB:false,...opts});
 sql(w.file,markerSql('B',{state:'closed',generation:1,flip:null}));
 sql(w.file,claimSql('film:a','letterboxd','lidA')+claimSql('film:a','letterboxd','lidC')+claimSql('film:a','letterboxd','lidGone')+claimSql('film:b','letterboxd','lidB'));
 return {...w,db:w.env.DB};
};

const base=await planOf(await rawDiary(),'base-b');
const next=await planOf(await rawDiary({later:true}),'next-b');
const stageImage={A:{n:1,state:'open',generation:1,flip:1},C:{n:0,state:'closed',generation:0,flip:null}};
const approved={ratingsGeneration:7,stages:stageImage};
await assert.rejects(planDiaryCutover(base,next,{}),e=>e instanceof PersonalDiaryCutoverError&&e.code==='generation_unpinned');
await assert.rejects(planDiaryCutover(base,next,{approved}),e=>e.code==='package_required');
await assert.rejects(planDiaryCutover(base,next,{synthetic:true,approved}),e=>e.code==='synthetic_refused');

const {file,db}=scratch();
const cutover=await planDiaryCutover(base,next,{synthetic:SYNTHETIC,approved});
assert.equal(cutover.delta.safeForCatchUp,true,JSON.stringify(cutover.delta.blockers));
assert.ok(cutover.delta.detail.lookups.removed.includes('lidGone'));
assert.ok(cutover.delta.detail.refs.removed.some(k=>k.startsWith('lidGone|')));
assert.ok(cutover.delta.detail.viewings.added.some(k=>k.endsWith('|viewing:1003')));
assert.ok(cutover.delta.detail.pending.promoted?.some(k=>k.includes('viewing:1099')));
const pkg=await buildImportPackage(base,{at:AT,manifestDigest:null});
const nextFreeze=await freeze(await rawDiary({later:true}),'next-b');
const verified=await planDiaryCutover(base,next,{approved,baselinePackage:pkg,nextFreeze});
await assert.rejects(planDiaryCutover(base,next,{approved:{...approved,ratingsGeneration:9},baselinePackage:pkg,nextFreeze}),e=>e.code==='freeze_generation_mismatch');
assert.equal(verified.plan.packageDigest,pkg.packageDigest);
assert.deepEqual(verified.plan.holdpoints,['scoped_freeze','quiet_generation','worker_i4_route','l3_flip']);

assert.ok((await (await createImportRun(pkg,base,{packageDigest:pkg.packageDigest})).runAll(db)).every(r=>r.outcome==='applied'));
sql(file,'UPDATE ratings_domain_authority SET generation=7 WHERE id=1');
sql(file,`INSERT INTO ratings_document VALUES ('letterboxd/facts/scans/diary-identity.json',0,'{"schemaVersion":1,"films":{}}','c-etag','${T(1)}');`);
const factsBefore=one(file,'SELECT COUNT(*) AS n FROM personal_fact').n;
const cDocBefore=one(file,"SELECT etag,body FROM ratings_document WHERE key='letterboxd/facts/scans/diary-identity.json' AND part=0");

const closureDigest=createHash('sha256').update(executionClosure().join('\n')).digest('hex');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stage-b-'));
fs.writeFileSync(path.join(dir,'base.json'),JSON.stringify(base));
fs.writeFileSync(path.join(dir,'next.json'),JSON.stringify(next));
fs.writeFileSync(path.join(dir,'pins.json'),JSON.stringify(approved));
fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify(pkg));
fs.writeFileSync(path.join(dir,'freeze.json'),JSON.stringify(nextFreeze));
const cli=spawnSync(process.execPath,['scripts/personal-diary-cutover.mjs','plan',path.join(dir,'base.json'),path.join(dir,'next.json'),'--pins',path.join(dir,'pins.json'),'--package',path.join(dir,'package.json'),'--freeze',path.join(dir,'freeze.json')],{encoding:'utf8'});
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
assert.ok(intent.items.every(item=>item.table&&item.key&&Object.hasOwn(item,'expect')&&Object.hasOwn(item,'preimage')));
assert.ok(first.written>=1);
const cursorBatch=batches.filter(batch=>batch.phase==='intent').at(-1);
assert.equal(cursorBatch.items[0].table,'personal_diary_cursor');
const replay=await applyCatchUp(db,verified,{at:AT});
assert.equal(replay.written,0);
assert.ok(replay.replay>=1);
const parity=await proveParity(db,verified);
assert.equal(parity.ok,true,parity.mismatches.join(','));
assert.equal(one(file,"SELECT viewing_key FROM personal_viewing WHERE viewing_key='viewing:1003'").viewing_key,'viewing:1003');
assert.equal(one(file,"SELECT viewing_key FROM personal_viewing WHERE viewing_key='viewing:1099'").viewing_key,'viewing:1099');
assert.equal(one(file,"SELECT lid FROM personal_removal_lookup WHERE lid='lidC'").lid,'lidC');
assert.equal(one(file,"SELECT lid FROM personal_removal_lookup WHERE lid='lidGone'"),undefined);
assert.equal(one(file,"SELECT lid FROM personal_removal_ref WHERE lid='lidGone'"),undefined);
assert.equal(Number(one(file,'SELECT COUNT(*) AS n FROM personal_fact').n),Number(factsBefore));
assert.equal(one(file,"SELECT resume_page FROM personal_diary_cursor WHERE id=1").resume_page,4);

const [fenceSql,fenceParams]=sliceFenceStatement('B');
await db.batch([db.prepare(fenceSql).bind(...fenceParams)]);
const aBefore=one(file,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'");
const flipped=await flipStageB(db,verified,{at:AT});
assert.equal(flipped.outcome,'flipped');
assert.equal(flipped.generation,2);
const again=await flipStageB(db,verified,{at:AT});
assert.equal(again.outcome,'already_open');
const aAfter=one(file,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'");
assert.equal(aAfter.state,aBefore.state);
assert.equal(Number(aAfter.generation),Number(aBefore.generation));
assert.equal(aAfter.flip_generation,aBefore.flip_generation);
assert.equal(one(file,"SELECT state FROM personal_stage WHERE stage='C'"),undefined);
assert.equal(one(file,"SELECT etag,body FROM ratings_document WHERE key='letterboxd/facts/scans/diary-identity.json' AND part=0").etag,cDocBefore.etag);
await assert.rejects(db.batch([db.prepare(fenceSql).bind(...fenceParams)]),e=>/CHECK constraint failed/i.test(String(e?.message||e)));
const [cFenceSql,cFenceParams]=sliceFenceStatement('C');
await db.batch([db.prepare(cFenceSql).bind(...cFenceParams)]);
await assert.rejects(applyCatchUp(db,verified,{at:AT}),e=>e.code==='catchup_after_flip');

sql(file,`UPDATE personal_stage SET state='held' WHERE stage='B';`);
await assert.rejects(flipStageB(db,verified,{at:AT}),e=>e.code==='roll_forward_only');
sql(file,`UPDATE personal_stage SET state='open' WHERE stage='B';`);

const genMoved=scratch();
assert.ok((await (await createImportRun(pkg,base,{packageDigest:pkg.packageDigest})).runAll(genMoved.db)).every(r=>r.outcome==='applied'));
sql(genMoved.file,'UPDATE ratings_domain_authority SET generation=7 WHERE id=1');
await applyCatchUp(genMoved.db,verified,{at:AT});
sql(genMoved.file,'UPDATE ratings_domain_authority SET generation=8 WHERE id=1');
await assert.rejects(flipStageB(genMoved.db,verified,{at:AT}),e=>e.code==='ratings_generation_moved');
assert.equal(one(genMoved.file,"SELECT flip_generation FROM personal_stage WHERE stage='B'").flip_generation,null);

const cMoved=scratch();
sql(cMoved.file,markerSql('C',{state:'open',generation:1,flip:1}));
assert.ok((await (await createImportRun(pkg,base,{packageDigest:pkg.packageDigest})).runAll(cMoved.db)).every(r=>r.outcome==='applied'));
sql(cMoved.file,'UPDATE ratings_domain_authority SET generation=7 WHERE id=1');
await applyCatchUp(cMoved.db,verified,{at:AT});
await assert.rejects(flipStageB(cMoved.db,verified,{at:AT}),e=>e.code==='other_stage_moved');

const absent=world({films:FILMS,stageA:true,stageB:false});
sql(absent.file,claimSql('film:a','letterboxd','lidA')+claimSql('film:a','letterboxd','lidC')+claimSql('film:a','letterboxd','lidGone')+claimSql('film:b','letterboxd','lidB'));
assert.ok((await (await createImportRun(pkg,base,{packageDigest:pkg.packageDigest})).runAll(absent.env.DB)).every(r=>r.outcome==='applied'));
sql(absent.file,'UPDATE ratings_domain_authority SET generation=7 WHERE id=1');
await applyCatchUp(absent.env.DB,verified,{at:AT});
const opened=await flipStageB(absent.env.DB,verified,{at:AT});
assert.equal(opened.generation,1);

assert.equal(flipReadback({stage:{state:'open',generation:2,flip_generation:2},ratings:{generation:8},expected:{flipGeneration:2,compatGeneration:8}}),'applied_after_error');
assert.equal(spawnSync(process.execPath,['scripts/personal-diary-cutover.mjs','plan'],{encoding:'utf8'}).status,2);
assert.ok(!/personal-diary-cutover|personal-diary-cutover-production/.test(fs.readFileSync('build.mjs','utf8')));
assert.ok(!/personal-diary-cutover|personal-diary-cutover-production/.test(fs.readFileSync('src/worker.js','utf8')));
const importers=fs.readdirSync('src').filter(f=>f.endsWith('.js')&&!f.startsWith('personal-diary-')&&/personal-diary-cutover/.test(fs.readFileSync('src/'+f,'utf8')));
assert.deepEqual(importers,[]);
fs.rmSync(dir,{recursive:true,force:true});
console.log('personal-diary-cutover: all sections passed');
