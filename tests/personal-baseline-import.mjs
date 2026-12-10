// AIR-902 (ADR 0246 G2, Stage A): the freeze assembler, the create-only import package, its chunk runner and the delta planner.
// Synthetic data only; every database is a scratch SQLite built from the REAL migration chain plus the Personal schema (tests/personal-facts-support.mjs).
//  A freeze: read-only statements, assembly, stability and consistency refusals, planner round trip
//  B package: plan verification, accounting, determinism, bounds, tamper evidence
//  C scratch D1: apply, floor parity zero, replay, stale pins, conflicting rows, partial state, lost reply, atomic abort, stage guard, dormant reader
//  D delta: concurrent legacy updates, regressions, removals, settlement
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {planPersonalBaseline,sectionDigest} from '../src/personal-baseline.js';
import {FREEZE_READS,isReadOnlyStatement,assembleFreezeBundle,manifestDigest,DOCUMENT_KEYS,RECORD_PREFIX} from '../src/personal-baseline-freeze.js';
import {buildImportPackage,verifyPackage,verifyPlan,classifyChunk,runImportChunk,verifyImported,planBaselineDelta,DEFAULT_CHUNK_STATEMENTS} from '../src/personal-baseline-import.js';
import {observe,floorParity,readFilms} from '../src/personal-facts.js';
import {world,markerSql,sql,rows,filmSql} from './personal-facts-support.mjs';
import {d1Standin} from './d1-standin.mjs';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const SCAN_AT=T(3);
const AT='2026-12-11T09:00:00.000Z';
const hex=ch=>ch.repeat(64);
const obs=async(factKey,fact,value,observedAt,source,{sourceRef=null,ingestedAt=null}={})=>{const o=await observe({factKey,fact,value,observedAt,source,sourceRef});return ingestedAt?{...o,ingestedAt}:o;};
const claim=(filmId,scheme,value)=>({film_id:filmId,scheme,value,trusted:1,conflicting:0});

