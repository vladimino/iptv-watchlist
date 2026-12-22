import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-906 (ADR 0246 G2, Stage B): freeze assembler, create-only import package, chunk runner and delta planner.
// Synthetic data only; every database is a scratch SQLite built from the REAL migration chain plus the Personal schema
// (tests/personal-facts-support.mjs).
//  A freeze: read-only statements, assembly, stability and consistency refusals
//  B package: plan verification, accounting, determinism, bounds, tamper evidence, cursor last
//  C scratch D1: apply, replay, stage guards, partial/conflict, lost reply
//  D delta: concurrent legacy updates, removals, pending viewing promotion
//  E CLI and dormancy
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {sectionDigest} from '../src/personal-baseline.js';
import {FREEZE_READS,isReadOnlyStatement,assembleFreezeBundle,collectFreezeRaw,rowSetDigest,manifestDigest,DOCUMENT_KEYS} from '../src/personal-diary-freeze.js';
import {planDiaryBaseline,buildImportPackage,verifyPackage,verifyPlan,classifyChunk,createImportRun,verifyImported,planDiaryDelta,GUARD_SQL,CONTROL_SEED} from '../src/personal-diary-import.js';
import {world,markerSql,sql,rows,one,claimSql} from './personal-facts-support.mjs';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const AT='2026-12-21T00:00:00.000Z';
const hex=ch=>ch.repeat(64);
const EVENT='events/items/1733400000000-run1.json';

const docRows=(key,value,etag='e1',size=4000)=>{const body=JSON.stringify(value);const out=[];for(let i=0,p=0;i<Math.max(body.length,1);i+=size,p++)out.push({key,part:p,body:body.slice(i,i+size),etag});return out;};
const viewing=(over={})=>({key:over.key??'viewing:1001',keyBasis:over.keyBasis??'viewing_id',viewingId:over.viewingId??'1001',identity:{type:'letterboxd_lid',value:over.lid??'lidA'},aliases:[{type:'letterboxd_slug',value:over.slug??'film-a',firstObservedAt:T(1)}],watchedDate:over.watchedDate??'2026-11-02',viewings:over.viewings??1,viewingsCertain:true,ratingAtEntry:over.ratingAtEntry??3,ratingsAtEntry:[over.ratingAtEntry??3],rewatch:over.rewatch??false,firstObservedAt:T(1),observedAt:T(2),page:1,changes:[],...over});
const dayViewing=()=>viewing({key:'day:lidA|2026-11-03',keyBasis:'identity_date',viewingId:null,watchedDate:'2026-11-03',viewings:2,rewatchRows:1,rewatchUnknownRows:0,rewatch:true});

