import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-911 (ADR 0246 G2, Stage C): freeze assembler, create-only import package, chunk runner and delta planner.
// Synthetic data only; every database is a scratch SQLite built from the REAL migration chain plus the Personal schema
// (tests/personal-control-support.mjs).
//  A freeze: read-only statements, assembly, stability and consistency refusals
//  B package: plan verification, accounting, determinism, bounds, tamper evidence
//  C scratch D1: apply, replay, stage-C guard, partial/conflict, lost reply, dormant reader
//  D delta: concurrent legacy updates, removals
//  E CLI and dormancy
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {sectionDigest} from '../src/personal-baseline.js';
import {FREEZE_READS,isReadOnlyStatement,assembleFreezeBundle,collectFreezeRaw,rowSetDigest,manifestDigest,DOCUMENT_KEYS,IMPORT_PREFIX} from '../src/personal-control-freeze.js';
import {planControlBaseline,buildImportPackage,verifyPackage,verifyPlan,classifyChunk,createImportRun,verifyImported,planControlDelta,GUARD_SQL} from '../src/personal-control-import.js';
import {openImportChunk,readImportChunk,validateDocumentsManifest} from '../src/personal-control.js';
import {world,markerSql,sql,rows} from './personal-control-support.mjs';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const AT='2026-12-20T18:00:00.000Z';
const hex=ch=>ch.repeat(64);
const SHA=hex('a');
const replayItems=[{lid:'eee',facts:{rating:4,watched:true},effectiveOn:{}}];
const HASH=createHash('sha256').update(JSON.stringify([{lid:'eee',tmdb:null,facts:{rating:4,watched:true},effectiveOn:{}}])).digest('hex');
const OBS_R=hex('c');
const OBS_W=hex('d');
const HASH_OPEN=hex('e');
const ratedKey=`letterboxd/imports/${SHA}/rated-candidates.json`;
const intentKey=`letterboxd/imports/${SHA}/chunks/0.intent.json`;
const receiptKey=`letterboxd/imports/${SHA}/chunks/0.receipt.json`;
const openIntentKey=`letterboxd/imports/${SHA}/chunks/1.intent.json`;
const candidatesKey=`letterboxd/imports/${SHA}/chunks/2.candidates.json`;
const registryKey='letterboxd/imports/registry.json';

const docRows=(key,value,etag='e1',size=4000)=>{const body=JSON.stringify(value);const out=[];for(let i=0,p=0;i<Math.max(body.length,1);i+=size,p++)out.push({key,part:p,body:body.slice(i,i+size),etag});return out;};