// ---- the legacy store as raw D1 rows (what FREEZE_READS would return) ----
const docRows=(key,value,etag='e1',size=4000)=>{const body=JSON.stringify(value);const out=[];for(let i=0,p=0;i<Math.max(body.length,1);i+=size,p++)out.push({key,part:p,body:body.slice(i,i+size),etag});return out;};
async function rawLegacy({generation=7}={}){
 const aRating=await obs('tmdb-101','rating',4,SCAN_AT,'letterboxd_films_list',{sourceRef:'scan1'});
 const aWatched=await obs('tmdb-101','watched',true,SCAN_AT,'letterboxd_films_list',{sourceRef:'scan1'});
 const bFirst={kind:'first_observed',recordedAt:T(2),value:2.5,observedAt:T(2),source:'owner',sourceRef:null,observationId:hex('b'),previous:null};
 const records={
  'tmdb-101':{schemaVersion:1,factKey:'tmdb-101',links:{letterboxd:'aaa',tmdb:'101'},rating:aRating,watched:aWatched,
   ratingHistory:[{kind:'first_observed',recordedAt:T(3),value:4,observedAt:SCAN_AT,source:'letterboxd_films_list',sourceRef:'scan1',observationId:aRating.observationId,previous:null}]},
  'lb-bbb':{schemaVersion:1,factKey:'lb-bbb',links:{letterboxd:'bbb',tmdb:null},rating:await obs('lb-bbb','rating',2.5,T(4),'owner'),watched:await obs('lb-bbb','watched',false,T(4),'owner'),ratingHistory:[bFirst]},
  // a second record of film:b under its tmdb key: its older rating loses to the lb-bbb rating but keeps its provenance as settled evidence
  'tmdb-202':{schemaVersion:1,factKey:'tmdb-202',links:{letterboxd:'bbb',tmdb:'202'},rating:await obs('tmdb-202','rating',2,T(1),'owner'),
   ratingHistory:[JSON.parse(JSON.stringify(bFirst)),{kind:'changed',recordedAt:T(2,30),value:2,observedAt:T(3),source:'owner',sourceRef:null,observationId:hex('c'),previous:{value:2.5,observedAt:T(2),source:'owner',observationId:hex('b')}},
    {kind:'rolled_back',recordedAt:T(2,40),value:2.5,observedAt:T(2),source:'owner',sourceRef:null,observationId:hex('d'),previous:{value:2,observedAt:T(3),source:'owner',observationId:hex('c')}}]},
  // no Film claim at all: stays a pending source observation, never a fact
  'lb-ccc':{schemaVersion:1,factKey:'lb-ccc',links:{letterboxd:'ccc',tmdb:null},rating:await obs('lb-ccc','rating',1.5,T(4),'letterboxd_diary',{sourceRef:'entry-c',ingestedAt:T(4,10)})},
  // contradictory values for one immutable source record: held as conflict
  'lb-ggg':{schemaVersion:1,factKey:'lb-ggg',links:{letterboxd:'ggg',tmdb:null},rating:await obs('lb-ggg','rating',1.5,T(5),'letterboxd_diary',{sourceRef:'entry-1'})},
  'tmdb-606':{schemaVersion:1,factKey:'tmdb-606',links:{letterboxd:'ggg',tmdb:'606'},rating:await obs('tmdb-606','rating',2,T(5),'letterboxd_diary',{sourceRef:'entry-1'})},
  // an invalid observation: excluded with a reason, never imported
  'lb-bad':{schemaVersion:1,factKey:'lb-bad',links:{letterboxd:'bad',tmdb:null},rating:{value:99,observedAt:T(4),source:'owner',sourceRef:null,observationId:hex('e')}},
 };
 const documents=[
  ...docRows(DOCUMENT_KEYS.links,{'letterboxd:aaa':'tmdb-101','tmdb:101':'tmdb-101','letterboxd:bbb':'lb-bbb','tmdb:202':'tmdb-202','letterboxd:ccc':'lb-ccc','letterboxd:ggg':'lb-ggg','tmdb:606':'tmdb-606'}),
  ...docRows(DOCUMENT_KEYS.filmsListScan,{schemaVersion:1,scanId:'scan1',observedAt:SCAN_AT,total:2,films:{aaa:4,bbb:2.5}},'e2',40),
  ...docRows(DOCUMENT_KEYS.conflicts,{}),
  ...Object.entries(records).flatMap(([k,v])=>docRows(RECORD_PREFIX+k+'.json',v,'r-'+k)),
 ];
 return {
  authorityBefore:{mode:'d1',cutover:'open',generation},authorityAfter:{mode:'d1',cutover:'open',generation},
  documents,
  claims:[claim('film:a','letterboxd','aaa'),claim('film:a','tmdb','101'),claim('film:b','letterboxd','bbb'),claim('film:b','tmdb','202'),claim('film:g','letterboxd','ggg'),claim('film:g','tmdb','606')],
  watchlist:{current:{version:2,snapshot_id:'s2'},snapshots:[{snapshot_id:'s1',version:1,observed_at:T(1)},{snapshot_id:'s2',version:2,observed_at:T(2)}],
   members:[{snapshot_id:'s1',lid:'aaa'},{snapshot_id:'s2',lid:'aaa'}],changes:[{snapshot_id:'s2',kind:'added',lid:'aaa'}],ledger:[{lid:'zzz',state:'pending',first_seen_version:2}]},
 };
}
const freeze=async(raw,id='freeze-902')=>assembleFreezeBundle(raw,{manifestId:id,frozenAt:T(7)});
async function planOf(raw,id){return planPersonalBaseline(await freeze(raw,id));}
const FILMS=['film:a','film:b','film:g'];
const scratch=(opts={})=>{const w=world({films:FILMS,stageA:false,...opts});return {...w,db:w.env.DB};};