function diaryDocs(){
 return {
  [DOCUMENT_KEYS.diaryHistory]:{schemaVersion:1,entries:{
   'viewing:1001':viewing(),
   'day:lidA|2026-11-03':dayViewing(),
   'viewing:1002':viewing({key:'viewing:1002',viewingId:'1002',lid:'lidB',slug:'film-b',watchedDate:'2026-11-04'}),
   'viewing:1099':viewing({key:'viewing:1099',viewingId:'1099',lid:'lidZ',slug:'film-z',watchedDate:'2026-11-05'}),
   'viewing:1088':viewing({key:'viewing:1088',viewingId:'1088',lid:'lidC',slug:'film-c',watchedDate:'2026-11-06'}),
  }},
  [DOCUMENT_KEYS.diaryState]:{schemaVersion:2,coverage:{newestWatchedDate:'2026-11-09',oldestWatchedDate:'2026-11-01',reachedEnd:false,window:'recent'},resumePage:3,lastAttemptAt:T(3),lastSuccessAt:T(3),lastOutcome:'partial',stopReason:'step_budget',counts:{pages:1,rows:50},writer:{runId:'r1',step:'diary'}},
  [DOCUMENT_KEYS.removalQueue]:{schemaVersion:2,droppedRefs:2,pausedUntil:T(8),pausedBy:'rate_limited',legacyLink:{ids:['lidA'],cursor:null,startedAt:T(2)},
   films:{
    lidA:{url:'https://letterboxd.com/film/film-a/',state:'pending',attempts:1,enqueuedAt:T(2),nextAttemptAt:T(4),lastAttemptAt:T(3),lastResult:'claimed',claim:{token:'tok1',at:T(3)},refs:[{eventKey:EVENT,sourceRunId:'run1',at:T(2),resolved:false}]},
    lidB:{url:'https://letterboxd.com/film/film-b/',state:'rated',attempts:1,enqueuedAt:T(1),nextAttemptAt:null,lastAttemptAt:T(2),lastResult:'diary',rating:4,checkedAt:T(2),legacy:true,legacyLink:{done:true,at:T(2),matched:0},refs:[]},
    lidZ:{url:'https://letterboxd.com/film/film-z/',state:'pending',attempts:0,enqueuedAt:T(5),nextAttemptAt:T(5),lastAttemptAt:null,lastResult:null,refs:[{eventKey:'events/items/1733500000000-run2.json',sourceRunId:'run2',at:T(5),resolved:false}]},
   }},
 };
}
const CLAIMS=[
 {film_id:'film:a',scheme:'letterboxd',value:'lidA',trusted:1,conflicting:0},
 {film_id:'film:b',scheme:'letterboxd',value:'lidB',trusted:1,conflicting:0},
 {film_id:'film:a',scheme:'letterboxd',value:'lidC',trusted:1,conflicting:0},
 {film_id:'film:b',scheme:'letterboxd',value:'lidC',trusted:0,conflicting:1},
];
async function rawDiary({generation=7,docs=diaryDocs(),claims=CLAIMS,stageA={stage:'A',state:'open',generation:1,flip_generation:1},stageB={stage:'B',state:'closed',generation:1,flip_generation:null}}={}){
 const documents=Object.entries(docs).flatMap(([k,v])=>docRows(k,v,'r-'+k.slice(-12),80));
 return {pins:{before:{ratings:{mode:'d1',cutover:'open',generation},stageA,stageB},after:{}},documents,claims};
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
const freeze=async(raw,id='freeze-906')=>assembleFreezeBundle(await repin(raw),{manifestId:id,frozenAt:T(7)});
async function planOf(raw,id){return planDiaryBaseline(await freeze(raw,id));}

const FILMS=['film:a','film:b'];
const scratch=(opts={})=>{
 const w=world({films:FILMS,stageA:true,stageB:false,...opts});
 if(opts.stageBClosed!==false)sql(w.file,markerSql('B',{state:'closed',generation:1,flip:null}));
 const films=opts.films??FILMS;
 sql(w.file,(films.includes('film:a')?claimSql('film:a','letterboxd','lidA')+claimSql('film:a','letterboxd','lidC'):'')+(films.includes('film:b')?claimSql('film:b','letterboxd','lidB')+claimSql('film:b','letterboxd','lidC',{trusted:0,conflicting:1}):''));
 return {...w,db:w.env.DB};
};
const loadDocs=(file,docs=diaryDocs())=>{
 for(const [key,value] of Object.entries(docs)){
  const parts=docRows(key,value,'etag-'+key.slice(-8),200);
  for(const p of parts)sql(file,`INSERT INTO ratings_document VALUES ('${p.key}',${p.part},'${p.body.replace(/'/g,"''")}','${p.etag}','${T(1)}');`);
 }
};
const countOf=(file,table)=>one(file,'SELECT COUNT(*) AS n FROM '+table).n;

// ================= A freeze =================
{
 for(const [name,build] of Object.entries(FREEZE_READS)){
  const [statement]=build();
  assert.equal(isReadOnlyStatement(statement),true,name+' is SELECT-only');
 }
 const raw=await rawDiary();
 const bundle=await freeze(raw);
 assert.equal(bundle.manifest.complete,true);
 assert.equal(bundle.documents[DOCUMENT_KEYS.diaryHistory].entries['viewing:1001'].viewings,1);
 assert.equal(bundle.documents.claims.length,4);
 assert.deepEqual(bundle.manifest.freeze.absent,[]);
 const unstable=await repin(raw);
 unstable.pins.after.ratings={...unstable.pins.after.ratings,generation:8};
 await assert.rejects(assembleFreezeBundle(unstable,{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_unstable');
 const notD1=await rawDiary();
 notD1.pins.before.ratings={mode:'r2',cutover:'open',generation:1};
 await assert.rejects(assembleFreezeBundle(await (async()=>{const r=await repin(notD1);r.pins.before.ratings=notD1.pins.before.ratings;r.pins.after=JSON.parse(JSON.stringify(r.pins.before));return r;})(),{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_unstable');
 const noA=await rawDiary({stageA:{stage:'A',state:'closed',generation:1,flip_generation:null}});
 await assert.rejects(freeze(noA),e=>e.code==='freeze_unstable');
 const flippedB=await rawDiary({stageB:{stage:'B',state:'open',generation:1,flip_generation:1}});
 await assert.rejects(freeze(flippedB),e=>e.code==='freeze_unstable');
 const dropped=await repin(raw);
 dropped.documents=dropped.documents.slice(1);
 await assert.rejects(assembleFreezeBundle(dropped,{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_incomplete');
 const broken=await rawDiary();
 broken.documents[0]={...broken.documents[0],body:'{'};
 await assert.rejects(assembleFreezeBundle(await repin(broken),{manifestId:'x',frozenAt:T(7)}),e=>e.code==='freeze_inconsistent');
 const absent=await rawDiary({docs:{[DOCUMENT_KEYS.diaryHistory]:diaryDocs()[DOCUMENT_KEYS.diaryHistory]}});
 const absentBundle=await freeze(absent);
 assert.deepEqual(absentBundle.manifest.freeze.absent,['diaryState','removalQueue']);
}
{
 const {file,db}=scratch();
 loadDocs(file);
 const raw=await collectFreezeRaw(db,{pageSize:2});
 assert.equal(raw.pins.before.ratings.mode,'d1');
 assert.equal(raw.pins.before.stageA.state,'open');
 const bundle=await assembleFreezeBundle(raw,{manifestId:'live-scratch',frozenAt:T(7)});
 assert.equal(bundle.documents.claims.some(c=>c.value==='lidA'&&c.filmId==='film:a'),true);
 assert.ok(bundle.documents[DOCUMENT_KEYS.diaryState]);
}

// ================= B package =================
const plan0=await planOf(await rawDiary());
assert.equal(plan0.accounting.input,plan0.accounting.imported+plan0.accounting.duplicate+plan0.accounting.excluded+plan0.accounting.pending);
assert.equal(plan0.viewings.length,3,'attributed viewings, including the same-day collapsed entry');
assert.equal(plan0.viewings.find(v=>v.viewingKey==='day:lidA|2026-11-03').viewings,2,'repeats are preserved');
assert.equal(plan0.pending.some(p=>p.key.endsWith('viewing:1099')&&p.reason==='unattributed'),true);
assert.equal(plan0.pending.some(p=>p.key.endsWith('viewing:1088')&&p.reason==='conflicting_claim'),true);
assert.equal(plan0.lookups.length,3);
assert.equal(plan0.lookups.find(l=>l.lid==='lidZ').filmId,null,'an unresolved lookup is imported without minting a Film');
assert.equal(plan0.refs.length,2);
assert.equal(plan0.control.droppedRefs,2);
assert.equal(plan0.control.pausedBy,'rate_limited');
assert.equal(plan0.cursor.resumePage,3);
assert.equal(plan0.notImported.facts,'stage_a');
await verifyPlan(plan0);
const pkg0=await buildImportPackage(plan0,{at:AT,manifestDigest:await manifestDigest(await freeze(await rawDiary()))});
assert.equal(pkg0.accounting.rows,plan0.accounting.imported);
assert.equal(pkg0.chunks.at(-1).kind,'cursor','the cursor is last');
assert.ok(pkg0.chunks.findIndex(c=>c.kind==='viewings')<pkg0.chunks.findIndex(c=>c.kind==='cursor'));
assert.ok(pkg0.chunks.every(c=>c.statements[0][0]===GUARD_SQL));
assert.ok(pkg0.chunks.filter(c=>c.kind!=='removal_control').every(c=>c.statements.slice(1).every(([sql])=>/^\s*INSERT\b/i.test(sql))));
assert.ok(pkg0.chunks.filter(c=>c.kind==='removal_control').every(c=>c.statements.slice(1).every(([sql])=>/^\s*UPDATE personal_removal_control\b/i.test(sql))));
assert.ok(pkg0.chunks.every(c=>c.statements.slice(1).every(([sql])=>!/ON CONFLICT/i.test(sql))));
await verifyPackage(pkg0,plan0);
const again=await buildImportPackage(plan0,{at:AT,manifestDigest:pkg0.manifestDigest});
assert.equal(again.packageDigest,pkg0.packageDigest);
await assert.rejects(buildImportPackage(plan0,{at:'nope'}),e=>e.code==='invalid_at');
await assert.rejects(buildImportPackage(plan0,{at:AT,chunkStatements:3}),e=>e.code==='invalid_chunk_size');
const tampered=JSON.parse(JSON.stringify(pkg0));
tampered.chunks[0].statements[1][0]='INSERT INTO personal_viewing (film_id) VALUES (?) ON CONFLICT(film_id) DO NOTHING';
await assert.rejects(verifyPackage(tampered,plan0),e=>e.code==='package_content_mismatch'||e.code==='chunk_digest_mismatch');
const swapped=JSON.parse(JSON.stringify(plan0));swapped.digest=hex('f');
await assert.rejects(verifyPlan(swapped),e=>e.code==='plan_digest_mismatch');
{
 const malformed=diaryDocs();
 malformed[DOCUMENT_KEYS.diaryHistory].entries['viewing:bad']={key:'viewing:bad'};
 const plan=await planOf(await rawDiary({docs:malformed}));
 assert.ok(plan.excluded.some(e=>e.reason==='malformed_viewing'));
}

const apply=async(db,pkg=pkg0,plan=plan0)=>{const run=await createImportRun(pkg,plan,{packageDigest:pkg.packageDigest});return run.runAll(db);};
const runFor=(pkg=pkg0,plan=plan0)=>createImportRun(pkg,plan,{packageDigest:pkg.packageDigest});

// ================= C scratch D1 =================
{
 const {file,db}=scratch();
 sql(file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('film:a','watched',1,'${T(1)}','letterboxd_diary','lb-lidA','${'a'.repeat(64)}',1,'${T(1)}');`);
 const factsBefore=countOf(file,'personal_fact');
 await apply(db);
 const v=await verifyImported(db,pkg0);
 assert.equal(v.complete,true,JSON.stringify(v));
 assert.equal(countOf(file,'personal_viewing'),3);
 assert.equal(countOf(file,'personal_removal_lookup'),3);
 assert.equal(countOf(file,'personal_removal_ref'),2);
 assert.equal(countOf(file,'personal_diary_cursor'),1);
 assert.equal(countOf(file,'personal_fact'),factsBefore,'G2 Stage B writes no fact row');
 assert.equal(one(file,"SELECT viewings FROM personal_viewing WHERE viewing_key='day:lidA|2026-11-03'").viewings,2);
 assert.equal(one(file,"SELECT film_id FROM personal_removal_lookup WHERE lid='lidZ'").film_id,null);
 assert.equal(one(file,'SELECT dropped_refs,paused_by,rev FROM personal_removal_control WHERE id=1').dropped_refs,2);
 assert.equal(one(file,'SELECT resume_page,window_recent FROM personal_diary_cursor WHERE id=1').resume_page,3);
 const replay=await (await runFor()).runAll(db);
 assert.ok(replay.every(r=>r.outcome==='already_applied'));
 assert.equal((await verifyImported(db,pkg0)).complete,true);
}
{ // Stage B open/flipped: the guard aborts every chunk
 const {file,db}=scratch();
 sql(file,"UPDATE personal_stage SET state='open',flip_generation=1 WHERE stage='B'");
 await assert.rejects((await runFor()).runChunk(db,0),e=>e.code==='chunk_failed'||e.code==='chunk_partial'||e.code==='chunk_conflict');
 assert.equal(countOf(file,'personal_viewing'),0,'the flipped-B guard writes nothing');
 assert.equal(one(file,'SELECT rev,updated_at FROM personal_removal_control WHERE id=1').updated_at,CONTROL_SEED.updated_at);
}
{ // Stage A not open: the guard aborts
 const {file,db}=scratch({stageA:false});
 await assert.rejects((await runFor()).runChunk(db,0),e=>e.code==='chunk_failed'||e.code==='chunk_partial'||e.code==='chunk_conflict');
 assert.equal(countOf(file,'personal_viewing'),0);
}
{ // partial: one planned row exists, the rest of the chunk are absent
 const {db}=scratch();
 const no=pkg0.chunks.findIndex(c=>c.items.length>=2);
 assert.ok(no>=0,'a multi-row chunk exists to prove partial');
 const chunk=pkg0.chunks[no];
 const run=await runFor();
 for(let i=0;i<no;i++)await run.runChunk(db,i);
 const [statement,params]=chunk.statements[1];
 await db.batch([db.prepare(statement).bind(...params)]);
 assert.equal((await classifyChunk(db,chunk)).state,'partial');
 await assert.rejects(run.runChunk(db,no),e=>e.code==='chunk_partial');
}
{ // lost reply: the batch commits but the caller sees an error -> classified by readback
 const {file,db}=scratch();
 const isWrite=list=>list.some(item=>!/^\s*SELECT/i.test(item.text));
 const flaky={prepare:s=>db.prepare(s),batch:async list=>{const out=await db.batch(list);if(isWrite(list)&&list.length===pkg0.chunks[0].statements.length&&flaky.armed){flaky.armed=false;throw new Error('network: reply lost');}return out;},armed:true};
 const run=await runFor();
 const result=await run.runChunk(flaky,0);
 assert.equal(result.outcome,'applied_after_error');
 assert.ok(countOf(file,pkg0.chunks[0].items[0].table)>0);
}
{ // a later chunk applied behind an absent prefix refuses before any write
 const {file,db}=scratch();
 const last=pkg0.chunks.length-1;
 await db.batch(pkg0.chunks[last].statements.map(([q,params])=>db.prepare(q).bind(...params)));
 const before=countOf(file,'personal_diary_cursor');
 await assert.rejects((await runFor()).resume(db),e=>e.code==='out_of_order'||e.code==='chunk_failed');
 assert.equal(countOf(file,'personal_viewing'),0);
 assert.equal(countOf(file,'personal_diary_cursor'),before);
}
{ // missing Film on a planned film_id
 const {db}=scratch({films:['film:a']});
 await assert.rejects((await runFor()).resume(db),e=>e.code==='film_missing');
}
{ // resume after a stop
 const {db}=scratch();
 const run=await runFor();
 const k=Math.min(2,pkg0.chunks.length);
 for(let no=0;no<k;no++)await run.runChunk(db,no);
 assert.equal((await verifyImported(db,pkg0)).complete,false);
 const receipts=await run.resume(db);
 assert.equal(receipts.filter(r=>r.outcome==='already_applied').length,k);
 assert.equal((await verifyImported(db,pkg0)).complete,true);
}

// ================= D delta =================
{
 const same=await planDiaryDelta(plan0,await planOf(await rawDiary(),'freeze-906b'));
 assert.equal(same.safeForCatchUp,true);
 assert.deepEqual(same.blockers,[]);
 const next=async(mutate,id='freeze-906c')=>{const docs=diaryDocs();mutate(docs);return planOf(await rawDiary({docs}),id);};
 const added=await next(docs=>{docs[DOCUMENT_KEYS.diaryHistory].entries['viewing:1003']=viewing({key:'viewing:1003',viewingId:'1003',watchedDate:'2026-11-07'});});
 const d1=await planDiaryDelta(plan0,added);
 assert.equal(d1.safeForCatchUp,true);
 assert.ok(d1.detail.viewings.added.some(k=>k.endsWith('|viewing:1003')));
 const drop=JSON.parse(JSON.stringify(plan0));drop.viewings=[];{const {digest:_,...r}=drop;drop.digest=await sectionDigest(r);}
 const gone=await planDiaryDelta(plan0,drop);
 assert.equal(gone.safeForCatchUp,false);
 assert.ok(gone.blockers.some(b=>b.table==='viewings'&&b.reason==='removed_since_baseline'));
 const dropLookup=await next(docs=>{delete docs[DOCUMENT_KEYS.removalQueue].films.lidA;});
 const dLookup=await planDiaryDelta(plan0,dropLookup);
 assert.equal(dLookup.safeForCatchUp,true,JSON.stringify(dLookup.blockers));
 assert.ok(dLookup.detail.lookups.removed.includes('lidA'));
 assert.ok(dLookup.detail.refs.removed.some(k=>k.startsWith('lidA|')));
 assert.ok(!dLookup.blockers.some(b=>b.table==='lookups'||b.table==='refs'));
 const promotedDocs=diaryDocs();
 promotedDocs[DOCUMENT_KEYS.diaryHistory].entries['viewing:1099'].identity={type:'letterboxd_lid',value:'lidA'};
 const claimsPlus=[...CLAIMS];
 const promoted=await planOf(await rawDiary({docs:promotedDocs,claims:claimsPlus}),'freeze-906-promote');
 const dPromo=await planDiaryDelta(plan0,promoted);
 assert.equal(dPromo.safeForCatchUp,true,JSON.stringify(dPromo.blockers));
 assert.ok(dPromo.detail.pending.promoted.some(k=>k.includes('viewing:1099')));
}

// ================= E CLI and dormancy =================
{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air-906-'));
 const run=(script,args)=>spawnSync(process.execPath,[script,...args],{encoding:'utf8',cwd:process.cwd()});
 try{
  const printed=run('scripts/personal-diary-freeze.mjs',['--print-reads']);
  assert.equal(printed.status,0,printed.stderr);
  const reads=JSON.parse(printed.stdout);
  assert.equal(reads.readOnly,true);assert.equal(reads.liveExecution,false);
  const raw=await repin(await rawDiary());
  const rawFile=path.join(dir,'raw.json');
  fs.writeFileSync(rawFile,JSON.stringify(raw));
  const frozen=run('scripts/personal-diary-freeze.mjs',[rawFile,'--id','cli-906','--at',T(7)]);
  assert.equal(frozen.status,0,frozen.stderr);
  const bundleFile=path.join(dir,'bundle.json');
  fs.writeFileSync(bundleFile,frozen.stdout);
  const built=run('scripts/personal-diary-package.mjs',[bundleFile,'--at',AT]);
  assert.equal(built.status,0,built.stderr);
  const cliPkg=JSON.parse(built.stdout);
  const cliPlan=await planDiaryBaseline(JSON.parse(frozen.stdout));
  await verifyPackage(cliPkg,cliPlan);
  assert.equal(run('scripts/personal-diary-package.mjs',[bundleFile]).status,2);
  assert.equal(run('scripts/personal-diary-freeze.mjs',[]).status,2);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
 const importers=fs.readdirSync('src').filter(f=>f.endsWith('.js')&&!f.startsWith('personal-diary-')&&/personal-diary-(import|freeze)/.test(fs.readFileSync('src/'+f,'utf8')));
 assert.deepEqual(importers,[]);
 assert.ok(!/personal-diary-(import|freeze)/.test(fs.readFileSync('build.mjs','utf8')));
 assert.ok(!/personal-diary-package|personal-diary-freeze/.test(fs.readFileSync('src/worker.js','utf8')));
}
console.log('personal-diary-import: ok');