function controlDocs(){
 const origin={archiveSha256:SHA,generatedAt:T(1),generatedAtSource:'archive_name'};
 const intent={schemaVersion:1,archiveSha256:SHA,chunk:0,itemsHash:HASH,origin,films:['eee'],openedAt:T(1)};
 const receipt={schemaVersion:1,archiveSha256:SHA,chunk:0,itemsHash:HASH,origin,committedAt:T(2),films:1,conflicts:0,
  entries:[{lid:'eee',factKey:'lb-eee',conflict:false,filmId:'film:e',observations:[{fact:'rating',observationId:OBS_R},{fact:'watched',observationId:OBS_W}],outcomes:[{fact:'rating',outcome:'new'},{fact:'watched',outcome:'new'}]}]};
 const keys=[{key:ratedKey},{key:intentKey},{key:receiptKey},{key:candidatesKey}];
 const manifest={schemaVersion:1,complete:true,count:keys.length,keys,inventorySha256:'x'.repeat(64)};
 return {
  [DOCUMENT_KEYS.diaryIdentity]:{schemaVersion:1,films:{aaa:{reason:'checking',class:'not_now',slug:'film-aaa',attempts:0,streak:0,queuedAt:T(1),nextAttemptAt:T(1),lastAttemptAt:null,reservation:{checkId:'chk-hold',until:T(2),route:'ratings_diary'}}},
   backlog:{bbb:{slug:'film-bbb',queuedAt:T(1),attempts:1}}},
  [ratedKey]:{schemaVersion:1,archiveSha256:SHA,generatedAt:T(1),revision:2,checkpoint:{cursor:'ccc',stopped:null},
   candidates:{ccc:{code:'ccc',state:'pending',rating:4,observedAt:T(1),name:'Cee',year:2020,historicalTmdb:'101'},
    ddd:{code:'ddd',state:'admitting',rating:3.5,observedAt:T(1),name:'Dee',year:2019,historicalTmdb:'202',intendedTmdb:'202',sourceAttempts:2}}},
  [intentKey]:intent,
  [receiptKey]:receipt,
  [openIntentKey]:{schemaVersion:1,archiveSha256:SHA,chunk:1,itemsHash:HASH_OPEN,origin,films:['fff'],openedAt:T(3)},
  [candidatesKey]:{schemaVersion:1,archiveSha256:SHA,chunk:2,kind:'candidates',codes:['ccc']},
  [DOCUMENT_KEYS.migration]:{schemaVersion:1,dead:true},
  [DOCUMENT_KEYS.documentsManifest]:manifest,
  [DOCUMENT_KEYS.executor]:{schemaVersion:1,mode:'external',target:null,epoch:0,drain:null},
  [DOCUMENT_KEYS.orchestration]:{schemaVersion:1,runKey:null,series:0,instanceId:null,epoch:null,phase:'idle',runId:null,checkpoint:null,budget:{consecutive:0,total:0},cooldownUntil:null,quarantine:null,failure:null,lastDurableProgressAt:null,nextWakeAt:null,lastStep:null,doneAt:null,updatedAt:T(1)},
  [DOCUMENT_KEYS.run]:{schemaVersion:1,runId:'run-1',trigger:'cron',state:'finished',phase:'diary',epoch:0,lease:{step:null,expiresAt:null},diaryPagesRead:3,startedAt:T(1),finishedAt:T(2)},
 };
}
async function rawControl({generation=7,docs=controlDocs()}={}){
 const documents=Object.entries(docs).flatMap(([k,v])=>docRows(k,v,'r-'+k.slice(-12),80));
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
const freeze=async(raw,id='freeze-911')=>assembleFreezeBundle(await repin(raw),{manifestId:id,frozenAt:T(7)});
async function planOf(raw,id){return planControlBaseline(await freeze(raw,id));}

const FILMS=['film:a','film:e'];
const scratch=(opts={})=>{const w=world({films:FILMS,stageA:false,stageC:false,...opts});return {...w,db:w.env.DB};};
const countOf=(file,table)=>rows(file,`SELECT COUNT(*) AS n FROM ${table}`)[0].n;
const TABLES=['personal_rated_archive','personal_rated_candidate','personal_import_intent','personal_import_chunk_item','personal_import_chunk_item_fact','personal_import_receipt','personal_diary_identity','personal_diary_backlog','personal_documents_manifest','personal_documents_manifest_key','personal_executor','personal_orchestration','personal_sync_run'];
const literal=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const loadDocs=(file,raw)=>{
 const stamp='2026-12-06T09:00:00.000Z';
 const out=[];
 for(const d of raw.documents)out.push(`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${literal(d.key)},${d.part},${literal(d.body)},${literal(d.etag)},'${stamp}');`);
 sql(file,out.join('\n'));
};
const marked=db=>({prepare:q=>db.prepare(q),batch:list=>db.batch(list)});
const isWrite=list=>list.some(s=>/INSERT|UPDATE|DELETE/i.test(s.text||s.statement||s.sql||''));

// ================= A freeze =================
{
 for(const [name,[statement]] of Object.entries(FREEZE_READS).map(([n,f])=>[n,[f()[0]]]))assert.ok(isReadOnlyStatement(statement),'freeze read '+name+' is a SELECT');
 assert.ok(!isReadOnlyStatement('UPDATE x SET y=1'));
 const [pageSql,pageParams]=FREEZE_READS.documentsPage({key:IMPORT_PREFIX+'x',part:3});
 assert.ok(/ORDER BY key,part LIMIT \?$/.test(pageSql)&&pageParams.includes(IMPORT_PREFIX+'x')&&pageParams.includes(3));

 const raw=await rawControl();
 const bundle=await freeze(raw);
 assert.equal(bundle.manifest.complete,true);
 assert.equal(bundle.manifest.freeze.authority.ratings.generation,7);
 assert.ok(bundle.documents[DOCUMENT_KEYS.diaryIdentity].films.aaa);
 assert.equal(await manifestDigest(bundle),await sectionDigest(bundle.manifest));
 const shuffled={...raw,documents:[...raw.documents].reverse()};
 const again=await freeze(shuffled);
 assert.equal(await manifestDigest(again),await manifestDigest(bundle));
 const plan=await planControlBaseline(bundle);
 assert.equal(plan.manifestId,'freeze-911');
 assert.equal(plan.accounting.input,plan.accounting.imported+plan.accounting.duplicate+plan.accounting.excluded+plan.accounting.pending);
 assert.equal(plan.diaryIdentity.length,1);
 assert.equal(plan.diaryBacklog.length,1);
 assert.equal(plan.archives.length,1);
 assert.equal(plan.candidates.length,2);
 assert.equal(plan.intents.length,1);
 assert.equal(plan.items.length,1);
 assert.equal(plan.itemFacts.length,2);
 assert.equal(plan.receipts.length,1);
 assert.equal(plan.pending.some(p=>p.reason==='unsealed_intent'),true);
 assert.equal(plan.excluded.some(e=>e.reason==='migration_json_no_table'),true);
 assert.equal(plan.excluded.some(e=>e.reason==='candidates_json_no_table'),true);
 const freezeKeys=Object.keys(bundle.documents);
 for(const key of freezeKeys){
  const classified=plan.excluded.some(e=>e.key===key||e.key.startsWith(key+'#'))||plan.pending.some(p=>p.key===key)
   ||key===DOCUMENT_KEYS.diaryIdentity||key===DOCUMENT_KEYS.documentsManifest||key===DOCUMENT_KEYS.executor
   ||key===DOCUMENT_KEYS.orchestration||key===DOCUMENT_KEYS.run||key===ratedKey||key===intentKey||key===receiptKey;
  assert.ok(classified,'freeze key accounted: '+key);
 }
 assert.equal(plan.runs[0].phase,'done','finished run with phase diary is stored as phase done');
 assert.equal(plan.executor.mode,'external');
 assert.ok(plan.manifest);

 const strict=(mutate,code,label)=>(async()=>{const r=await repin(await rawControl());await mutate(r);await assert.rejects(assembleFreezeBundle(r,{manifestId:'x',frozenAt:T(7)}),e=>e.code===code,label||code);})();
 await strict(r=>{r.pins.after.ratings={...r.pins.after.ratings,generation:8};},'freeze_unstable','ratings generation moved');
 await strict(r=>{r.pins.after=undefined;},'freeze_unstable','after pin missing');
 await strict(r=>{r.pins.before.ratings={mode:'r2',cutover:'open',generation:7};r.pins.after.ratings={mode:'r2',cutover:'open',generation:7};},'freeze_unstable','ratings authority not d1/open');
 await strict(r=>{r.pins.before.stageC={stage:'C',state:'open',generation:1,flip_generation:1};r.pins.after.stageC=r.pins.before.stageC;},'freeze_unstable','Stage C already flipped');
 await strict(r=>{r.pins.before.inventory.documents.parts+=1;r.pins.after.inventory.documents.parts+=1;},'freeze_incomplete','a document part was dropped');
 await strict(r=>{r.documents=r.documents.filter(d=>d.key!==DOCUMENT_KEYS.diaryIdentity);},'freeze_incomplete','a whole document omitted');
 await strict(r=>{r.documents.find(x=>x.key===DOCUMENT_KEYS.executor).body='{not json';const bytes=r.documents.reduce((n,d)=>n+Buffer.byteLength(d.body),0);r.pins.before.inventory.documents.bytes=bytes;r.pins.after.inventory.documents.bytes=bytes;},'freeze_inconsistent','unparsable document');
 await assert.rejects(assembleFreezeBundle(raw,{manifestId:'',frozenAt:T(7)}),e=>e.code==='invalid_manifest_id');
}

{
 const {file,db}=scratch();
 const raw=await rawControl();
 loadDocs(file,raw);
 const collected=await collectFreezeRaw(db,{pageSize:2});
 const bundle=await assembleFreezeBundle(collected,{manifestId:'live-911',frozenAt:T(7)});
 assert.equal(bundle.manifest.complete,true);
 const plan=await planControlBaseline(bundle);
 assert.equal(plan.diaryIdentity[0].lid,'aaa');
 assert.equal(plan.diaryIdentity[0].reservationCheckId,'chk-hold');
}

// ================= B package =================
const plan0=await planOf(await rawControl());
const pkg0=await buildImportPackage(plan0,{at:AT});
{
 await verifyPlan(plan0);
 await verifyPackage(pkg0,plan0);
 assert.equal(pkg0.createOnly,true);
 assert.equal(pkg0.liveExecution,false);
 assert.equal(pkg0.accounting.rows,plan0.accounting.imported);
 assert.ok(pkg0.chunks.every(c=>c.statements[0][0]===GUARD_SQL));
 assert.ok(pkg0.chunks.every(c=>c.statements.every(([sql])=>/^\s*INSERT\b/i.test(sql))));
 assert.ok(pkg0.chunks.every(c=>c.statements.slice(1).every(([sql])=>!/ON CONFLICT/i.test(sql))));
 const again=await buildImportPackage(plan0,{at:AT});
 assert.equal(again.packageDigest,pkg0.packageDigest);
 const otherAt=await buildImportPackage(plan0,{at:'2026-12-20T19:00:00.000Z'});
 assert.notEqual(otherAt.packageDigest,pkg0.packageDigest);
 await assert.rejects(buildImportPackage(plan0,{at:'nope'}),e=>e.code==='invalid_at');
 await assert.rejects(buildImportPackage(plan0,{at:AT,chunkStatements:3}),e=>e.code==='invalid_chunk_size');
 const tampered=JSON.parse(JSON.stringify(pkg0));
 tampered.chunks[0].statements[1][0]='INSERT INTO personal_diary_identity (lid) VALUES (?) ON CONFLICT(lid) DO NOTHING';
 await assert.rejects(verifyPackage(tampered,plan0),e=>e.code==='package_content_mismatch'||e.code==='chunk_digest_mismatch');
 const swapped=JSON.parse(JSON.stringify(plan0));swapped.digest=hex('f');
 await assert.rejects(verifyPlan(swapped),e=>e.code==='plan_digest_mismatch');
}

const apply=async(db,pkg=pkg0,plan=plan0)=>{const run=await createImportRun(pkg,plan,{packageDigest:pkg.packageDigest});return run.runAll(db);};
const runFor=(pkg=pkg0,plan=plan0)=>createImportRun(pkg,plan,{packageDigest:pkg.packageDigest});

// ================= C scratch D1 =================
{
 const {file,db}=scratch();
 await apply(db);
 const v=await verifyImported(db,pkg0);
 assert.equal(v.complete,true,JSON.stringify(v.bad));
 assert.equal(countOf(file,'personal_diary_identity'),1);
 assert.equal(countOf(file,'personal_diary_backlog'),1);
 assert.equal(countOf(file,'personal_rated_archive'),1);
 assert.equal(countOf(file,'personal_rated_candidate'),2);
 assert.equal(countOf(file,'personal_import_intent'),1);
 assert.equal(countOf(file,'personal_import_chunk_item'),1);
 assert.equal(countOf(file,'personal_import_chunk_item_fact'),2);
 assert.equal(countOf(file,'personal_import_receipt'),1);
 assert.equal(countOf(file,'personal_sync_run'),1);
 assert.equal(rows(file,"SELECT phase,state FROM personal_sync_run")[0].phase,'done');
 assert.equal(rows(file,"SELECT reservation_check_id FROM personal_diary_identity WHERE lid='aaa'")[0].reservation_check_id,'chk-hold');
 const replay=await (await runFor()).runAll(db);
 assert.ok(replay.every(r=>r.outcome==='already_applied'));
 assert.equal((await verifyImported(db,pkg0)).complete,true);
}
{ // Stage C open/flipped: the guard aborts every chunk
 const {file,db}=scratch();
 sql(file,markerSql('C',{state:'open',generation:1,flip:1}));
 await assert.rejects((await runFor()).runChunk(db,0),e=>e.code==='chunk_failed'||e.code==='chunk_partial'||e.code==='chunk_conflict');
 assert.equal(TABLES.reduce((n,t)=>n+countOf(file,t),0),0,'the flipped-C guard writes nothing');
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
 const m=marked(db);const flaky={prepare:m.prepare,batch:async list=>{const out=await db.batch(list);if(isWrite(list)&&list.length===pkg0.chunks[0].statements.length&&flaky.armed){flaky.armed=false;throw new Error('network: reply lost');}return out;},armed:true};
 const run=await runFor();
 const result=await run.runChunk(flaky,0);
 assert.equal(result.outcome,'applied_after_error');
 assert.ok(countOf(file,pkg0.chunks[0].items[0].table)>0);
}
{ // a later chunk applied behind an absent prefix refuses before any write
 const {file,db}=scratch();
 const last=pkg0.chunks.length-1;
 await db.batch(pkg0.chunks[last].statements.map(([q,params])=>db.prepare(q).bind(...params)));
 const before=TABLES.reduce((n,t)=>n+countOf(file,t),0);
 await assert.rejects((await runFor()).resume(db),e=>e.code==='out_of_order');
 assert.equal(TABLES.reduce((n,t)=>n+countOf(file,t),0),before);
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
{ // I5b sealed envelope: G2-imported rows round-trip openImportChunk / readImportChunk / validateDocumentsManifest
 const {file,db,env}=scratch();
 await apply(db);
 sql(file,markerSql('C',{state:'open',generation:1,flip:1}));
 const sealed=await openImportChunk(env,{archiveSha:SHA,chunk:0,originGeneratedAt:T(1),originGeneratedSource:'archive_name',items:replayItems,now:()=>AT});
 assert.equal(sealed.outcome,'sealed');
 const read=await readImportChunk(env,SHA,0);
 assert.ok(read.receipt);
 assert.equal(read.intent.items_hash,HASH);
 assert.equal(read.items[0].lid,'eee');
 const man=await validateDocumentsManifest(env);
 assert.ok(man.count>=1);
 await assert.rejects(openImportChunk(env,{archiveSha:SHA,chunk:0,originGeneratedAt:T(1),originGeneratedSource:'archive_name',items:[{lid:'eee',tmdb:'999',facts:{rating:4,watched:true},effectiveOn:{}}],now:()=>AT}),e=>e.code==='chunk_conflict');
}

// ================= D delta =================
{
 const same=await planControlDelta(plan0,await planOf(await rawControl(),'freeze-911b'));
 assert.equal(same.safeForCatchUp,true);
 assert.deepEqual(same.blockers,[]);
 const next=async(mutate,id='freeze-911c')=>{const r=await rawControl();const docs=controlDocs();mutate(docs);r.documents=Object.entries(docs).flatMap(([k,v])=>docRows(k,v,'r2-'+k.slice(-12),80));return planOf(r,id);};
 const added=await next(docs=>{docs[DOCUMENT_KEYS.diaryIdentity].films.zzz={reason:'deferred',class:'not_now',slug:'zzz',attempts:0,streak:0,queuedAt:T(9),nextAttemptAt:T(9)};});
 const d1=await planControlDelta(plan0,added);
 assert.equal(d1.safeForCatchUp,true);
 assert.deepEqual(d1.detail.diaryIdentity.added,['zzz']);
 const drop=JSON.parse(JSON.stringify(plan0));drop.diaryIdentity=[];{const {digest:_,...r}=drop;drop.digest=await sectionDigest(r);}
 const gone=await planControlDelta(plan0,drop);
 assert.equal(gone.safeForCatchUp,false);
 assert.ok(gone.blockers.some(b=>b.table==='diaryIdentity'&&b.reason==='removed_since_baseline'));
 const vanishedPending=await next(docs=>{delete docs[openIntentKey];},'freeze-911-pending');
 const dPending=await planControlDelta(plan0,vanishedPending);
 assert.equal(dPending.safeForCatchUp,false);
 assert.ok(dPending.blockers.some(b=>b.table==='pending'&&b.reason==='removed_since_baseline'));
 const sealedPending=await next(docs=>{
  docs[`letterboxd/imports/${SHA}/chunks/1.receipt.json`]={schemaVersion:1,archiveSha256:SHA,chunk:1,itemsHash:HASH_OPEN,origin:{archiveSha256:SHA,generatedAt:T(1),generatedAtSource:'archive_name'},committedAt:T(4),films:1,conflicts:0,
   entries:[{lid:'fff',factKey:'lb-fff',conflict:false,filmId:null,observations:[],outcomes:[]}]};
 },'freeze-911-promote');
 const dPromo=await planControlDelta(plan0,sealedPending);
 assert.equal(dPromo.safeForCatchUp,true,JSON.stringify(dPromo.blockers));
 assert.ok(dPromo.detail.pending.promoted.some(k=>k.includes('chunks/1.intent.json')));
 assert.deepEqual(dPromo.detail.pending.removed,[]);
 assert.ok(dPromo.detail.intents.added.some(k=>k.endsWith('|1')));
 const registry=await next(docs=>{docs[registryKey]={schemaVersion:1,archives:{}};},'freeze-911-registry');
 assert.equal(registry.excluded.some(e=>e.key===registryKey&&e.reason==='unclassified_control_document'),true);
 const lids=await next(docs=>{docs[intentKey].films=['zzz'];},'freeze-911-lids');
 assert.equal(lids.intents.length,0);
 assert.ok(lids.excluded.some(e=>e.reason==='intent_receipt_lid_mismatch'));
}

// ================= E CLI and dormancy =================
{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air-911-'));
 const run=(script,args)=>spawnSync(process.execPath,[script,...args],{encoding:'utf8',cwd:process.cwd()});
 try{
  const printed=run('scripts/personal-control-freeze.mjs',['--print-reads']);
  assert.equal(printed.status,0,printed.stderr);
  const reads=JSON.parse(printed.stdout);
  assert.equal(reads.readOnly,true);assert.equal(reads.liveExecution,false);
  const raw=await repin(await rawControl());
  const rawFile=path.join(dir,'raw.json');
  fs.writeFileSync(rawFile,JSON.stringify(raw));
  const frozen=run('scripts/personal-control-freeze.mjs',[rawFile,'--id','cli-911','--at',T(7)]);
  assert.equal(frozen.status,0,frozen.stderr);
  const bundleFile=path.join(dir,'bundle.json');
  fs.writeFileSync(bundleFile,frozen.stdout);
  const built=run('scripts/personal-control-package.mjs',[bundleFile,'--at',AT]);
  assert.equal(built.status,0,built.stderr);
  const cliPkg=JSON.parse(built.stdout);
  const cliPlan=await planControlBaseline(JSON.parse(frozen.stdout));
  await verifyPackage(cliPkg,cliPlan);
  assert.equal(run('scripts/personal-control-package.mjs',[bundleFile]).status,2);
  assert.equal(run('scripts/personal-control-freeze.mjs',[]).status,2);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
 const importers=fs.readdirSync('src').filter(f=>f.endsWith('.js')&&!f.startsWith('personal-control-')&&/personal-control-(import|freeze)/.test(fs.readFileSync('src/'+f,'utf8')));
 assert.deepEqual(importers,[]);
 assert.ok(!/personal-control-(import|freeze)/.test(fs.readFileSync('build.mjs','utf8')));
 assert.ok(!/personal-control-package|personal-control-freeze/.test(fs.readFileSync('src/worker.js','utf8')));
}