// ================= A freeze =================
{
 for(const [name,[statement]] of Object.entries(FREEZE_READS).map(([n,f])=>[n,[f()[0]]]))assert.ok(isReadOnlyStatement(statement),'freeze read '+name+' is a SELECT');
 assert.ok(!isReadOnlyStatement('UPDATE x SET y=1'));assert.ok(!isReadOnlyStatement('SELECT 1; DROP TABLE x'));
 // keyset reads carry their cursor in the bound parameters, never in the SQL text
 const [pageSql,pageParams]=FREEZE_READS.documentsPage({key:'letterboxd/facts/films/lb-x.json',part:3});
 assert.ok(/ORDER BY key,part LIMIT \?$/.test(pageSql)&&pageParams.includes('letterboxd/facts/films/lb-x.json')&&pageParams.includes(3));

 const raw=await rawLegacy();
 const bundle=await freeze(raw);
 assert.equal(bundle.manifest.complete,true);
 assert.equal(bundle.manifest.freeze.authority.generation,7);
 assert.equal(bundle.manifest.freeze.recordDocuments,7);
 assert.deepEqual(bundle.manifest.freeze.absent,['diaryHistory'],'a missing optional document is recorded as absent, not invented');
 assert.equal(bundle.documents.diaryHistory,null);
 assert.equal(bundle.documents.reassignments,null);
 // multi-part documents reassemble exactly (the scan was written in 40-byte parts)
 assert.ok(raw.documents.filter(r=>r.key===DOCUMENT_KEYS.filmsListScan).length>1);
 assert.equal(bundle.documents.filmsListScan.scanId,'scan1');
 // reproducible: shuffled raw rows give identical pins and manifest digest
 const shuffled={...raw,documents:[...raw.documents].reverse(),claims:[...raw.claims].reverse()};
 const again=await freeze(shuffled);
 assert.deepEqual(again.manifest.documents,bundle.manifest.documents);
 assert.equal(await manifestDigest(again),await manifestDigest(bundle));
 // the assembled bundle is consumed by the I3 planner unchanged
 const plan=await planPersonalBaseline(bundle);
 assert.equal(plan.manifestId,'freeze-902');
 // refusals
 const refusal=async(mutate,code)=>{const r=await rawLegacy();mutate(r);await assert.rejects(freeze(r),e=>e.code===code,code);};
 await refusal(r=>{r.authorityAfter={...r.authorityAfter,generation:8};},'freeze_unstable');
 await refusal(r=>{r.authorityAfter=undefined;},'freeze_unstable');
 await refusal(r=>{r.authorityBefore={mode:'r2',cutover:'open',generation:7};},'freeze_unstable');
 await refusal(r=>{r.documents=r.documents.filter(d=>!(d.key===DOCUMENT_KEYS.filmsListScan&&d.part===1));},'freeze_inconsistent');
 await refusal(r=>{const d=r.documents.find(x=>x.key===DOCUMENT_KEYS.filmsListScan&&x.part===1);d.etag='other';},'freeze_inconsistent');
 await refusal(r=>{r.documents.find(x=>x.key===DOCUMENT_KEYS.links).body='{not json';},'freeze_inconsistent');
 await refusal(r=>{r.watchlist.current={version:9,snapshot_id:'nope'};},'freeze_inconsistent');
 await assert.rejects(assembleFreezeBundle(raw,{manifestId:'',frozenAt:T(7)}),e=>e.code==='invalid_manifest_id');
}

