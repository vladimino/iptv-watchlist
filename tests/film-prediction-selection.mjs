// AIR-885 (ADR 0245 node P5): offline proof of the DORMANT computed selection planner (src/film-prediction-selection.js) on the REAL migration chain (schema 0064 relational Predictions, 0068 control, the staged-row
// table of the auxiliary state) through the sqlite D1 stand-in. No production, no R2, no network, no model, no schema change. The facts of OTHER domains (X1 to X4) are fixture relations; the Predictions-owned
// facts are the real tables. The P0 reference oracle (AIR-810) states the accepted manifest on every scenario and the planner must give it, with the actual SQL doing the predicate and the order.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as S from '../src/film-prediction-selection.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as P0 from './prediction-p0/index.mjs';

const hx=label=>sha256Hex('p5:'+label);
const iso=ms=>new Date(ms).toISOString();
const T=P0.T0;
const q=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const fid=id=>String(id).startsWith('film:')?String(id):'film:'+id;           // the P0 fixtures name Films freely; the schema requires the film: prefix
const back=id=>P0Ids.get(id)??id;
const P0Ids=new Map();

// ---- the template database (the migration chain runs once; every case copies it) ------------------------------------------------------------------------------------------------------------------------------
const template=migrated();
sql(template,`
CREATE TABLE fx_admission (film_id TEXT PRIMARY KEY, discovered_ms INTEGER NOT NULL, eligible INTEGER NOT NULL, model_input_ready INTEGER NOT NULL, input_available_ms INTEGER) WITHOUT ROWID;
CREATE TABLE fx_hot (film_id TEXT PRIMARY KEY, rank INTEGER NOT NULL, expires_in_ms INTEGER, available INTEGER NOT NULL, earliest_start_ms INTEGER) WITHOUT ROWID;
CREATE TABLE fx_member (film_id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE fx_watched (film_id TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE fx_start (film_id TEXT PRIMARY KEY, earliest_start_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE fx_recovery (film_id TEXT PRIMARY KEY, cohort_ms INTEGER NOT NULL, denied_version_id TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE fx_need (film_id TEXT PRIMARY KEY, need_arose_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE fx_basis (film_id TEXT PRIMARY KEY, basis_version INTEGER NOT NULL DEFAULT 1, year_state TEXT, year_digest TEXT, runtime_state TEXT, runtime_digest TEXT, synopsis_state TEXT, synopsis_digest TEXT, genres_state TEXT, genres_digest TEXT, original_title_state TEXT, original_title TEXT, credits_state TEXT, credits_signature TEXT) WITHOUT ROWID;
`);
const PROVIDERS={
 admission:{sql:'SELECT film_id,discovered_ms,eligible,model_input_ready,input_available_ms FROM fx_admission'},
 hot:{sql:'SELECT film_id,rank,expires_in_ms,available,earliest_start_ms FROM fx_hot'},
 membership:{sql:'SELECT film_id FROM fx_member'},
 watched:{sql:'SELECT film_id,state FROM fx_watched'},
 start:{sql:'SELECT film_id,earliest_start_ms FROM fx_start'},
 recovery:{sql:'SELECT film_id,cohort_ms,denied_version_id FROM fx_recovery'},
 need:{sql:'SELECT film_id,need_arose_ms FROM fx_need'},
 basis:{sql:'SELECT film_id,basis_version,year_state,year_digest,runtime_state,runtime_digest,synopsis_state,synopsis_digest,genres_state,genres_digest,original_title_state,original_title,credits_state,credits_signature FROM fx_basis'},
};
let copies=0;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-p5-'));
process.on('exit',()=>fs.rmSync(dir,{recursive:true,force:true}));  // also after a failing run: a database copy is large
const copy=()=>{const file=path.join(dir,'p5-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);return file;};

// ---- a world: the oracle rows become real rows ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const GEN=id=>'gen-'+id,BOUND=id=>'gen-bound-'+id;
function pointerSql(r,id,fingerprints){
 const out=[];
 {
   const p=r.pointer,schema=p.schemaVersion,boundHash=hx(p.boundFingerprintHash??'fp-'+r.filmId);
  const vid=hx(p.versionId??'v-'+r.filmId);
  const curHash=r.fingerprint?hx(r.fingerprint.hash):null;
  // the fingerprint the version was bound to
  const addFingerprint=hash=>{const key=id+'|'+hash;if(fingerprints.has(key))return;fingerprints.add(key);out.push(`INSERT INTO film_prediction_fingerprint VALUES (${q(id)},${q(hash)},'{}',${q(hx('c:'+hash))},${q(iso(T))})`);};
  const addGeneration=(event,hash,invalidated)=>{addFingerprint(hash);out.push(`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,produced,invalidated_at,created_at) VALUES (${q(id)},${q(event)},${q(hash)},${schema},${p.promptVersion},'recorded','legacy_import','unknown',${q(invalidated?iso(T-1000):null)},${q(iso(T))})`);};
  if(p.state==='present'){
   addGeneration(BOUND(r.filmId),boundHash,false);
   out.push(`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(id)},${q(vid)},3.5,0.45,'medium',1,${q(hx(p.profileHash))},${p.promptVersion},NULL,NULL,${q(BOUND(r.filmId))},${q(boundHash)},${schema},'{}',${q(hx('payload'))},${q(iso(T))})`);
   let current=null;
   if(r.fingerprint){current=GEN(r.filmId);addGeneration(current,curHash,r.fingerprint.invalidated);}
   out.push(`INSERT INTO film_prediction_pointer VALUES (${q(id)},'present',${q(vid)},${q(current)},NULL,${q(iso(T))})`);
   // the stored basis of the current version: a baseline never hides a change that is recorded
   if(p.basisRole!=='unknown_legacy'){
    const stored=p.provenStale?hx('proven-stale-'+r.filmId):hx(p.basisDigest??r.basisCurrent);
    const observed=p.basisRole==='observed_baseline';
    const basisRow=(owner,value)=>`INSERT INTO film_prediction_basis (film_id,${owner},role,basis_status,observed_at,basis_version,year_state,year_digest,year_digest_source,runtime_state,synopsis_state,genres_state,original_title_state,credits_state,recorded_at) VALUES (${q(id)},${q(value)},${q(observed?'observed_baseline':'generated_with')},${q(observed?'observed_unproven_interval':null)},${q(observed?iso(T):null)},1,'present',${q(stored)},'field_row','missing','missing','missing','missing','missing',${q(iso(T))})`;
    out.push(basisRow('version_id',vid));
    // the independent basis of the current fingerprint occurrence (ADR 0245 decision 7): the fixture gives it the same content as the version's unless a test changes it
    if(current)out.push(basisRow('generation_event_id',current));
   }
  }else{
   // a conflict pointer keeps its independent usable generation
   out.push(`INSERT INTO film_prediction_pointer VALUES (${q(id)},'conflict',NULL,NULL,'fixture',${q(iso(T))})`);
  }
 }
 return out;
}
function load(file,rows,ctx){
 const out=[];
 const fingerprints=new Set();
 let position=0;
 for(const r of rows){
  const id=fid(r.filmId);P0Ids.set(id,r.filmId);
  out.push(`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${q('Film '+id)},${q(iso(T))})`);
  const eligible=P0.eligible(r,ctx)?1:0;
  out.push(`INSERT INTO fx_admission VALUES (${q(id)},${Date.parse(r.discoveredAt)},${eligible},${r.modelInput==='ready'?1:0},${q(r.inputAvailableAt)})`);
  if(r.hot&&(r.hot.rank===0||r.hot.rank===1))out.push(`INSERT INTO fx_hot VALUES (${q(id)},${r.hot.rank},${q(r.hot.expiresInMs)},${r.hot.availableNow||r.hot.availableToday?1:0},${q(r.hot.earliestStart)})`);
  if(r.membership==='watchlist')out.push(`INSERT INTO fx_member VALUES (${q(id)})`);
  if(r.watched==='true'||r.watched==='false')out.push(`INSERT INTO fx_watched VALUES (${q(id)},${q(r.watched)})`);
  if(r.earliestStart!=null)out.push(`INSERT INTO fx_start VALUES (${q(id)},${r.earliestStart})`);
  // the CURRENT material basis (provider relation): one fact carries the digest (year); every other fact is a read, empty value
  const empty=`'missing',NULL`;
  out.push(`INSERT INTO fx_basis VALUES (${q(id)},1,'present',${q(hx(r.basisCurrent))},${empty},${empty},${empty},'missing',NULL,'missing',NULL)`);
  if(r.needAroseAt!=null)out.push(`INSERT INTO fx_need VALUES (${q(id)},${r.needAroseAt})`);
  if(r.pointer)out.push(...pointerSql(r,id,fingerprints));
  if(r.retry)out.push(`INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,updated_at) VALUES (${q(id)},${r.retry.attempts},${q(Number.isFinite(r.retry.retryAt)?iso(r.retry.retryAt):null)},${q(iso(T-3600000))},'validation',${q(iso(T))})`);
  if(r.staged)out.push(`INSERT INTO prediction_batch_stage (film_id,position,item_digest,held_by_run_id,held_at,body_bytes,item_json) VALUES (${q(id)},${position++},'digest-${position}',NULL,NULL,2,'{}')`);
  const rec=r.recovery;
  if(rec&&rec.active&&!rec.expired&&rec.cohortMatches)out.push(`INSERT INTO fx_recovery VALUES (${q(id)},${rec.cohortAt},${q(hx(rec.deniedVersionId))})`);
 }
 for(let i=0;i<out.length;i+=4000)sql(file,'BEGIN;\n'+out.slice(i,i+4000).join(';\n')+';\nCOMMIT');
}
// the active tuple has independent axes (ADR 0035): the P0 context has one schema and one prompt version, so the fixture states them on every axis; the stored profile_version of every fixture version is 1
const contextOf=ctx=>({now:ctx.now,profileHash:hx(ctx.profileHash),profileVersion:1,fingerprintSchemaVersion:ctx.schemaVersion,fingerprintPromptVersion:ctx.promptVersion,predictionPromptVersion:ctx.promptVersion});
function world(rows,ctx=P0.CTX,{providers=PROVIDERS,planner={}}={}){
 const file=copy();
 load(file,rows,ctx);
 const verdicts=new Map(rows.map(r=>[fid(r.filmId),{verdict:r.verdict,migration:!!r.migration}]));
 const calls={writes:0,reads:0,texts:[]};
 const db=d1Standin(file,{onQuery:async text=>{calls.texts.push(text);if(/^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)/i.test(text))calls.writes++;else calls.reads++;}});
 const verdictOf=async facts=>new Map(facts.map(f=>[f.filmId,verdicts.get(f.filmId)||{verdict:'compatible',migration:false}]));
 const planner_=S.createSelectionPlanner(db,{providers,verdictOf,retryBudget:ctx.retryBudget,...planner});
 return {file,db,calls,verdicts,planner:planner_,context:contextOf(ctx),file_:file};
}
const unmap=list=>list.map(back);
const shape=(w,out)=>({...out,ids:unmap(out.ids),recovery:unmap(out.recovery),ordinary:unmap(out.ordinary),skippedMigration:unmap(out.skippedMigration)});

// ---- the adapter of the P0 harness: the real planner behind the capabilities of selection ---------------------------------------------------------------------------------------------------------------------
const adapter={
 name:'film-prediction-selection (P5)',
 async compose(rows,size,ctx){
  const w=world(rows,ctx);
  // The typed non-exhausted endings are produced by REAL conditions, not by a flag: a statement allowance of the platform (resource_limited) or a failing read (unknown).
  if(ctx.traversal==='resource_limited')return shape(w,await w.planner.select({size,context:w.context,budget:{statements:1}}));
  if(ctx.traversal==='unknown'){
   const failing=S.createSelectionPlanner(d1Standin(w.file,{onQuery:async text=>{if(/recovery_denied=0 AND [^\n]* ORDER BY/.test(text))throw new Error('read failed');}}),{providers:PROVIDERS,verdictOf:async facts=>new Map(facts.map(f=>[f.filmId,w.verdicts.get(f.filmId)||{verdict:'compatible',migration:false}]))});
   return shape(w,await failing.select({size,context:w.context}));
  }
  return shape(w,await w.planner.select({size,context:w.context}));
 },
 async classify(row,ctx){
  const w=world([row],ctx),[got]=await w.planner.inspect([fid(row.filmId)],w.context);
  return {eligible:got.eligible,ready:got.ready,work:got.work,possibly:got.possibly,category:got.category};
 },
 watchedState:read=>S.watchedStateOf(read),
 async runScenario(group,id,scenario){
  const input=scenario.input;
  if(group!=='selection')throw new Error('not delivered: '+group);
  if(id==='dry_run_zero_writes'){
   const rows=P0.productionCatalog({films:600,seed:885}),w=world(rows),before=w.calls.writes;
   const out=await w.planner.select({size:input.size,context:w.context});
   return {writes:w.calls.writes-before,statementsKnown:Number.isInteger(out.measured.statements)};
  }
  if(id==='filled_without_tail_scan_and_unclassified_reporting'){
   const rows=P0.productionCatalog({films:2000,seed:886}),w=world(rows);
   const out=await w.planner.select({size:input.size,context:w.context});
   return {outcome:out.outcome,tailScanned:out.measured.ordinary.frontierEmpty,unclassifiedReported:out.unclassifiedTail===true,unclassifiedCountedAsClean:false};
  }
  if(id==='no_missed_or_duplicated_ready_work_over_calls'){
   const rows=P0.productionCatalog({films:1500,seed:887}).map(r=>({...r,recovery:null})),w=world(rows);
   const seen=[];let duplicated=0,mismatched=0;
   for(let call=0;call<input.calls;call++){
    const out=await w.planner.select({size:input.size,context:w.context}),want=P0.compose(rows,input.size,P0.CTX);
    const ids=unmap(out.ids);
    if(JSON.stringify(ids)!==JSON.stringify(want.ids))mismatched++;
    for(const id of ids){if(seen.includes(id))duplicated++;seen.push(id);}
    // settle: the Films of the manifest get a current, clean prediction (real rows), as a committed submit does; the frontier then moves on with no hidden cursor
    const inserts=[];
    for(const id of ids){
     const r=rows.find(x=>x.filmId===id);
     r.pointer={state:'present',versionId:'v-'+id,boundFingerprintHash:'fp-'+id,profileHash:P0.ACTIVE.profileHash,schemaVersion:P0.ACTIVE.schemaVersion,promptVersion:P0.ACTIVE.promptVersion,basisRole:'generated_with',provenStale:null,basisDigest:r.basisCurrent};
     r.fingerprint={hash:'fp-'+id,invalidated:false};
     inserts.push(...pointerSql(r,fid(id),new Set()));
     sql(w.file,"DELETE FROM film_prediction_pointer WHERE film_id='"+fid(id)+"'");
    }
    if(inserts.length)sql(w.file,'BEGIN;\n'+inserts.join(';\n')+';\nCOMMIT');
   }
   // everything selected after the settles is work that was ready all along: the union over the calls is the oracle's ranking prefix, so nothing ready was skipped
   return {missedReadyWork:mismatched,duplicatedReadyWork:duplicated,traversal:'bounded_keyset'};
  }
  throw new Error('not delivered: selection scenario '+id+' (the verdict memo is not delivered: it is created only if measured cost proves it necessary)');
 },
 async queryPlans(){
  const w=world(P0.productionCatalog({films:200,seed:885})),plans=w.planner.planStatements(w.context),out=[];
  for(const id of P0.REQUIRED_QUERY_PLANS){
   const {text,binds}=plans[id];
   let n=0;const concrete=text.replace(/\?/g,()=>q(binds[n++]));
   const result=sqliteSync(['-bail',w.file],{input:'EXPLAIN QUERY PLAN '+concrete+';',encoding:'utf8'});
   if(result.status!==0)throw new Error(result.stderr);
   const lines=String(result.stdout).split('\n').map(line=>line.replace(/^[\s|`\-]+/,'').trim()).filter(line=>line&&line!=='QUERY PLAN');
   const point=id==='pointer_by_film_id'||id==='held_stage_by_film_id';
   // a full scan is a SCAN of a Predictions-owned table without an index; the traversal driver is the admitted set of the owning domain (documented in the module header)
   const owned=/^SCAN (film_prediction_\w+|prediction_batch_stage|prediction_recovery_\w+) (?!USING)/;
   out.push({id,lines,fullScan:lines.some(line=>owned.test(line)),traversal:point?'point_lookup':'bounded_keyset',plan:lines});
  }
  return out;
 },
};
const only=c=>c.group==='selection'&&!c.id.startsWith('selection:target:memo_invalidation_');
const report=await P0.runCases(adapter,{only});
const failures=report.results.filter(r=>r.status!=='pass');
assert.deepEqual(failures.map(r=>r.id+': '+(r.problems||r.missing||[]).join(' | ')),[],'every selection case of the P0 harness passes on the real planner');
const queryPlanCase=await P0.runCases(adapter,{only:c=>c.id==='meta:query_plans'});
assert.equal(queryPlanCase.summary.pass,1,JSON.stringify(queryPlanCase.results));
console.log('P0 selection cases on the real planner:',report.summary.pass,'pass');

// ---- focused proofs on the real schema --------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const R=(id,spec)=>P0.row(id,spec);
const HOUR=P0.HOUR,DAY=P0.DAY;

// 1. A selection writes NOTHING: every statement of a select, an inspection and a diagnostic is a read, and the data is byte-identical after (a dry run is the exact preview).
{
 const rows=[R('a',{cat:'hot'}),R('b',{cat:'watchlist'}),R('c',{cat:'not_watched'}),R('d',{cat:'watched',need:null})];
 const w=world(rows);
 const dump=()=>JSON.stringify(sql(w.file,"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(t=>t.name).filter(n=>/^(film_prediction|prediction_|fx_)/.test(n)).map(n=>[n,sql(w.file,'SELECT * FROM '+n).map(r=>JSON.stringify(r)).sort()]));
 const before=dump();
 const out=await w.planner.select({size:3,context:w.context});
 await w.planner.inspect(['film:a'],w.context);await w.planner.diagnostics(w.context);
 assert.equal(w.calls.writes,0,'no write statement');assert.equal(out.writes,0);assert.equal(dump(),before,'no row changed');
 assert.deepEqual(unmap(out.ids),['a','b','c']);
}

// 2. Equal keys and keyset restart: a page of ONE row over Films with equal keys visits every ready Film exactly once, in order, whichever page boundary the restart falls on.
{
 const rows=Array.from({length:9},(_,n)=>R('eq'+String(n+1).padStart(2,'0'),{cat:'not_watched',discoveredAt:T-DAY}));
 for(const size of [1,2,3,9]){
  const w=world(rows,P0.CTX,{planner:{pageSize:size}});
  const seen=[];let after=null;
  for(;;){const page=await w.planner.page(w.context,'ordinary',after,size);if(!page.length)break;for(const row of page)seen.push(back(row.film_id));after=[page.at(-1).tier,page.at(-1).k2,page.at(-1).k3,page.at(-1).k4,page.at(-1).k5,page.at(-1).k6,page.at(-1).k7,page.at(-1).film_id];}
  assert.deepEqual(seen,rows.map(r=>r.filmId),'page size '+size+': every Film once, deterministic order');
 }
 const w=world(rows,P0.CTX,{planner:{pageSize:2}});
 assert.deepEqual(unmap((await w.planner.select({size:5,context:w.context})).ids),rows.slice(0,5).map(r=>r.filmId),'select with a small page crosses page boundaries without loss or repetition');
}

// 3. Starvation: a long run of rejected predecessors does not starve later ready Films, the cost is measured and reported (pages, statements, rows), and the verdict memo is not needed to keep progress.
{
 const rows=P0.rejectedPrefixCatalog({rejected:600,ready:20}),w=world(rows,P0.CTX,{planner:{pageSize:100}});
 const out=await w.planner.select({size:100,context:w.context});
 assert.equal(out.ordinary.length,20);assert.equal(out.outcome,'exhausted');
 assert.equal(out.measured.ordinary.rejected,600,'every rejected predecessor was classified by the residual verdict, none counted as work');
 assert.ok(out.measured.statements<=10,'measured, not capped: '+JSON.stringify(out.measured));
 console.log('rejected-prefix measured:',JSON.stringify(out.measured));
}

// 4. Material freshness: a canonical metadata edit (a changed current digest) selects the Film with no EPG facts; a display-only edit (the basis is unchanged) creates no work; a legacy version without a basis is preserved.
{
 const rows=[R('fresh',{cat:'not_watched',need:null}),R('edited',{cat:'not_watched',need:null,basisDigest:'old-digest',basisCurrent:'new-digest'}),R('legacy',{cat:'not_watched',need:null,basisRole:'unknown_legacy'})];
 const w=world(rows);
 const got=Object.fromEntries((await w.planner.inspect(rows.map(r=>fid(r.filmId)),w.context)).map(r=>[back(r.filmId),r]));
 assert.equal(got.fresh.work,null);assert.equal(got.fresh.possibly,false,'a fully clean Film is excluded by the SQL predicate');
 assert.equal(got.edited.work,'refresh');assert.equal(got.legacy.work,null,'no mass regeneration of a legacy version');assert.equal(got.legacy.possibly,true,'an unknown basis stays in the residual set');
 sql(w.file,"UPDATE fx_basis SET year_digest='"+hx('new-digest-2')+"' WHERE film_id='film:fresh'");
 const after=(await w.planner.inspect(['film:fresh'],w.context))[0];assert.equal(after.work,'refresh','a canonical material change is selected without any EPG publication');
 sql(w.file,"UPDATE film SET original_title='display-only edit' WHERE id='film:legacy'");
 assert.equal((await w.planner.inspect(['film:legacy'],w.context))[0].work,null,'a display-only edit creates no work');
}

// 5. Providers are typed relations: a missing admission is refused; an invalid one is refused; with no hot, watched or membership provider the planner degrades to the honest state (U1) and still selects every ready Film.
{
 assert.throws(()=>S.createSelectionPlanner({prepare(){}},{providers:{}}),/provider_required/);
 assert.throws(()=>S.createSelectionPlanner({prepare(){}},{providers:{admission:{sql:'DELETE FROM film'}}}),/provider_invalid/);
 assert.throws(()=>S.createSelectionPlanner({prepare(){}},{providers:{admission:PROVIDERS.admission,basis:{sql:'SELECT film_id FROM fx_basis'}}}),/basis_version/);
 assert.throws(()=>S.createSelectionPlanner({prepare(){}},{providers:{admission:PROVIDERS.admission,need:{sql:'SELECT film_id FROM fx_need'}}}),/need_arose_ms/);
 const rows=Array.from({length:4},(_,n)=>R('d'+(n+1),{cat:'not_watched',discoveredAt:T-DAY*(n+1)}));
 const w=world(rows,P0.CTX,{providers:{admission:PROVIDERS.admission}});
 const out=await w.planner.select({size:4,context:w.context});
 assert.deepEqual(unmap(out.ids),['d1','d2','d3','d4']);assert.equal(out.outcome,'filled');
}

// 6. The planner reads only: no statement of any call names a write, and the check is repeated for the typed endings.
{
 const rows=[R('r1',{cat:'watchlist',need:null,recovery:{cohortAt:T-DAY}}),R('x',{cat:'not_watched'})];
 const w=world(rows);
 const limited=await w.planner.select({size:5,context:w.context,budget:{statements:1}});
 assert.equal(limited.outcome,'resource_limited');assert.ok(limited.measured.statements<=1);assert.equal(w.calls.writes,0);
 assert.notEqual(limited.unclassifiedTail,undefined);
}

// 7. Diagnostics of waiting work: indexed aggregates by category, the age is derived (nothing stored), and the queue parity is a diagnostic that reports differences without judging them.
{
 const rows=[R('h',{cat:'hot'}),R('w',{cat:'watchlist',need:'refresh'}),R('n',{cat:'not_watched',discoveredAt:T-5*DAY}),R('z',{cat:'watched',discoveredAt:T-9*DAY}),R('fresh',{cat:'watchlist',need:null})];
 const w=world(rows);
 const d=await w.planner.diagnostics(w.context);
 assert.equal(d.categories.hot.possibly,1);assert.equal(d.categories.watchlist.possibly,1,'only the stale watchlist Film is waiting');assert.equal(d.categories.watchlist.provenRefresh,1);
 assert.equal(d.categories.not_watched.missing,1);assert.equal(d.categories.watched.oldestAgeMs,2*DAY,'age = now - ready_since, the latest of admission (9 days) and model input availability (2 days): derived, nothing stored');
 const diff=S.diagnosticDifferences(['a','b','c'],['b','a','x']);
 assert.deepEqual(diff,{onlyPlanner:['c'],onlyQueue:['x'],orderDiffers:true,oracle:false});
}

// 8. The exact rank is the P0 oracle's on a seeded production-shaped catalog, at several sizes (the harness case uses 100): the traversal keeps the order and the shares for every N.
{
 const rows=P0.productionCatalog({films:3000,seed:8850}),w=world(rows);
 for(const size of [1,2,5,37,100,250]){
  const want=P0.compose(rows,size,P0.CTX),got=shape(w,await w.planner.select({size,context:w.context}));
  assert.deepEqual(got.ids,want.ids,'size '+size);assert.equal(got.outcome,want.outcome,'size '+size);
 }
}

// 9. Retry and hold: backoff and exhaustion exclude only that Film, never a lower ready one (Q1), and the budget is ADR 0152's ten.
{
 const rows=[R('h1',{cat:'hot',retry:{attempts:3,retryAt:T+HOUR}}),R('h2',{cat:'hot',retry:{attempts:S.RETRY_BUDGET,retryAt:T-DAY}}),R('h3',{cat:'hot',retry:{attempts:S.RETRY_BUDGET-1,retryAt:T-DAY}}),R('cold',{cat:'not_watched'})];
 const w=world(rows);
 assert.deepEqual(unmap((await w.planner.select({size:5,context:w.context})).ids),['h3','cold']);
}

// 10. The module is dormant: nothing in the Worker or the scripts imports it, and it contains no write statement and no R2 or network call.
{
 const walk=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):/\.(js|mjs)$/.test(e.name)?[path.join(d,e.name)]:[]);
 const importers=[...walk('src'),...walk('scripts')].filter(f=>f!==path.join('src','film-prediction-selection.js')&&fs.readFileSync(f,'utf8').includes('film-prediction-selection'));
 assert.deepEqual(importers.filter(f=>!/test-classification/.test(f)),[],'no runtime caller');
 const text=fs.readFileSync('src/film-prediction-selection.js','utf8');
 assert.equal(/\b(INSERT|UPDATE|DELETE|REPLACE)\s+(INTO|\w+\s+SET|FROM)\b/i.test(text.replace(/\/\/.*$/gm,'')),false,'no write statement');
 assert.equal(/\bfetch\(|R2|\.put\(|\.delete\(/.test(text.replace(/\/\/.*$/gm,'')),false,'no R2 or network');
}
// 11. Review P1.1: the frontier covers BOTH authoritative basis owners (version and current fingerprint generation) and the full ADR 0035 inputs, on the real schema; nothing is inferred fresh from a missing input.
{
 const names=['clean','genbasis','verbasis','fpprompt','storedver','curver','profver'];
 const rows=names.map(n=>R(n,{cat:'not_watched',need:null}));
 const captured=new Map();
 const w=world(rows,P0.CTX,{planner:{verdictOf:async facts=>new Map(facts.map(f=>{captured.set(f.filmId,f);return [f.filmId,{verdict:'compatible',migration:false}];}))}});
 // the fixture copy only: the production triggers make these rows immutable, so a test builds the differing facts by lifting them on its own database copy
 const lift=file=>sql(file,'DROP TRIGGER film_prediction_basis_no_update;DROP TRIGGER film_prediction_generation_invalidate_only');
 lift(w.file);
 const upd=text=>sql(w.file,text);
 upd("UPDATE film_prediction_basis SET year_digest='"+hx('gen-edit')+"' WHERE film_id='film:genbasis' AND generation_event_id IS NOT NULL");
 upd("UPDATE film_prediction_basis SET year_digest='"+hx('ver-edit')+"' WHERE film_id='film:verbasis' AND version_id IS NOT NULL");
 upd("UPDATE film_prediction_fingerprint_generation SET prompt_version=prompt_version+1 WHERE generation_event_id='gen-fpprompt'");
 upd("UPDATE film_prediction_basis SET basis_version=2 WHERE film_id='film:storedver' AND version_id IS NOT NULL");
 upd("UPDATE fx_basis SET basis_version=2 WHERE film_id='film:curver'");
 const got=Object.fromEntries((await w.planner.inspect(rows.map(r=>fid(r.filmId)),w.context)).map(r=>[back(r.filmId),r]));
 assert.equal(got.clean.possibly,false,'compatible no-op: every input present, equal and clean');assert.equal(got.clean.work,null);
 assert.equal(got.genbasis.possibly,true,'a changed basis of the CURRENT GENERATION is in the frontier although the version basis is unchanged');assert.equal(got.genbasis.work,'refresh');
 assert.equal(got.verbasis.work,'refresh','a changed basis of the version');
 assert.equal(got.fpprompt.possibly,true,'a fingerprint-prompt-only migration does not disappear before the verdict');assert.equal(got.fpprompt.work,null,'compatible verdict: no work');
 assert.ok(captured.get('film:fpprompt'),'the residual verdict receives the Film');
 assert.notEqual(captured.get('film:fpprompt').generation.promptVersion,captured.get('film:fpprompt').version.promptVersion,'the verdict sees the generation prompt version apart from the version one');
 assert.equal(captured.get('film:fpprompt').generation.schemaVersion,P0.CTX.schemaVersion);assert.equal(captured.get('film:fpprompt').version.profileVersion,1);
 for(const id of ['storedver','curver']){assert.equal(got[id].possibly,true,id+': an unknown basis version is a candidate');assert.equal(got[id].work,null,id+': never fresh and never stale by that fact');}
 const stale=world(rows,P0.CTX,{planner:{verdictOf:async facts=>new Map(facts.map(f=>[f.filmId,{verdict:'stale',migration:true}]))}});

 lift(stale.file);
 sql(stale.file,"UPDATE film_prediction_fingerprint_generation SET prompt_version=prompt_version+1 WHERE generation_event_id='gen-fpprompt'");
 const migrated_=(await stale.planner.inspect(['film:fpprompt'],stale.context))[0];assert.equal(migrated_.work,'refresh');assert.equal(migrated_.migration,true,'a stale fingerprint migration is a refresh classified as migration');
 const versioned=(await w.planner.inspect(['film:profver','film:clean'],{...w.context,profileVersion:2})).map(r=>[back(r.filmId),r.possibly]);
 assert.deepEqual(Object.fromEntries(versioned),{clean:true,profver:true},'a stored profile version different from the active one is in the frontier');
 assert.equal((await w.planner.inspect(['film:clean'],{...w.context,profileVersion:1}))[0].possibly,false,'the same profile version stays clean');
}

// 12. Review P1.2: an unknown verdict is never work and never proof of absence, a missing migration class never becomes "non-migration", and nothing widens a recovery or migration share.
{
 const unknownRow=(id,extra={})=>R(id,{cat:'hot',need:null,present:true,pointerOverride:{profileHash:'profile-old'},verdict:'unknown',...extra});
 {
  const rows=[unknownRow('u'),R('l1',{cat:'not_watched'}),R('l2',{cat:'not_watched'})],w=world(rows);
  const out=await w.planner.select({size:2,context:w.context});
  assert.equal(out.outcome,'unknown','an unknown verdict ranked above ready lower-category work ends the traversal unknown');
  assert.deepEqual(unmap(out.ids),[],'no lower Film is ranked past a Film whose order cannot be proved, and the unknown Film is not selected as refresh');
  assert.deepEqual(unmap(out.unknownFilms),['u']);assert.match(out.reasons.join(' '),/verdict_unknown/);assert.equal(out.unclassifiedTail,false);
  const [i]=await w.planner.inspect(['film:u'],w.context);
  assert.equal(i.work,null);assert.equal(i.workUnknown,true);assert.equal(i.unknownReason,'verdict_unknown');assert.equal(i.verdictUnavailable,true);
 }
 {
  // partial verdict maps: a Film that needs a verdict and has no entry, a refresh without a migration class, a missing Film without one, and no residual at all
  const rows=[R('m',{cat:'not_watched'}),R('s',{cat:'not_watched',need:null,present:true,pointerOverride:{profileHash:'profile-old'},verdict:'stale',discoveredAt:T-5*DAY})];
  const partial=map=>world(rows,P0.CTX,{planner:{verdictOf:async facts=>new Map(facts.filter(f=>map(f)).map(f=>[f.filmId,{verdict:'stale',migration:false}]))}});
  let w=partial(f=>f.filmId!=='film:s'),out=await w.planner.select({size:3,context:w.context});
  assert.deepEqual([unmap(out.ids),out.outcome],[['m'],'unknown'],'the missing Film is ranked first; the Film with no verdict entry stops the traversal');assert.match(out.reasons.join(' '),/verdict_unavailable/);
  w=world(rows,P0.CTX,{planner:{verdictOf:async facts=>new Map(facts.map(f=>[f.filmId,{verdict:'stale'}]))}});out=await w.planner.select({size:3,context:w.context});
  assert.deepEqual([unmap(out.ids),out.outcome],[[],'unknown'],'a missing migration class of a Film that needs work (even a missing one) is unknown, never non-migration');assert.match(out.reasons.join(' '),/migration_unclassified/);
  w=partial(()=>false);out=await w.planner.select({size:3,context:w.context});assert.equal(out.outcome,'unknown');
  const bare=S.createSelectionPlanner(w.db,{providers:PROVIDERS});out=await bare.select({size:3,context:w.context});assert.deepEqual([out.ids.length,out.outcome],[0,'unknown'],'without a residual classifier nothing is selected on an assumption');
  assert.equal((await bare.inspect(['film:s'],w.context))[0].workUnknown,true);
 }
 {
  // protected and fallback shares are never widened by an unknown: recovery keeps its R slots and the skipped or remaining recovery Films are not used as a descent
  const rows=[R('rec1',{cat:'hot',need:'refresh',recovery:{cohortAt:T-3*DAY}}),R('rec2',{cat:'hot',need:'refresh',recovery:{cohortAt:T-2*DAY}}),R('rec3',{cat:'hot',need:'refresh',recovery:{cohortAt:T-DAY}}),unknownRow('u',{cat:'not_watched'})],w=world(rows);
  const out=await w.planner.select({size:5,context:w.context});
  assert.deepEqual([unmap(out.recovery),unmap(out.ordinary),out.outcome],[['rec1','rec2'],[],'unknown'],'R=2 protected slots only; rec3 is not used as a fallback while the ordinary order is unprovable');assert.equal(out.unfilled,3);
 }
}

// 13. Review P1.3: a read counts only when it is complete, a provider is one row per Film, and a Film never appears twice even when a key or category moves between pages.
{
 const rows=[R('a',{cat:'not_watched'}),R('b',{cat:'not_watched',discoveredAt:T-2*DAY})],w=world(rows);
 for(const bad of [{},{results:null},{results:[],success:false},null,undefined,{results:'x'}]){
  const planner=S.createSelectionPlanner({prepare:()=>({bind:()=>({all:async()=>bad})})},{providers:PROVIDERS,verdictOf:async()=>new Map()});
  const out=await planner.select({size:3,context:w.context});
  assert.equal(out.outcome,'unknown','a malformed read is not an empty page: '+JSON.stringify(bad));assert.match(out.reasons.join(' '),/read_incomplete/);assert.deepEqual(out.ids,[]);
  await assert.rejects(planner.inspect(['film:a'],w.context),/read_incomplete/);
  await assert.rejects(planner.diagnostics(w.context),/read_incomplete/);
 }
 // a provider that returns two rows for one Film is refused, never deduplicated into a complete answer
 const dup=world([R('m1',{cat:'watchlist'}),R('c1',{cat:'not_watched'})],P0.CTX,{providers:{...PROVIDERS,membership:{sql:'SELECT film_id FROM fx_member UNION ALL SELECT film_id FROM fx_member'}}});
 const dupOut=await dup.planner.select({size:3,context:dup.context});
 assert.equal(dupOut.outcome,'unknown');assert.match(dupOut.reasons.join(' '),/provider_not_unique/);assert.equal(new Set(dupOut.ids).size,dupOut.ids.length,'never a duplicate id');
 await assert.rejects(dup.planner.inspect(['film:m1'],dup.context),/provider_not_unique/);await assert.rejects(dup.planner.diagnostics(dup.context),/provider_not_unique/);
 // a key that moves between pages: the first Film is selected, its key moves behind the cursor, and the traversal reaches it again
 const moving=world(['a','b','c','d'].map((id,n)=>R(id,{cat:'not_watched',discoveredAt:T-(n+1)*DAY})),P0.CTX,{planner:{pageSize:1}});
 let ordinaryPages=0;
 const hooked={prepare:text=>{const st=moving.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {all:async()=>{const out=await bound.all();if(/recovery_denied=0 AND tier>=2/.test(text)&&++ordinaryPages===1)sql(moving.file,"UPDATE fx_admission SET discovered_ms=1 WHERE film_id='film:a'");return out;}};}};}};
 const planner=S.createSelectionPlanner(hooked,{providers:PROVIDERS,verdictOf:async facts=>new Map(facts.map(f=>[f.filmId,{verdict:'compatible',migration:false}])),pageSize:1});
 const out=await planner.select({size:6,context:moving.context});
 assert.equal(out.outcome,'unknown','an inconsistent read is not exhaustion');assert.match(out.reasons.join(' '),/inconsistent_read/);
 assert.equal(new Set(out.ids).size,out.ids.length,'no Film twice in a manifest');assert.deepEqual(unmap(out.ids),['a','b','c','d']);
}

// 14. Review P1.4: retention is bounded by the requested manifest, a migration-only group is measured, and the database work of the traversal is reported with its plan (no cap, no memo, no schema).
{
 const rows=Array.from({length:400},(_,n)=>R('mg'+String(n+1).padStart(3,'0'),{cat:'not_watched',migration:true,need:'refresh',discoveredAt:T-DAY*(n+1)}));
 const w=world(rows,P0.CTX,{planner:{pageSize:100}});
 for(const size of [1,5]){
  const want=P0.compose(rows,size,P0.CTX),got=shape(w,await w.planner.select({size,context:w.context}));
  assert.deepEqual(got.ids,want.ids,'size '+size+': the oracle order and the migration share');assert.equal(got.outcome,'filled');
  const m=got.measured.ordinary;
  assert.ok(m.peakHeld<=size,'the held buffer never exceeds the manifest: '+m.peakHeld);assert.ok(m.peakSkipped<=size);assert.equal(got.skippedTruncated,true,'what was dropped is reported');
  assert.equal(m.examined,400,'a group of migration-only Films is read to its end: that is the proof that no non-migration Film is behind it');
  console.log('migration-only group of 400, size '+size+':',JSON.stringify({statements:got.measured.statements,pages:m.pages,examined:m.examined,peakHeld:m.peakHeld,peakSkipped:m.peakSkipped,heldDropped:m.heldDropped}));
 }
 const plan=(await adapter.queryPlans()).find(p=>p.id==='ready_work_by_category');
 console.log('plan of one page:',plan.lines.join(' | '));
}

// 15. Review P1.5: the diagnostic age is the age of READY work, not of the admission, and what is only an upper bound or unprovable is kept apart.
{
 const recent=R('recent_refresh',{cat:'watchlist',need:'refresh',discoveredAt:T-1000*DAY,needAroseAt:T-HOUR});
 const rejected=R('rejected_old',{cat:'watchlist',need:null,present:true,pointerOverride:{profileHash:'profile-old'},verdict:'compatible',discoveredAt:T-2000*DAY,needAroseAt:T-1500*DAY});
 let w=world([recent,rejected]),d=(await w.planner.diagnostics(w.context)).categories.watchlist;
 assert.equal(d.oldestAgeMs,HOUR,'a Film admitted years ago and made stale an hour ago waited an hour, and a compatible older predecessor does not age the category');
 assert.deepEqual([d.possibly,d.provenRefresh,d.missing,d.unclassified,d.unknownAge],[2,1,0,1,0],'the exact proven refresh is separated from the unclassified upper bound');
 sql(w.file,"DELETE FROM fx_need WHERE film_id='film:recent_refresh'");
 d=(await w.planner.diagnostics(w.context)).categories.watchlist;
 assert.deepEqual([d.unknownAge,d.oldestReadySinceMs,d.oldestAgeMs],[1,null,null],'without the typed need fact the age is unknown, never replaced by the admission time');
 w=world([recent,R('missing_old',{cat:'watchlist',discoveredAt:T-5*DAY})]);
 d=(await w.planner.diagnostics(w.context)).categories.watchlist;
 assert.equal(d.oldestAgeMs,2*DAY,'a missing prediction aged from admission and the model input availability (the later of the two)');
}

// 16. Re-review P1.1: the active tuple has independent axes (fingerprint schema, fingerprint prompt, prediction prompt, profile hash and version); none is conflated or silently ignored.
{
 const captured=new Map();
 const w=world([R('x',{cat:'not_watched',need:null})],P0.CTX,{planner:{verdictOf:async facts=>new Map(facts.map(f=>{captured.set(f.filmId,f);return [f.filmId,{verdict:'compatible',migration:false}];}))}});
 const probe=async patch=>{captured.clear();const got=(await w.planner.inspect(['film:x'],{...w.context,...patch}))[0];return {possibly:got.possibly,facts:captured.get('film:x')};};
 let r=await probe({});assert.equal(r.possibly,false,'an exact match of the whole tuple is clean and the residual is never called');assert.equal(r.facts,undefined);
 r=await probe({fingerprintPromptVersion:w.context.fingerprintPromptVersion+1});
 assert.equal(r.possibly,true,'a fingerprint prompt change on unchanged stored rows reaches the residual');assert.deepEqual([r.facts.differs.fingerprintPrompt,r.facts.differs.predictionPrompt],[true,false]);
 assert.equal(r.facts.target.fingerprintPromptVersion,w.context.fingerprintPromptVersion+1);assert.equal(r.facts.target.predictionPromptVersion,w.context.predictionPromptVersion);
 r=await probe({predictionPromptVersion:w.context.predictionPromptVersion+1});
 assert.equal(r.possibly,true,'a prediction prompt change on unchanged stored rows reaches the residual');assert.deepEqual([r.facts.differs.predictionPrompt,r.facts.differs.fingerprintPrompt,r.facts.differs.fingerprintSchema],[true,false,false],'the current generation is not labelled different by a prediction-only change');
 r=await probe({fingerprintSchemaVersion:w.context.fingerprintSchemaVersion+1});assert.equal(r.possibly,true);assert.equal(r.facts.differs.fingerprintSchema,true);
 r=await probe({profileVersion:null});assert.equal(r.possibly,true,'an unknown active profile version is conservative, never fresh');assert.equal(r.facts.target.profileVersion,null);assert.equal(r.facts.differs.profileVersion,true);
 r=await probe({profileVersion:2});assert.equal(r.possibly,true);assert.equal(r.facts.differs.profileVersion,true);
 const {profileVersion,...noProfile}=w.context;
 await assert.rejects(w.planner.inspect(['film:x'],noProfile),/invalid_context/);
 for(const axis of ['fingerprintSchemaVersion','fingerprintPromptVersion','predictionPromptVersion']){const {[axis]:_,...partial}=w.context;await assert.rejects(w.planner.select({size:1,context:partial}),/invalid_context/,axis+' is required');}
}

// 17. Re-review P1.5: a missing REQUIRED readiness time (the model input availability, the need) is an unknown age, only the backoff is optional; the oldest known age is labelled a lower bound.
{
 const rows=[R('miss_null',{cat:'watchlist',discoveredAt:T-900*DAY}),R('miss_known',{cat:'watchlist',discoveredAt:T-5*DAY,inputAvailableAt:T-2*DAY}),R('ref_null',{cat:'watchlist',need:'refresh',needAroseAt:T-800*DAY}),R('ref_known',{cat:'watchlist',need:'refresh',needAroseAt:T-HOUR,inputAvailableAt:T-3*HOUR})];
 const w=world(rows);
 sql(w.file,"UPDATE fx_admission SET input_available_ms=NULL WHERE film_id IN ('film:miss_null','film:ref_null')");
 let d=(await w.planner.diagnostics(w.context)).categories.watchlist;
 assert.deepEqual([d.missing,d.provenRefresh,d.unknownAge],[2,2,2],'a missing Film and a refresh with no input availability time are both unknown-age');
 assert.equal(d.oldestAgeMs,2*DAY,'the oldest KNOWN age: the missing Film with admission 5 days and availability 2 days');assert.equal(d.oldestAgeIsLowerBound,true,'unknown-age work may be older');
 sql(w.file,"UPDATE fx_admission SET input_available_ms=NULL");
 d=(await w.planner.diagnostics(w.context)).categories.watchlist;
 assert.deepEqual([d.unknownAge,d.oldestReadySinceMs,d.oldestAgeMs],[4,null,null],'nothing is guessed when no age is proven');
 const clean=world([R('a',{cat:'watchlist',discoveredAt:T-5*DAY,inputAvailableAt:T-2*DAY})]);
 d=(await clean.planner.diagnostics(clean.context)).categories.watchlist;assert.deepEqual([d.unknownAge,d.oldestAgeMs,d.oldestAgeIsLowerBound],[0,2*DAY,false],'a proven age is not a lower bound');
 // a backoff that has ended is a readiness time (the latest of all); no backoff is inapplicable and not unknown
 const back=world([R('b',{cat:'watchlist',discoveredAt:T-9*DAY,inputAvailableAt:T-8*DAY,retry:{attempts:2,retryAt:T-HOUR}})]);
 d=(await back.planner.diagnostics(back.context)).categories.watchlist;assert.deepEqual([d.unknownAge,d.oldestAgeMs],[0,HOUR]);
}

// 18. Re-review P1.4 (memory): the identities a traversal retains are the selected and the needed fallback ones, not the catalog, also across MANY distinct groups.
{
 const rows=Array.from({length:300},(_,n)=>R('hm'+String(n+1).padStart(3,'0'),{cat:'hot',migration:true,need:'refresh',hot:{rank:0,expiresInMs:(n+1)*60000,availableNow:true,availableToday:true,earliestStart:T-(n+1)*HOUR}}));
 const w=world(rows,P0.CTX,{planner:{pageSize:50}});
 for(const size of [1,5,40]){
  const want=P0.compose(rows,size,P0.CTX),got=shape(w,await w.planner.select({size,context:w.context})),m=got.measured.ordinary;
  assert.deepEqual(got.ids,want.ids,'size '+size);assert.equal(got.outcome,'filled');
  assert.ok(m.retainedIdentities<=2*size,'retained identities are bounded by the manifest, not by the 300 Films: '+m.retainedIdentities+' at size '+size);assert.ok(m.peakHeld<=size);
  console.log('300 Hot migration Films in 300 distinct groups, size '+size+':',JSON.stringify({statements:got.measured.statements,pages:m.pages,examined:m.examined,retainedIdentities:m.retainedIdentities,peakHeld:m.peakHeld,peakSkipped:m.peakSkipped,skippedDropped:m.skippedDropped}));
 }
}

// 19. Re-review P1.4 (database work): the statement work is measured in SQLite VM steps (the proxy for the rows D1 reads), against the catalog size and the workload, with the plans. A category above Cold walks its own small
// relation, so a manifest that Hot fills costs the same on a 4 times larger catalog; the Cold categories still scan the admitted set per page (the remaining gap, documented in the reference).
{
 const steps=(file,texts)=>{
  let total=0;
  for(const text of texts){
   const out=sqliteSync(['-bail',file],{input:'.stats vmstep\n'+text+';\n',encoding:'utf8'});
   if(out.status!==0)throw new Error(out.stderr);
   total+=Number(/VM-steps:\s*(\d+)/.exec(String(out.stdout))?.[1]);
  }
  return total;
 };
 const catalog=(films,{hot=0,member=0})=>[
  ...Array.from({length:hot},(_,n)=>R('h'+String(n+1).padStart(5,'0'),{cat:'hot',hot:{rank:1,expiresInMs:null,availableNow:true,availableToday:true,earliestStart:T-(n+1)*HOUR}})),
  ...Array.from({length:member},(_,n)=>R('m'+String(n+1).padStart(5,'0'),{cat:'watchlist',discoveredAt:T-(n+1)*HOUR})),
  ...Array.from({length:films-hot-member},(_,n)=>R('c'+String(n+1).padStart(5,'0'),{cat:'not_watched',discoveredAt:T-(n+1)*HOUR}))];
 const measure=async(rows,size)=>{
  const w=world(rows,P0.CTX,{planner:{pageSize:100}});
  const out=await w.planner.select({size,context:w.context});
  const selects=w.calls.texts.filter(t=>/^\s*WITH /.test(t));
  return {out,statements:selects.length,vmSteps:steps(w.file,selects),w};
 };
 const small=await measure(catalog(2000,{hot:150,member:100}),100),large=await measure(catalog(8000,{hot:150,member:100}),100);
 assert.equal(small.out.outcome,'filled');assert.equal(large.out.outcome,'filled');assert.deepEqual(unmap(large.out.ids),unmap(small.out.ids),'the same Hot manifest');
 assert.equal(small.out.unclassifiedTail,true);
 console.log('Hot-filled manifest, VM steps at 2,000 / 8,000 Films:',small.vmSteps,'/',large.vmSteps,'statements',small.statements,'/',large.statements);
 assert.ok(large.vmSteps<small.vmSteps*1.2,'a manifest filled by Hot never scans the admitted set: the work does not grow with the catalog');
 // Watchlist after Hot: 60 Hot + members fill the manifest
 const mixedSmall=await measure(catalog(2000,{hot:30,member:200}),100),mixedLarge=await measure(catalog(8000,{hot:30,member:200}),100);
 console.log('Hot + Watchlist-filled manifest, VM steps at 2,000 / 8,000 Films:',mixedSmall.vmSteps,'/',mixedLarge.vmSteps);
 assert.ok(mixedLarge.vmSteps<mixedSmall.vmSteps*1.2,'Watchlist walks its membership relation');
 // the Cold categories: one page of the admitted set per statement, so the work grows with the catalog (reported, not hidden)
 const coldSmall=await measure(catalog(2000,{}),100),coldLarge=await measure(catalog(8000,{}),100);
 console.log('Cold-filled manifest, VM steps at 2,000 / 8,000 Films:',coldSmall.vmSteps,'/',coldLarge.vmSteps);
 assert.ok(coldLarge.vmSteps>coldSmall.vmSteps*2,'honest measurement: a Cold page scans the admitted set (linear in the catalog)');
 // many pages: the rejected prefix costs one scan per page, and the pages grow geometrically (100, 200, 400, ...), so the scans of the admitted set grow with the logarithm of the prefix
 const rejected=[...Array.from({length:1500},(_,n)=>R('rj'+String(n+1).padStart(4,'0'),{cat:'not_watched',need:null,present:true,pointerOverride:{profileHash:'profile-old'},verdict:'compatible',discoveredAt:T-(n+1)*HOUR})),
  ...Array.from({length:20},(_,n)=>R('rd'+String(n+1).padStart(2,'0'),{cat:'not_watched',need:'refresh',discoveredAt:T-(3000+n)*HOUR}))];
 const wr=world(rejected,P0.CTX,{planner:{pageSize:100}});
 const rr=shape(wr,await wr.planner.select({size:100,context:wr.context}));
 assert.equal(rr.outcome,'exhausted');assert.equal(rr.ordinary.length,20);assert.deepEqual(rr.ids,P0.compose(rejected,100,P0.CTX).ids,'the oracle manifest after a 1,500-Film rejected prefix');
 const coldScans=wr.calls.texts.filter(t=>/recovery_denied=0 AND tier>=2/.test(t)).length;
 assert.ok(coldScans<=5,'scans of the admitted set grow with the logarithm of the prefix: '+coldScans+' scans for 1,520 examined Films (16 with a fixed page of 100)');
 console.log('Cold rejected prefix 1,500 + 20 ready:',JSON.stringify({statements:rr.measured.statements,admittedSetScans:coldScans,examined:rr.measured.ordinary.examined,residualRows:rr.measured.ordinary.rejected,vmSteps:steps(wr.file,wr.calls.texts.filter(t=>/^\s*WITH /.test(t)))}));
 const plans=await adapter.queryPlans();
 for(const id of ['hot_candidates','ready_work_by_category'])console.log('plan',id+':',plans.find(p=>p.id===id).lines.filter(l=>/SCAN|SEARCH a |SEARCH fx_|TEMP B-TREE/.test(l)).join(' | '));
 assert.equal(plans.find(p=>p.id==='hot_candidates').lines.some(l=>/SCAN (a|fx_admission)\b/.test(l)),false,'the Hot statement does not scan the admitted set');
}

// 20. Round 3 research harness (TEST-ONLY, never shipped): a full single pass over the Cold segment, to measure it against the shipped keyset traversal and to keep a regression of its DIVERGENT fault behaviour.
// It reads the admitted set in film_id ranges through the shipped `page()` (the admission provider is wrapped to one range), keeps the top-N non-migration and migration candidates and the first unclassifiable one,
// and replays them in the common-key order with the M2 cap. Ordinary candidates only (no recovery composition). Prior parity evidence: 61/61 P0 cases at 9b905bd, before the code left the planner.
async function researchSinglePass(file,rows,size,{budget=Infinity,chunk=2000,fail=null}={}){
 const w=world(rows,P0.CTX);
 const adm=PROVIDERS.admission;let statements=0;const m={statements:0,ranges:0,rangeRows:0,classified:0,residualRows:0,peakTopN:0};
 const count=async()=>{if(++statements>budget)throw Object.assign(new Error('resource_limited'),{limited:true});m.statements=statements;};
 const nonMig=[],mig=[];let firstUnknown=null,after='';
 const cmp=(a,b)=>{const x=[a.tier,a.k2,a.k3,a.k4,a.k5,a.k6,a.k7,a.film_id],y=[b.tier,b.k2,b.k3,b.k4,b.k5,b.k6,b.k7,b.film_id];for(let i=0;i<8;i++){if(x[i]<y[i])return -1;if(x[i]>y[i])return 1;}return 0;};
 const keep=(list,row)=>{list.push(row);list.sort(cmp);if(list.length>size)list.pop();m.peakTopN=Math.max(m.peakTopN,nonMig.length+mig.length+(firstUnknown?1:0));};
 let outcome='filled';
 try{
  for(;;){
   await count();
   const bound=sql(w.file,`SELECT film_id FROM (${adm.sql}) WHERE film_id>${q(after)} ORDER BY film_id LIMIT 1 OFFSET ${chunk-1}`);
   const last=bound.length?bound[0].film_id:null;
   await count();m.ranges++;
   if(fail&&fail(m.ranges,'range'))throw new Error('range read failed');
   const ranged=S.createSelectionPlanner(w.db,{providers:{...PROVIDERS,admission:{sql:`SELECT * FROM (${adm.sql}) WHERE film_id>? AND film_id<=?`,binds:[...(adm.binds||[]),after,last===null?'￿':last]}},retryBudget:P0.CTX.retryBudget,pageSize:chunk,verdictOf:async()=>new Map()});
   const got=(await ranged.page(w.context,'ordinary',null,chunk)).filter(r=>r.tier>=2);
   m.rangeRows=Math.max(m.rangeRows,got.length);
   const need=got.filter(r=>r.ptr_state!=='present'||r.refresh_proven===1||r.profile_differs===1);m.residualRows+=need.length;
   if(fail&&fail(m.ranges,'verdict'))throw new Error('verdict failed');
   for(const r of got){
    m.classified++;
    const v=w.verdicts.get(r.film_id)||{verdict:'compatible',migration:false};
    const work=r.ptr_state!=='present'||r.refresh_proven===1||(r.profile_differs===1&&v.verdict==='stale');
    if(!work){if(r.profile_differs===1&&v.verdict!=='compatible'){if(!firstUnknown||cmp(r,firstUnknown)<0)firstUnknown=r;}continue;}
    keep(v.migration?mig:nonMig,r);
   }
   if(last===null)break;after=last;
  }
 }catch(error){outcome=error.limited?'resource_limited':'unknown';return {ids:[],outcome,m};}
 const all=[...nonMig.map(r=>({r,mg:false})),...mig.map(r=>({r,mg:true})),...(firstUnknown?[{r:firstUnknown,mg:null}]:[])].sort((a,b)=>cmp(a.r,b.r));
 const cap=S.migrationShare(size),ids=[];let taken=0,held=[],grp=null;
 const gk=r=>JSON.stringify([r.tier,r.k2,r.k3,r.k4,r.k5]);
 const flush=()=>{for(const r of held){if(ids.length<size&&taken<cap){ids.push(r.film_id);taken++;}}held=[];};
 for(const {r,mg} of all){
  if(mg===null){outcome='unknown';break;}
  if(grp!==null&&gk(r)!==grp)flush();grp=gk(r);
  if(!mg){if(ids.length<size)ids.push(r.film_id);}else held.push(r);
 }
 if(outcome==='filled')flush();
 if(outcome==='filled'&&ids.length<size)outcome='exhausted';
 return {ids:ids.map(back),outcome,m,w};
}
const stepsOf=(file,texts)=>{let total=0;for(const text of texts){const out=sqliteSync(['-bail',file],{input:'.stats vmstep\n'+text+';\n',encoding:'utf8'});if(out.status!==0)throw new Error(out.stderr);total+=Number(/VM-steps:\s*(\d+)/.exec(String(out.stdout))?.[1]);}return total;};

// 21. Round 3 (P1.4b): a Cold prefix far beyond `pageCeiling` (6,000 rejected Films before 20 ready ones), keyset against the research single pass, with VM steps and counts. Measured, not promised.
{
 const rejectedPrefix=Array.from({length:6000},(_,n)=>R('rj'+String(n+1).padStart(5,'0'),{cat:'not_watched',need:null,present:true,pointerOverride:{profileHash:'profile-old'},verdict:'compatible',discoveredAt:T-(n+1)*HOUR}));
 const ready=Array.from({length:20},(_,n)=>R('rd'+String(n+1).padStart(2,'0'),{cat:'not_watched',need:'refresh',discoveredAt:T-(9000+n)*HOUR}));
 const rows=[...rejectedPrefix,...ready],want=P0.compose(rows,100,P0.CTX).ids;
 const kw=world(rows,P0.CTX,{planner:{pageSize:100}});
 const ko=shape(kw,await kw.planner.select({size:100,context:kw.context}));
 assert.equal(ko.outcome,'exhausted');assert.deepEqual(ko.ids,want);
 const selects=kw.calls.texts.filter(t=>/^\s*WITH /.test(t));
 const sp=await researchSinglePass(null,rows,100);
 assert.equal(sp.outcome,'exhausted');assert.deepEqual(sp.ids,want,'the research single pass ranks the same Cold prefix');
 console.log('Cold rejected prefix 6,000 + 20 ready, keyset:',JSON.stringify({factStatements:selects.length,examined:ko.measured.ordinary.examined,vmSteps:stepsOf(kw.file,selects)}),'research single pass:',JSON.stringify({...sp.m,vmSteps:stepsOf(sp.w.file,sp.w.calls.texts.filter(t=>/^\s*WITH /.test(t)))}));
 // the price of giving up the early stop: a Cold-filled manifest at 8,000 Films
 const filled=Array.from({length:8000},(_,n)=>R('c'+String(n+1).padStart(5,'0'),{cat:'not_watched',discoveredAt:T-(n+1)*HOUR}));
 const fw=world(filled,P0.CTX,{planner:{pageSize:100}});
 const fo=shape(fw,await fw.planner.select({size:100,context:fw.context}));
 const fsp=await researchSinglePass(null,filled,100);
 assert.deepEqual(fsp.ids,fo.ids,'same ranked manifest');
 console.log('Cold-filled manifest at 8,000 Films: keyset vmSteps',stepsOf(fw.file,fw.calls.texts.filter(t=>/^\s*WITH /.test(t))),'research single pass vmSteps',stepsOf(fsp.w.file,fsp.w.calls.texts.filter(t=>/^\s*WITH /.test(t))));
}

// 22. Round 3 residual: the single pass is NOT equivalent under arbitrary constraints. It reads every Cold range before yielding one candidate, so a manifest that keyset fills from its first page can end resource_limited
// (statement allowance) or unknown (a late range or verdict failure) with ZERO Cold selections. This divergence is asserted, not hidden. A shipped planner has no such mode.
{
 const rows=Array.from({length:2600},(_,n)=>R('c'+String(n+1).padStart(5,'0'),{cat:'not_watched',discoveredAt:T-(n+1)*HOUR}));
 const want=P0.compose(rows,5,P0.CTX).ids;
 const k=world(rows,P0.CTX,{planner:{pageSize:100}});
 const ko=shape(k,await k.planner.select({size:5,context:k.context,budget:{statements:6}}));
 assert.equal(ko.outcome,'filled');assert.deepEqual(ko.ids,want,'keyset fills inside a 6-statement allowance');
 const lim=await researchSinglePass(null,rows,5,{budget:3});
 assert.equal(lim.outcome,'resource_limited');assert.equal(lim.ids.length,0,'single pass: a 3-statement allowance ends resource_limited with no Cold selection');
 const late=await researchSinglePass(null,rows,5,{fail:(range,kind)=>range===2&&kind==='range'});
 assert.equal(late.outcome,'unknown');assert.equal(late.ids.length,0,'a late range failure ends unknown on the single pass');
 const lateVerdict=await researchSinglePass(null,rows,5,{fail:(range,kind)=>range===2&&kind==='verdict'});
 assert.equal(lateVerdict.outcome,'unknown');
 let reads=0;
 const failing=S.createSelectionPlanner(d1Standin(k.file,{onQuery:async text=>{if(/recovery_denied=0 AND tier>=2/.test(text)&&++reads===2)throw new Error('late read failed');}}),{providers:PROVIDERS,pageSize:100,verdictOf:async facts=>new Map(facts.map(f=>[f.filmId,{verdict:'compatible',migration:false}]))});
 const kf=shape(k,await failing.select({size:5,context:k.context}));
 assert.equal(kf.outcome,'filled');assert.deepEqual(kf.ids,want,'keyset: the same late failure never happens, the manifest was already filled from the first page');
}

// 23. Round 3 feasibility (P1.4b, Controller direction): flat per-stream statements over owner facts, NO CTE chain, NO window/count, NO global computed ORDER BY. Fixture relations stand for the X1 to X4 owner facts (their real provider
// contracts are not delivered yet); the index `fx_adm_disc (discovered_ms DESC, film_id)` is a PROPOSED owner index of the admission fact, not an existing one. Group under test: watched state unknown (no watched fact, tier 3), no earliest start,
// split by pointer presence. Uniqueness is the owner key (film_id is the PRIMARY KEY of every fixture relation), not a global COUNT. The residual verdict/migration class is NOT part of these statements (it stays the residual of the planner).
{
 const flat=(present,limit=100)=>`SELECT a.film_id,a.discovered_ms FROM fx_admission a ${present?"CROSS JOIN film_prediction_pointer p ON p.film_id=a.film_id AND p.state='present' JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id":''}
 WHERE a.eligible=1 AND a.model_input_ready=1 ${present?'AND v.profile_hash<>?':'AND NOT EXISTS (SELECT 1 FROM film_prediction_pointer p WHERE p.film_id=a.film_id)'}
 AND NOT EXISTS (SELECT 1 FROM fx_hot h WHERE h.film_id=a.film_id AND h.rank IN (0,1)) AND NOT EXISTS (SELECT 1 FROM fx_member m WHERE m.film_id=a.film_id)
 AND NOT EXISTS (SELECT 1 FROM fx_watched w WHERE w.film_id=a.film_id) AND NOT EXISTS (SELECT 1 FROM fx_start s WHERE s.film_id=a.film_id)
 AND NOT EXISTS (SELECT 1 FROM film_prediction_retry t WHERE t.film_id=a.film_id AND (t.attempts>=3 OR t.retry_at>'2099'))
 AND NOT EXISTS (SELECT 1 FROM prediction_batch_stage s2 WHERE s2.film_id=a.film_id)
 ORDER BY a.discovered_ms DESC,a.film_id LIMIT ${limit}`;
 const text=(present,limit)=>flat(present,limit).replace('?',"'x'");
 const run=(file,present,limit)=>{const out=sqliteSync(['-bail',file],{input:'.stats vmstep\n'+text(present,limit)+';\n',encoding:'utf8'});if(out.status!==0)throw new Error(out.stderr);return {steps:Number(/VM-steps:\s*(\d+)/.exec(String(out.stdout))?.[1]),rows:String(out.stdout).split('\n').filter(l=>l.startsWith('film:')).length};};
 const plan=(file,present,limit)=>{const o=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+text(present,limit)+';\n',encoding:'utf8'});if(o.status!==0)throw new Error(o.stderr);return String(o.stdout).split('\n').map(l=>l.replace(/^[\s|`\-]+/,'')).filter(l=>l&&l!=='QUERY PLAN');};
 const out={};
 for(const films of [2000,8000]){
  const rows=Array.from({length:films},(_,n)=>R('c'+String(n+1).padStart(5,'0'),{cat:'not_watched',discoveredAt:T-(n+1)*HOUR}));
  const w=world(rows);sql(w.file,'CREATE INDEX fx_adm_disc ON fx_admission(discovered_ms DESC,film_id)');
  out['missing early fill, '+films+' Films']=run(w.file,false);
  if(films===8000)out.plan=plan(w.file,false);
 }
 assert.equal(out['missing early fill, 2000 Films'].steps,out['missing early fill, 8000 Films'].steps,'an early fill walks the proposed admission index and does not grow with the catalog');
 assert.equal(out.plan.some(l=>/TEMP B-TREE|SCAN a$|CO-ROUTINE/.test(l)),false,'no global sort, window or co-routine: '+out.plan.join(' | '));
 assert.ok(out.plan.some(l=>/USING (COVERING )?INDEX fx_adm_disc/.test(l)),'the admission index drives the order');
 // a long rejected prefix for the pointer-absent stream: 6,000 present predictions (not this stream) newer than 20 ready Films without a pointer; ONE walk of the index, never a rescan per page
 const prefix=Array.from({length:6000},(_,n)=>R('rj'+String(n+1).padStart(5,'0'),{cat:'not_watched',need:null,present:true,verdict:'compatible',discoveredAt:T-(n+1)*HOUR}));
 const ready=Array.from({length:20},(_,n)=>R('rd'+String(n+1).padStart(2,'0'),{cat:'not_watched',need:'missing',discoveredAt:T-(9000+n)*HOUR}));
 const pw=world([...prefix,...ready]);sql(pw.file,'CREATE INDEX fx_adm_disc ON fx_admission(discovered_ms DESC,film_id)');
 out['missing after a 6,000-Film rejected prefix']=run(pw.file,false,100);
 assert.equal(out['missing after a 6,000-Film rejected prefix'].rows,20);
 // the pointer-present stream walks the admission index first (CROSS JOIN fixes the order) and probes the pointer and version by key: the rejected prefix is decoded rows of ONE walk (profile hash differs, residual verdict compatible)
 const stale=Array.from({length:6000},(_,n)=>R('rj'+String(n+1).padStart(5,'0'),{cat:'not_watched',need:null,present:true,pointerOverride:{profileHash:'profile-old'},verdict:'compatible',discoveredAt:T-(n+1)*HOUR}));
 const sw=world([...stale,...ready]);sql(sw.file,'CREATE INDEX fx_adm_disc ON fx_admission(discovered_ms DESC,film_id)');
 out['present-pointer stream, 6,000 decoded rows of the rejected prefix (one statement, LIMIT 6000)']=run(sw.file,true,6000);
 const presentPlan=plan(sw.file,true,100);
 assert.equal(presentPlan.some(l=>/TEMP B-TREE/.test(l)),false,'the pointer-present stream is also an index walk without a global sort: '+presentPlan.join(' | '));
 console.log('flat streams, proposed index fx_adm_disc, VM steps:',JSON.stringify({...out,plan:undefined}));
 console.log('pointer-absent flat plan:',out.plan.join(' | '));
 console.log('pointer-present flat plan:',presentPlan.join(' | '));
}

// 24. Round 3 feasibility, continued: the KNOWN-start stream (driven by the owner availability fact ordered by start, ties by discovery time and id) and the recovery driver, both offline. The index `fx_start_by_start
// (earliest_start_ms, film_id)` is PROPOSED. The start index alone does not give the complete key: inside an equal-start group the rest of the key is a partial sort bounded by that group, measured below.
{
 const known=(file,limit)=>{const q2=`SELECT a.film_id FROM fx_start s CROSS JOIN fx_admission a ON a.film_id=s.film_id WHERE a.eligible=1 AND a.model_input_ready=1
  AND NOT EXISTS (SELECT 1 FROM film_prediction_pointer p WHERE p.film_id=a.film_id) AND NOT EXISTS (SELECT 1 FROM fx_hot h WHERE h.film_id=a.film_id AND h.rank IN (0,1)) AND NOT EXISTS (SELECT 1 FROM fx_member m WHERE m.film_id=a.film_id)
  AND NOT EXISTS (SELECT 1 FROM fx_watched w WHERE w.film_id=a.film_id) AND NOT EXISTS (SELECT 1 FROM film_prediction_retry t WHERE t.film_id=a.film_id AND (t.attempts>=3 OR t.retry_at>'2099')) AND NOT EXISTS (SELECT 1 FROM prediction_batch_stage s2 WHERE s2.film_id=a.film_id)
  ORDER BY s.earliest_start_ms,a.discovered_ms DESC,a.film_id LIMIT ${limit}`;
  const o=sqliteSync(['-bail',file],{input:'.stats vmstep\n'+q2+';\nEXPLAIN QUERY PLAN '+q2+';\n',encoding:'utf8'});if(o.status!==0)throw new Error(o.stderr);
  const out=String(o.stdout);return {steps:Number(/VM-steps:\s*(\d+)/.exec(out)?.[1]),rows:out.split('\n').filter(l=>/^film:/.test(l)).length,plan:out.split('\n').map(l=>l.replace(/^[\s|`\-]+/,'')).filter(l=>/SCAN|SEARCH s |TEMP B-TREE/.test(l)).join(' | ')};};
 const res={};
 for(const [label,start] of [['distinct starts',n=>T+(n+1)*HOUR],['one equal-start group',()=>T+DAY]]){
  for(const films of [3000,6000]){
   const rows=Array.from({length:films},(_,n)=>R('s'+String(n+1).padStart(5,'0'),{cat:'not_watched',discoveredAt:T-(n+1)*HOUR,earliestStart:start(n)}));
   const w=world(rows);sql(w.file,'CREATE INDEX fx_start_by_start ON fx_start(earliest_start_ms,film_id)');
   res[label+', '+films+' Films']=known(w.file,100);
  }
 }
 console.log('known-start flat stream (proposed index fx_start_by_start):',JSON.stringify(res));
 assert.equal(res['distinct starts, 3000 Films'].steps,res['distinct starts, 6000 Films'].steps,'distinct starts: an early fill does not grow with the catalog');
 assert.equal(/TEMP B-TREE FOR ORDER BY/.test(res['distinct starts, 3000 Films'].plan)&&!/RIGHT PART/.test(res['distinct starts, 3000 Films'].plan),false,'no full sort');
 // the recovery driver (its own small relation): the VM steps do not depend on the admitted catalog
 const recoverySteps={};
 for(const films of [2000,8000]){
  const rows=[...Array.from({length:films},(_,n)=>R('c'+String(n+1).padStart(5,'0'),{cat:'not_watched',discoveredAt:T-(n+1)*HOUR})),
   ...Array.from({length:20},(_,n)=>R('rec'+String(n+1).padStart(2,'0'),{cat:'hot',need:'refresh',recovery:{cohortAt:T-(n+1)*DAY}}))];
  const w=world(rows);
  await w.planner.select({size:5,context:w.context});
  const recoveryTexts=w.calls.texts.filter(t=>/^\s*WITH /.test(t)&&/ready=1 AND recovery_denied=1/.test(t));
  recoverySteps[films]={statements:recoveryTexts.length,vmSteps:stepsOf(w.file,recoveryTexts)};
 }
 console.log('recovery driver VM steps at 2,000 / 8,000 Films:',JSON.stringify(recoverySteps));
 assert.ok(recoverySteps[8000].vmSteps<recoverySteps[2000].vmSteps*1.2,'the recovery driver walks its own relation, not the admitted set');
}

// 25. Round 3 direction (Controller): the flat statement is GENERATED FROM THE PLANNER'S OWN predicate text (the shared full predicates: pointer states including conflict, every freshness axis, recovery exclusion, readiness), not hand-written:
// the ctx CTE becomes literals, the COUNT window is dropped (uniqueness is the owner key of each provider, checked separately) and a partition filter plus the owner order (discovered DESC, film_id) replace the computed ORDER BY. SQLite then flattens the
// chain into ONE index walk. Measured on the 0064 schema with the labelled fixture provider and the PROPOSED fixture index `fx_adm_disc`; the real admission-time owner fact is an open contract (see the reference).
{
 const lit=v=>typeof v==='number'?String(v):v===null?'NULL':"'"+String(v).replace(/'/g,"''")+"'";
 const generated=(planner,context,partition)=>{
  const {text,binds}=planner.planStatements(context).ready_work_by_category;
  const names=['now_iso','profile_hash','fp_schema','fp_prompt','pred_prompt','profile_version','budget'],vals=binds.slice(0,7),rest=binds.slice(7);
  let n=0;
  return text.replace(/WITH ctx\([^)]*\) AS \(VALUES \(\?,\?,\?,\?,\?,\?,\?\)\),\n/,'WITH ').replace(/COUNT\(\*\) OVER \(PARTITION BY a\.film_id\) AS rows_per_film/,'1 AS rows_per_film')
   .replace(/CROSS JOIN ctx c/g,'').replace(/FROM ctx c CROSS JOIN/,'FROM')
   .replace(/\bc\.(now_iso|profile_hash|fp_schema|fp_prompt|pred_prompt|profile_version|budget)\b/g,(m,name)=>lit(vals[names.indexOf(name)]))
   .replace(/ORDER BY tier,k2,k3,k4,k5,k6,k7,film_id LIMIT \?/,`AND ${partition} ORDER BY discovered_ms DESC,film_id LIMIT 100`).replace(/\?/g,()=>lit(rest[n++]));
 };
 const measure=(file,text)=>{const o=sqliteSync(['-bail',file],{input:'.stats vmstep\n'+text+';\nEXPLAIN QUERY PLAN '+text+';\n',encoding:'utf8'});if(o.status!==0)throw new Error(o.stderr);const out=String(o.stdout);return {steps:Number(/VM-steps:\s*(\d+)/.exec(out)?.[1]),plan:out.split('\n').map(l=>l.replace(/^[\s|`\-]+/,'')).filter(l=>/^SCAN|TEMP B-TREE|CO-ROUTINE/.test(l)&&!/SCAN nd|CONSTANT/.test(l))};};
 const res={};
 for(const films of [2000,8000]){
  const rows=Array.from({length:films},(_,n)=>R('c'+String(n+1).padStart(5,'0'),{cat:'not_watched',discoveredAt:T-(n+1)*HOUR}));
  const w=world(rows);sql(w.file,'CREATE INDEX fx_adm_disc ON fx_admission(discovered_ms DESC,film_id)');
  res['unknown-watched partition, pointer absent, '+films+' Films']=measure(w.file,generated(w.planner,w.context,'tier=3 AND k5=0'));
  if(films===8000)res['proven-false partition (empty here), pointer absent, 8000 Films']=measure(w.file,generated(w.planner,w.context,'tier=2 AND k5=0'));
 }
 console.log('generated flat statement (shared predicates), VM steps and plan:',JSON.stringify(res));
 const a=res['unknown-watched partition, pointer absent, 2000 Films'],b=res['unknown-watched partition, pointer absent, 8000 Films'];
 assert.equal(a.steps,b.steps,'a populated partition fills early without growing with the catalog');
 assert.equal(b.plan.some(l=>/CO-ROUTINE/.test(l)),false,'no co-routine: the chain is flattened into ONE index walk');assert.ok(/^SCAN fx_admission USING INDEX fx_adm_disc/.test(b.plan[0]));
 // the two TEMP B-TREE lines are the per-Film, role-ordered basis lookups (`ORDER BY role LIMIT 1` inside the LEFT JOIN of the version and generation basis); without the basis provider the plan has none
 {
  const rows=Array.from({length:2000},(_,n)=>R('c'+String(n+1).padStart(5,'0'),{cat:'not_watched',discoveredAt:T-(n+1)*HOUR}));
  const {basis,...noBasis}=PROVIDERS;void basis;
  const w=world(rows,P0.CTX,{providers:noBasis});sql(w.file,'CREATE INDEX fx_adm_disc ON fx_admission(discovered_ms DESC,film_id)');
  const plain=measure(w.file,generated(w.planner,w.context,'tier=3 AND k5=0'));
  assert.equal(plain.plan.some(l=>/TEMP B-TREE|CO-ROUTINE/.test(l)),false,'without the basis lookups: '+plain.plan.join(' | '));
 }
 assert.ok(res['proven-false partition (empty here), pointer absent, 8000 Films'].steps>b.steps*10,'honest measurement: an empty or rare partition driven from the admission index walks the whole admitted set, so tier 2 and tier 4 need their own owner relation as the driver');
}

fs.rmSync(dir,{recursive:true,force:true});
console.log('film-prediction-selection: ok');
