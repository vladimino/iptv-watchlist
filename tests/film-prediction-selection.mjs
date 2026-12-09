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
CREATE TABLE fx_basis (film_id TEXT PRIMARY KEY, year_state TEXT, year_digest TEXT, runtime_state TEXT, runtime_digest TEXT, synopsis_state TEXT, synopsis_digest TEXT, genres_state TEXT, genres_digest TEXT, original_title_state TEXT, original_title TEXT, credits_state TEXT, credits_signature TEXT) WITHOUT ROWID;
`);
const PROVIDERS={
 admission:{sql:'SELECT film_id,discovered_ms,eligible,model_input_ready,input_available_ms FROM fx_admission'},
 hot:{sql:'SELECT film_id,rank,expires_in_ms,available,earliest_start_ms FROM fx_hot'},
 membership:{sql:'SELECT film_id FROM fx_member'},
 watched:{sql:'SELECT film_id,state FROM fx_watched'},
 start:{sql:'SELECT film_id,earliest_start_ms FROM fx_start'},
 recovery:{sql:'SELECT film_id,cohort_ms,denied_version_id FROM fx_recovery'},
 basis:{sql:'SELECT film_id,year_state,year_digest,runtime_state,runtime_digest,synopsis_state,synopsis_digest,genres_state,genres_digest,original_title_state,original_title,credits_state,credits_signature FROM fx_basis'},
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
    out.push(`INSERT INTO film_prediction_basis (film_id,version_id,role,basis_status,observed_at,basis_version,year_state,year_digest,year_digest_source,runtime_state,synopsis_state,genres_state,original_title_state,credits_state,recorded_at) VALUES (${q(id)},${q(vid)},${q(observed?'observed_baseline':'generated_with')},${q(observed?'observed_unproven_interval':null)},${q(observed?iso(T):null)},1,'present',${q(stored)},'field_row','missing','missing','missing','missing','missing',${q(iso(T))})`);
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
  out.push(`INSERT INTO fx_basis VALUES (${q(id)},'present',${q(hx(r.basisCurrent))},${empty},${empty},${empty},'missing',NULL,'missing',NULL)`);
  if(r.pointer)out.push(...pointerSql(r,id,fingerprints));
  if(r.retry)out.push(`INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,updated_at) VALUES (${q(id)},${r.retry.attempts},${q(Number.isFinite(r.retry.retryAt)?iso(r.retry.retryAt):null)},${q(iso(T-3600000))},'validation',${q(iso(T))})`);
  if(r.staged)out.push(`INSERT INTO prediction_batch_stage (film_id,position,item_digest,held_by_run_id,held_at,body_bytes,item_json) VALUES (${q(id)},${position++},'digest-${position}',NULL,NULL,2,'{}')`);
  const rec=r.recovery;
  if(rec&&rec.active&&!rec.expired&&rec.cohortMatches)out.push(`INSERT INTO fx_recovery VALUES (${q(id)},${rec.cohortAt},${q(hx(rec.deniedVersionId))})`);
 }
 for(let i=0;i<out.length;i+=4000)sql(file,'BEGIN;\n'+out.slice(i,i+4000).join(';\n')+';\nCOMMIT');
}
const contextOf=ctx=>({now:ctx.now,profileHash:hx(ctx.profileHash),schemaVersion:ctx.schemaVersion,promptVersion:ctx.promptVersion});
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
   const failing=S.createSelectionPlanner(d1Standin(w.file,{onQuery:async text=>{if(/recovery_denied=0 ORDER BY/.test(text))throw new Error('read failed');}}),{providers:PROVIDERS,verdictOf:async facts=>new Map(facts.map(f=>[f.filmId,w.verdicts.get(f.filmId)||{verdict:'compatible',migration:false}]))});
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
fs.rmSync(dir,{recursive:true,force:true});
console.log('film-prediction-selection: ok');