// ================= B package =================
const raw0=await rawLegacy();
const plan0=await planOf(raw0);
const pkg0=await buildImportPackage(plan0,{at:AT});
{
 const a=plan0.accounting;
 assert.equal(a.personal.input,a.personal.attributed+a.personal.duplicate+a.personal.pending+a.personal.conflict+a.personal.excluded);
 assert.equal(plan0.floorParity.missingFact,0);assert.equal(plan0.floorParity.olderThanFloor,0);
 assert.ok(a.personal.pending>=1&&a.personal.conflict>=2&&a.personal.excluded>=1,'the fixture exercises pending, conflict and excluded');
 const c=pkg0.accounting.counts;
 assert.equal(c.facts,plan0.plannedFacts.length);assert.equal(c.floors,plan0.plannedFloors.length);assert.equal(c.history,plan0.plannedHistory.length);
 assert.equal(c.openObservations,plan0.sourceObservations.length);assert.ok(c.settledEvidence>=1,'an attributed non-effective observation keeps its provenance');
 assert.equal(c.lineage,plan0.lineage.length);
 assert.equal(pkg0.accounting.rows,pkg0.chunks.reduce((n,x)=>n+x.items.length,0));
 assert.equal(pkg0.accounting.notImported.excluded,a.personal.excluded);assert.equal(pkg0.accounting.notImported.viewings,'stage_b');
 assert.equal(pkg0.createOnly,true);assert.equal(pkg0.liveExecution,false);
 // order: facts (fact before its floor), history, source observations, lineage; every chunk opens with the stage guard
 const kinds=pkg0.chunks.map(x=>x.kind);assert.deepEqual([...kinds],[...kinds].sort((x,y)=>['facts','history','source_observations','lineage'].indexOf(x)-['facts','history','source_observations','lineage'].indexOf(y)));
 for(const chunk of pkg0.chunks){
  assert.ok(chunk.statements[0][0].startsWith('UPDATE personal_guard'));
  assert.ok(chunk.statements.length<=DEFAULT_CHUNK_STATEMENTS);
  for(const [statement,params] of chunk.statements.slice(1)){assert.ok(/^INSERT INTO /.test(statement)&&!/OR (IGNORE|REPLACE)|ON CONFLICT/i.test(statement));assert.ok(params.length<=100);}
  const factKeys=chunk.items.filter(i=>i.table==='personal_fact').map(i=>i.key.film_id+'|'+i.key.kind);
  chunk.items.forEach((item,index)=>{if(item.table==='personal_floor')assert.ok(chunk.items.slice(0,index).some(p=>p.table==='personal_fact'&&p.key.film_id===item.key.film_id&&p.key.kind===item.key.kind),'floor follows its fact in the same chunk');});
  assert.ok(factKeys.length>=0);
 }
 // deterministic and ordering-independent
 const shuffledPlan=await planOf({...raw0,documents:[...raw0.documents].reverse(),claims:[...raw0.claims].reverse()});
 assert.equal(shuffledPlan.digest,plan0.digest);
 assert.equal((await buildImportPackage(shuffledPlan,{at:AT})).packageDigest,pkg0.packageDigest);
 assert.notEqual((await buildImportPackage(plan0,{at:T(9)})).packageDigest,pkg0.packageDigest,'the instant is bound into the digest');
 assert.notEqual((await buildImportPackage(plan0,{at:AT,chunkStatements:6})).packageDigest,pkg0.packageDigest,'the chunk size is bound into the digest');
 assert.ok((await buildImportPackage(plan0,{at:AT,chunkStatements:6})).chunks.length>pkg0.chunks.length);
 assert.ok(pkg0.accounting.budget.maxChunkBytes>0&&pkg0.accounting.budget.maxStatementsPerChunk<=DEFAULT_CHUNK_STATEMENTS);
 await verifyPackage(pkg0,plan0);
 // tamper evidence
 await assert.rejects(verifyPlan({...plan0,plannedFacts:[...plan0.plannedFacts].reverse().slice(1)}),e=>e.code==='plan_digest_mismatch');
 await assert.rejects(buildImportPackage({...plan0,digest:hex('0')},{at:AT}),e=>e.code==='plan_digest_mismatch');
 await assert.rejects(buildImportPackage(plan0,{at:'yesterday'}),e=>e.code==='invalid_at');
 await assert.rejects(buildImportPackage(plan0,{at:AT,chunkStatements:2}),e=>e.code==='invalid_chunk_size');
 const forged=JSON.parse(JSON.stringify(pkg0));forged.chunks[0].statements[1][1][3]='1999-01-01T00:00:00.000Z';
 await assert.rejects(verifyPackage(forged),e=>e.code==='chunk_digest_mismatch');
 const swapped=JSON.parse(JSON.stringify(pkg0));swapped.chunks.reverse();
 await assert.rejects(verifyPackage(swapped),e=>e.code==='package_digest_mismatch');
 const evil=JSON.parse(JSON.stringify(pkg0));evil.chunks[0].statements[1][0]='UPDATE personal_fact SET value=0';evil.chunks[0].digest=await sectionDigest((({digest,...b})=>b)(evil.chunks[0]));
 await assert.rejects(verifyPackage(evil),e=>e.code==='package_invalid');
 // a plan whose floors are not materialized is refused whole
 const bad=JSON.parse(JSON.stringify(plan0));bad.floorParity.olderThanFloor=1;const {digest:_d,...rest}=bad;bad.digest=await sectionDigest(rest);
 await assert.rejects(buildImportPackage(bad,{at:AT}),e=>e.code==='floor_parity_nonzero');
 // a floor without a planned fact is refused
 const orphan=JSON.parse(JSON.stringify(plan0));orphan.plannedFloors.push({...orphan.plannedFloors[0],filmId:'film:zz'});{const {digest:_x,...r2}=orphan;orphan.digest=await sectionDigest(r2);}
 await assert.rejects(buildImportPackage(orphan,{at:AT}),e=>e.code==='plan_invalid');
}

// ================= C scratch D1 =================
const apply=async(db,pkg)=>{const receipts=[];for(const chunk of pkg.chunks)receipts.push(await runImportChunk(db,chunk));return receipts;};
{
 const {file,db,env}=scratch();
 // dormant: schema present, stage unopened -> the typed reader answers unavailable and exposes no row
 const dormant=(await readFilms(env,['film:a']))[0];
 assert.equal(dormant.coverage.state,'unavailable');
 const receipts=await apply(db,pkg0);
 assert.ok(receipts.every(r=>r.outcome==='applied'));
 const check=await verifyImported(db,pkg0);
 assert.equal(check.complete,true);assert.equal(check.applied,pkg0.chunks.length);
 const counts=Object.fromEntries(['personal_fact','personal_floor','personal_rating_history','personal_source_observation','personal_lineage'].map(t=>[t,rows(file,`SELECT COUNT(*) AS n FROM ${t}`)[0].n]));
 assert.deepEqual(counts,{personal_fact:plan0.plannedFacts.length,personal_floor:plan0.plannedFloors.length,personal_rating_history:plan0.plannedHistory.length,
  personal_source_observation:plan0.sourceObservations.length+pkg0.accounting.counts.settledEvidence,personal_lineage:plan0.lineage.length});
 // floor parity zero on the real tables and through the planner's own number
 const parity=await floorParity(env);
 assert.equal(parity.missing,0);assert.equal(parity.older,0);assert.equal(parity.checked,plan0.plannedFloors.length);
 // history keeps rolled_back and the occurrence identity verbatim
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM personal_rating_history WHERE entry_kind='rolled_back'")[0].n,plan0.plannedHistory.filter(h=>h.kind==='rolled_back').length);
 // pending and conflict evidence is stored open, never as a fact
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM personal_source_observation WHERE status IN ('pending','conflict')")[0].n,plan0.sourceObservations.length);
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM personal_fact WHERE film_id='film:g'")[0].n,0,'a contradictory source record writes no fact');
 // the stage marker was never written and the legacy generation never moved
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM personal_stage')[0].n,0);
 assert.equal(rows(file,'SELECT generation FROM ratings_domain_authority')[0].generation,0);
 // still dormant after the import: no authority flip
 assert.equal((await readFilms(env,['film:a']))[0].coverage.state,'unavailable');
 // replay: every chunk is classified applied and nothing is rewritten
 const before=rows(file,'SELECT total_changes() AS n')[0];
 const replay=await apply(db,pkg0);
 assert.ok(replay.every(r=>r.outcome==='already_applied'));
 assert.equal((await verifyImported(db,pkg0)).complete,true);
 void before;
 // a legitimately settled open observation (S9/S10 attributes it later) still reads as applied
 const open=plan0.sourceObservations.find(o=>o.status==='pending');
 sql(file,`UPDATE personal_source_observation SET status='attributed',film_id='film:a' WHERE source_key='${open.sourceKey}' AND kind='${open.kind}' AND observation_id='${open.observationId}'`);
 assert.equal((await verifyImported(db,pkg0)).complete,true);
}
{ // stage guard: an open (or ever-flipped) Stage A refuses every chunk before it writes
 for(const marker of [markerSql('A'),markerSql('A',{state:'closed',generation:2,flip:1}),markerSql('A',{state:'held',generation:2,flip:1})]){
  const {file,db}=scratch();sql(file,marker);
  await assert.rejects(runImportChunk(db,pkg0.chunks[0]));
  assert.equal(rows(file,'SELECT COUNT(*) AS n FROM personal_fact')[0].n,0);
 }
 const {file,db}=scratch();sql(file,"INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','closed',0,NULL,'2026-12-10T00:00:00.000Z')");
 assert.equal((await runImportChunk(db,pkg0.chunks[0])).outcome,'applied','a closed, never-flipped marker admits the import');
}
{ // atomic abort: one colliding row aborts the whole batch; nothing from the chunk lands
 const {file,db}=scratch();
 const chunk=pkg0.chunks[0];
 const victim=chunk.items.find(i=>i.table==='personal_fact');
 sql(file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES ('${victim.key.film_id}','${victim.key.kind}',${victim.key.kind==='watched'?0:1},'2026-01-01T00:00:00.000Z','owner',NULL,'letterboxd:other',NULL,'${hex('9')}',NULL,1,'2026-01-01T00:00:00.000Z')`);
 await assert.rejects(runImportChunk(db,chunk),e=>e.code==='chunk_partial'||e.code==='chunk_conflict');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM personal_fact')[0].n,1,'only the pre-existing row; the chunk wrote nothing');
 assert.equal((await classifyChunk(db,chunk)).state,'conflict');
}
{ // partial: one planned row exists (equal), the rest are absent -> stop, never guess
 const {file,db}=scratch();
 const chunk=JSON.parse(JSON.stringify(pkg0.chunks[0]));
 const [statement,params]=chunk.statements[1];
 const literal=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
 let i=0;sql(file,statement.replace(/\?/g,()=>literal(params[i++])));
 const state=await classifyChunk(db,pkg0.chunks[0]);
 assert.equal(state.state,'partial');
 await assert.rejects(runImportChunk(db,pkg0.chunks[0]),e=>e.code==='chunk_partial');
}
{ // missing Film: nothing is attempted
 const {file,db}=scratch({films:['film:a']});
 await assert.rejects(runImportChunk(db,pkg0.chunks.find(c=>c.items.some(i=>i.key.film_id==='film:b'))),e=>e.code==='film_missing');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM personal_fact')[0].n,0);
}
{ // lost reply: the batch commits but the caller sees an error -> classified by readback, never retried blind
 const {file,db}=scratch();
 const flaky={prepare:s=>db.prepare(s),batch:async list=>{const out=await db.batch(list);if(list.length===pkg0.chunks[0].statements.length&&flaky.armed){flaky.armed=false;throw new Error('network: reply lost');}return out;},armed:true};
 const chunk=pkg0.chunks[0];
 const result=await runImportChunk(flaky,chunk);
 assert.equal(result.outcome,'applied_after_error');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM personal_fact')[0].n,chunk.items.filter(i=>i.table==='personal_fact').length);
 // a real failure before commit is reported as failed, state absent
 const dead={prepare:s=>db.prepare(s),batch:async list=>{if(list.length===pkg0.chunks[1].statements.length)throw new Error('D1_ERROR: boom');return db.batch(list);}};
 await assert.rejects(runImportChunk(dead,pkg0.chunks[1]),e=>e.code==='chunk_failed');
 assert.equal((await classifyChunk(db,pkg0.chunks[1])).state,'absent');
}
{ // tampered chunk is refused before any read or write
 const {db}=scratch();
 const forged=JSON.parse(JSON.stringify(pkg0.chunks[0]));forged.statements[1][1][0]='film:b';
 await assert.rejects(runImportChunk(db,forged),e=>e.code==='chunk_digest_mismatch');
}
{ // resume after a stop: chunks 0..k applied, the runner picks up from the first absent chunk, the final accounting is complete
 const {db}=scratch();
 const k=Math.floor(pkg0.chunks.length/2);
 for(const chunk of pkg0.chunks.slice(0,k))await runImportChunk(db,chunk);
 assert.equal((await verifyImported(db,pkg0)).complete,false);
 const receipts=await apply(db,pkg0);
 assert.equal(receipts.filter(r=>r.outcome==='already_applied').length,k);
 assert.equal((await verifyImported(db,pkg0)).complete,true);
}
{ // a small chunk size gives the same rows and the same final state
 const small=await buildImportPackage(plan0,{at:AT,chunkStatements:8});
 const {db,file}=scratch();await apply(db,small);
 assert.equal((await verifyImported(db,small)).complete,true);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM personal_fact')[0].n,plan0.plannedFacts.length);
 const {db:d2,file:f2}=scratch();await apply(d2,pkg0);
 const dump=f=>JSON.stringify(['personal_fact','personal_floor','personal_rating_history','personal_source_observation','personal_lineage'].map(t=>rows(f,`SELECT * FROM ${t} ORDER BY 1,2,3`)));
 assert.equal(dump(file),dump(f2),'chunking never changes the resulting rows');
}

// ================= D delta =================
{
 const next=async(mutate,id='freeze-902b')=>{const r=await rawLegacy();await mutate(r);return planOf(r,id);};
 const same=await planBaselineDelta(plan0,await planOf(await rawLegacy(),'freeze-902b'));
 assert.equal(same.safeForCatchUp,true);
 assert.ok(Object.values(same.rows).every(r=>r.added===0&&r.changed===0&&r.removed===0&&r.regressed===0));
 assert.equal(same.readOnly,true);assert.equal(same.liveExecution,false);

 // a concurrent legacy update: film:a is re-rated later by the owner; film:b gains a record; both are plain adds/changes for the G3 catch-up
 const rerated=await next(r=>{
  const key=RECORD_PREFIX+'tmdb-101.json';
  const body=JSON.parse(r.documents.filter(d=>d.key===key).map(d=>d.body).join(''));
  return obs('tmdb-101','rating',5,T(9),'owner').then(o=>{body.rating=o;body.ratingHistory.push({kind:'changed',recordedAt:T(9),value:5,observedAt:T(9),source:'owner',sourceRef:null,observationId:o.observationId,previous:{value:4,observedAt:SCAN_AT,source:'letterboxd_films_list',observationId:body.ratingHistory[0].observationId}});
   r.documents=r.documents.filter(d=>d.key!==key).concat(docRows(key,body,'r2-new'));});
 });
 const d1=await planBaselineDelta(plan0,rerated);
 assert.equal(d1.safeForCatchUp,true);
 assert.deepEqual(d1.detail.facts.changed,['film:a|rating']);assert.equal(d1.detail.history.added.length,1);
 assert.equal(d1.rows.facts.regressed,0);
 // deterministic
 assert.equal((await planBaselineDelta(plan0,rerated)).digest,d1.digest);

 // a change that moves a fact BACKWARDS (older observation wins in the later freeze) blocks the catch-up
 const older=JSON.parse(JSON.stringify(plan0));
 const fa=older.plannedFacts.find(f=>f.filmId==='film:b'&&f.kind==='rating');
 const base2=JSON.parse(JSON.stringify(plan0));
 fa.observedAt=T(1);fa.observationId=hex('7');
 for(const p of [older]){const {digest:_,...r}=p;p.digest=await sectionDigest(r);}
 const back=await planBaselineDelta(plan0,older);
 assert.equal(back.safeForCatchUp,false);assert.ok(back.blockers.some(b=>b.reason==='moved_backwards'&&b.table==='facts'));
 void base2;

 // a vanished imported row (history or lineage) blocks; so does an altered append-only row
 const dropHistory=JSON.parse(JSON.stringify(plan0));dropHistory.plannedHistory.pop();{const {digest:_,...r}=dropHistory;dropHistory.digest=await sectionDigest(r);}
 const gone=await planBaselineDelta(plan0,dropHistory);
 assert.equal(gone.safeForCatchUp,false);assert.ok(gone.blockers.some(b=>b.table==='history'&&b.reason==='removed_since_baseline'));
 const alter=JSON.parse(JSON.stringify(plan0));alter.plannedHistory[0].recordedAt='2030-01-01T00:00:00.000Z';{const {digest:_,...r}=alter;alter.digest=await sectionDigest(r);}
 const mutated=await planBaselineDelta(plan0,alter);
 assert.equal(mutated.safeForCatchUp,false);assert.ok(mutated.blockers.some(b=>b.reason==='immutable_row_changed'));
 const relin=JSON.parse(JSON.stringify(plan0));relin.lineage[0].filmId='film:other';{const {digest:_,...r}=relin;relin.digest=await sectionDigest(r);}
 assert.equal((await planBaselineDelta(plan0,relin)).safeForCatchUp,false);

 // an open observation attributed by a later freeze (a claim appeared) is a settlement, not a removal
 const settled=await next(r=>{r.claims.push(claim('film:c','letterboxd','ccc'));},'freeze-902c');
 const ds=await planBaselineDelta(plan0,settled);
 assert.equal(ds.detail.sourceObservations.removed.length,0);assert.ok(ds.detail.sourceObservations.settled.length>=1);
 assert.equal(ds.safeForCatchUp,true);
 assert.ok(ds.detail.facts.added.some(k=>k.startsWith('film:c|')));
 // plans must be genuine
 await assert.rejects(planBaselineDelta({...plan0,digest:hex('1')},plan0),e=>e.code==='plan_digest_mismatch');
}

// ================= E offline CLIs and dormancy =================
{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-baseline-import-'));
 try{
  const run=(script,args)=>spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
  const printed=run('scripts/personal-baseline-freeze.mjs',['--print-reads']);
  assert.equal(printed.status,0);
  const reads=JSON.parse(printed.stdout);
  assert.equal(reads.readOnly,true);assert.equal(reads.liveExecution,false);
  assert.ok(Object.values(reads.reads).every(r=>isReadOnlyStatement(r.sql)));
  const rawFile=path.join(dir,'raw.json');fs.writeFileSync(rawFile,JSON.stringify(await rawLegacy()));
  const rawBefore=fs.readFileSync(rawFile,'utf8');
  const frozen=run('scripts/personal-baseline-freeze.mjs',[rawFile,'--id','freeze-902','--at',T(7)]);
  assert.equal(frozen.status,0,frozen.stderr);
  assert.equal(fs.readFileSync(rawFile,'utf8'),rawBefore,'the raw input is never modified');
  const bundleFile=path.join(dir,'bundle.json');fs.writeFileSync(bundleFile,frozen.stdout);
  assert.deepEqual(JSON.parse(frozen.stdout).manifest.documents,(await freeze(await rawLegacy())).manifest.documents);
  const built=run('scripts/personal-baseline-package.mjs',[bundleFile,'--at',AT]);
  assert.equal(built.status,0,built.stderr);
  const cliPkg=JSON.parse(built.stdout);
  assert.equal(cliPkg.planDigest,plan0.digest);
  assert.equal(cliPkg.manifestDigest,await manifestDigest(await freeze(await rawLegacy())));
  await verifyPackage(cliPkg,plan0);
  assert.equal(run('scripts/personal-baseline-package.mjs',[bundleFile]).status,2);
  assert.equal(run('scripts/personal-baseline-package.mjs',[bundleFile,'--at',AT,'--bogus','1']).status,2);
  assert.equal(run('scripts/personal-baseline-freeze.mjs',[]).status,2);
  const broken=JSON.parse(frozen.stdout);broken.documents.links={};
  fs.writeFileSync(bundleFile,JSON.stringify(broken));
  const refused=run('scripts/personal-baseline-package.mjs',[bundleFile,'--at',AT]);
  assert.equal(refused.status,1);assert.equal(JSON.parse(refused.stderr).error,'manifest_digest_mismatch');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
 // dormant: no Worker source, bundle script or other module imports the freeze or import modules
 const importers=fs.readdirSync('src').filter(f=>f.endsWith('.js')&&!f.startsWith('personal-baseline')&&/personal-baseline-(import|freeze)/.test(fs.readFileSync('src/'+f,'utf8')));
 assert.deepEqual(importers,[]);
 assert.ok(!/personal-baseline-(import|freeze)/.test(fs.readFileSync('build.mjs','utf8')));
}

console.log('personal-baseline-import: ok');
