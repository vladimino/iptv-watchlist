// AIR-877 / ADR 0243 decision 3 (slice S4 preparation): the minimal backfill operator package
// (`src/film-search-backfill.js`, MCP `film_search_backfill`) over the reconciler of AIR-663/AIR-876, on real SQLite
// (the sqlite3-CLI D1 stand-in) over the real migration chain. The maintenance gate is opened ONLY through the
// offline test slot (imported first); the shipped static gate stays closed. No Worker, production R2 or production
// D1 access: the in-memory bucket below stands in for the private R2 bucket the checkpoint port uses in production,
// and every page is one handler invocation exactly as an MCP call would be.
import './film-search-index-offline-mode.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {MemoryBucket} from './memory-bucket.mjs';

const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const B=await load('film-search-backfill.js');
const {FILM_SEARCH_INDEX_MAINTENANCE}=await load('film-search-index-writer.js');
const {buildFilmSearchRows,planFilmSearchReplace}=await load('domain/film-search-index.js');

assert.equal(FILM_SEARCH_INDEX_MAINTENANCE,false,'the shipped maintenance gate stays closed; this file opens only the offline test slot');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-search-backfill-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const exec=(file,text)=>{const r=sqlite(file,text);assert.equal(r.status,0,r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
function templateFile(name,upto){
 const file=path.join(root,name);
 const numbered=chain.map(n=>({n,number:Number(n.slice(0,4))})).filter(item=>upto===null||item.number<=upto);
 exec(file,numbered.map(item=>fs.readFileSync('migrations/'+item.n,'utf8')).join('\n'));
 return file;
}
const template=templateFile('template.sqlite',null);
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
let n=0;
function database(){
 const file=path.join(root,'e-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+BASELINE+"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;");
 return file;
}
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const T='2026-11-25T10:00:00.000Z',T1='2026-11-25T11:00:00.000Z',T2='2026-11-25T12:00:00.000Z',T3='2026-11-25T13:00:00.000Z';
const seedFilm=(file,id,originalTitle=null)=>exec(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ("+q(id)+",1,"+q('tmdb:'+id.split(':').at(-1))+","+q(originalTitle)+","+q(T)+");INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ("+q(id)+",'tmdb',"+q(id.split(':').at(-1))+",1,0,NULL);");
const sourceRow=(file,id,value,observedAt=T1)=>exec(file,"INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ("+q(id)+",'tmdb',"+q(value)+",'v1','null','hist-1',"+q(observedAt)+","+q(observedAt)+")");
const healthyRow=(file,id,value)=>exec(file,"INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES ("+q(id)+",'localization','provisional','tmdb','v1',NULL,"+q(value)+",NULL,0,'none',"+q(T1)+")");
const dimRow=(file,id)=>rows(file,"SELECT status,source,value,authority,updated_at FROM film_dimension WHERE dimension='localization' AND film_id="+q(id))[0]||null;
const revision=(file,id)=>Number(one(file,"SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id="+q(id)+"),0)")??0);
const bumpRevision=(file,id)=>exec(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',"+q(id)+",1,"+q(T2)+") ON CONFLICT(kind,id) DO UPDATE SET revision=canonical_revision.revision+1,updated_at=excluded.updated_at;");
const receiptsOf=(file,id)=>rows(file,"SELECT state,applied_revision FROM canonical_write_receipt WHERE operation='film_localization_reconcile' AND target_id="+q(id)+" ORDER BY applied_revision");
const ownerPayload=value=>JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T}});
const addOwner=(file,{key,link,value})=>exec(file,"INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',"+q(key)+","+q(ownerPayload(value))+","+q(link)+",'verified',1)");
async function seedIndex(file,id,input){
 const db=d1Standin(file),unit=buildFilmSearchRows({filmId:id,...input});
 await db.batch(planFilmSearchReplace(unit).map(item=>db.prepare(item.sql).bind(...item.params)));
 return unit;
}
const storedTerms=(file,id)=>rows(file,"SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id="+q(id)+" ORDER BY kind,term,name_id");
const storedSort=(file,id)=>rows(file,"SELECT sort_key,unnamed FROM film_search_sort WHERE film_id="+q(id))[0]||null;
const clock=()=>T3;
const call=(env,args,options={})=>B.handleFilmSearchBackfillTool(env,args,{now:clock,...options});
const pinsOfParity=body=>{const p=body.pins.start;return {expectedFilmPersonGeneration:p.filmPerson.generation,expectedSchemaVersion:p.filmPerson.version,expectedOwnerReviewGeneration:p.ownerReview.generation,expectedOwnerReviewWrites:p.ownerReview.writes};};
const pinsFlat=p=>({expectedFilmPersonGeneration:p.filmPersonGeneration,expectedSchemaVersion:p.schemaVersion,expectedOwnerReviewGeneration:p.ownerReviewGeneration,expectedOwnerReviewWrites:p.ownerReviewWrites});
async function parityOf(env){
 const r=await call(env,{mode:'parity'});
 assert.equal(r.status,200,JSON.stringify(r.body));
 return r.body;
}
async function applyAll(env,bucket,runId,{limit=3,writeCap=2}={}){
 const pages=[];let cursor='';
 for(let guard=0;guard<60;guard++){
  const par=await parityOf(env);
  const r=await call(env,{mode:'apply_page',confirmGo:true,runId,...(cursor?{after:cursor}:{}),...pinsOfParity(par),limit,writeCap});
  assert.equal(r.status,200,JSON.stringify(r.body));
  assert.ok(r.body.d1Queries<=r.body.d1QueryLimit,'a page stays inside the enforced meter: '+r.body.d1Queries);
  pages.push(r.body);
  cursor=r.body.cursor||cursor;
  if(r.body.stopped===null&&!r.body.hasMore)break;
  assert.ok(r.body.stopped===null||r.body.stopped==='write_cap'||r.body.stopped==='d1_query_budget','the loop only continues past write_cap/budget stops, got '+r.body.stopped);
  assert.ok(guard<59,'the apply loop converges');
 }
 return {pages,cursor};
}
async function statusAll(env,bucket,runId){
 const items=[];let cursor='';
 for(let guard=0;guard<20;guard++){
  const r=await call(env,{mode:'status',runId,...(cursor?{requestCursor:cursor}:{})});
  assert.equal(r.status,200,JSON.stringify(r.body));
  items.push(...r.body.items);
  cursor=r.body.nextCursor||cursor;
  if(!r.body.hasMore&&r.body.stopped===null)break;
  assert.ok(guard<19,'the status walk converges');
 }
 return items;
}

// ---- 1. The whole-catalog backfill loop to a complete zero parity, with concurrent writes between pages ----
const RUN='air877-s4-1';
{
 const file=database();
 const F1='film:tmdb:1',F2='film:tmdb:2',F3='film:tmdb:3',F4='film:tmdb:4',F5='film:tmdb:5',F6='film:tmdb:6';
 // 1: exact healthy. 2: healthy projection, missing index. 3: stale projection, no index.
 // 4: owner conflict with an exact index (held, never written). 5: owner conflict, missing index. 6: untitled.
 seedFilm(file,F1);sourceRow(file,F1,'Раз');healthyRow(file,F1,'Раз');await seedIndex(file,F1,{displayTitle:'Раз',originalTitle:null,aliases:[]});
 seedFilm(file,F2);sourceRow(file,F2,'Два');healthyRow(file,F2,'Два');
 seedFilm(file,F3);sourceRow(file,F3,'Три');
 seedFilm(file,F4,'Four Original');addOwner(file,{key:'a4',link:F4,value:'Alpha Four'});addOwner(file,{key:'b4',link:F4,value:'Beta Four'});await seedIndex(file,F4,{displayTitle:null,originalTitle:'Four Original',aliases:[]});
 seedFilm(file,F5,'Five Original');addOwner(file,{key:'a5',link:F5,value:'Alpha Five'});addOwner(file,{key:'b5',link:F5,value:'Beta Five'});
 seedFilm(file,F6);
 const bucket=new MemoryBucket();
 const env={DB:d1Standin(file),BUCKET:bucket};

 // Refusals write nothing: a read-only mode with a write argument, a missing confirmGo, wrong pins.
 const badParity=await call(env,{mode:'parity',confirmGo:true});
 assert.deepEqual([badParity.status,badParity.body.reason],[400,'invalid_arguments_for_read_only_mode']);
 const noGo=await call(env,{mode:'apply_page',runId:RUN});
 assert.deepEqual([noGo.status,noGo.body.reason,noGo.body.writes],[400,'confirm_required',0]);
 const par0=await parityOf(env);
 assert.deepEqual([par0.schemaState,par0.zeroDifferences,par0.indexStale,par0.projectionStale],[ 'present',false,4,1]);
 const wrongPins=await call(env,{mode:'apply_page',confirmGo:true,runId:RUN,...pinsOfParity(par0),expectedOwnerReviewGeneration:999,limit:3,writeCap:2});
 assert.deepEqual([wrongPins.status,wrongPins.body.reason,wrongPins.body.writes],[409,'pins_mismatch',0]);
 assert.deepEqual([bucket.objects.size,receiptsOf(file,F2).length,storedTerms(file,F2).length],[0,0,0],'a refused page writes nothing, in D1 or in the checkpoint');

 // Page 1 (limit 3, writeCap 2) examines 1,2,3 and stops at the write cap after 2 and 3.
 const par1=await parityOf(env);
 const page1=await call(env,{mode:'apply_page',confirmGo:true,runId:RUN,...pinsOfParity(par1),limit:3,writeCap:2});
 assert.equal(page1.status,200,JSON.stringify(page1.body));
 assert.deepEqual([page1.body.stopped,page1.body.cursor,page1.body.written.map(w=>w.filmId)],[ null,F3,[F2,F3]],'the write cap is reached exactly at the page end: no stop, but hasMore carries the continuation');
 assert.ok(!JSON.stringify(page1.body).includes('film-search-backfill/air-877/'+RUN+'/intents/'),'a response never carries an R2 key');
 assert.ok(page1.body.d1Queries<=page1.body.d1QueryLimit);

 // Concurrent writes between pages, under enabled maintenance semantics:
 //  - film 5 (not yet visited) gains an alias fact and a revision bump: the backfill must index the NEW authority;
 //  - film:tmdb:0 is admitted BEHIND the cursor with its exact unit already written (the admission writer's shape);
 //  - film:tmdb:7 is admitted AHEAD of the cursor with no unit yet (a pre-enable admission): the backfill repairs it.
 exec(file,"INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ("+q(F5)+",'alternative','Concurrent Alias',NULL);");
 bumpRevision(file,F5);
 const F0='film:tmdb:0',F7='film:tmdb:7';
 seedFilm(file,F0);sourceRow(file,F0,'Ноль');healthyRow(file,F0,'Ноль');await seedIndex(file,F0,{displayTitle:'Ноль',originalTitle:null,aliases:[]});
 seedFilm(file,F7);sourceRow(file,F7,'Семь');healthyRow(file,F7,'Семь');

 // Continue the same pages loop from the page-1 cursor with the SAME run id (intents/checkpoint continue).
 const pages=[page1.body];let cursor=page1.body.cursor;
 for(let guard=0;guard<20;guard++){
  const par=await parityOf(env);
  const r=await call(env,{mode:'apply_page',confirmGo:true,runId:RUN,after:cursor,...pinsOfParity(par),limit:3,writeCap:2});
  assert.equal(r.status,200,JSON.stringify(r.body));
  pages.push(r.body);cursor=r.body.cursor||cursor;
  if(r.body.stopped===null&&!r.body.hasMore)break;
  assert.ok(r.body.stopped===null||r.body.stopped==='write_cap'||r.body.stopped==='d1_query_budget',JSON.stringify(r.body));
  assert.ok(guard<19,'the loop converges');
 }
 const writtenFilms=pages.flatMap(p=>p.written.map(w=>w.filmId)).sort();
 assert.deepEqual(writtenFilms,[F2,F3,F5,F6,F7].sort(),'every stale Film is written exactly once across the pages');
 assert.ok(storedTerms(file,F5).some(row=>row.kind==='name'&&row.term==='concurrent alias'),'the concurrent alias was captured at visit time');
 assert.ok(storedTerms(file,F7).length>0,'the ahead-of-cursor admission was repaired');
 assert.deepEqual([receiptsOf(file,F0).length,revision(file,F0)],[0,0],'the behind-cursor admission was never rewritten by the backfill');
 assert.deepEqual([receiptsOf(file,F4).length,storedSort(file,F4)],[0,{sort_key:'four original',unnamed:0}],'the held conflict Film keeps its exact unit and no receipt');
 assert.equal(dimRow(file,F5),null,'the held projection of film 5 was never written by its index-only repair');

 // Complete parity: one full pin-stable walk is zero in every dimension (the held exact film included).
 const parEnd=await parityOf(env);
 assert.deepEqual([parEnd.complete,parEnd.orphansComplete,parEnd.zeroDifferences,parEnd.indexStale,parEnd.unavailable,parEnd.pinsStable,parEnd.projectionHeld],[true,true,true,0,0,true,2]);

 // Checkpoint: exactly the five applied intents under this run's prefix, every one settled applied.
 const keys=[...bucket.objects.keys()];
 assert.ok(keys.length>0&&keys.every(key=>key.startsWith('film-search-backfill/air-877/'+RUN+'/')),'every checkpoint object lives under the run prefix');
 const items=await statusAll(env,bucket,RUN);
 assert.equal(items.length,5);
 assert.ok(items.every(item=>item.recordedState==='applied'&&item.classification.state==='applied'&&item.version===2),JSON.stringify(items));
 assert.ok(!JSON.stringify(items).includes('Два'),'a status answer never carries a title value');

 // ---- 2. Restore: one Film back to its exact pre-image, the moved Film refused, then forward repair again ----
 const parR=await parityOf(env);
 const intent2=items.find(item=>item.filmId===F2);
 const wrongRestore=await call(env,{mode:'restore',confirmGo:true,runId:RUN,requestId:intent2.requestId,...pinsOfParity(parR),expectedSchemaVersion:999});
 assert.deepEqual([wrongRestore.status,wrongRestore.body.reason,wrongRestore.body.writes],[409,'pins_mismatch',0]);
 const revBefore=revision(file,F2);
 const restored=await call(env,{mode:'restore',confirmGo:true,runId:RUN,requestId:intent2.requestId,...pinsFlat((await call(env,{mode:'status',runId:RUN})).body.pins)});
 assert.deepEqual([restored.status,restored.body.state,restored.body.writes],[200,'restored',1],JSON.stringify(restored.body));
 assert.deepEqual([storedTerms(file,F2).length,storedSort(file,F2),dimRow(file,F2)?.value,revision(file,F2)],[0,null,'Два',revBefore+1],'the index pre-image is back, the healthy dimension row by the same token only gained the restore revision');
 const again=await call(env,{mode:'restore',confirmGo:true,runId:RUN,requestId:intent2.requestId,...pinsFlat((await call(env,{mode:'status',runId:RUN})).body.pins)});
 assert.deepEqual([again.status,again.body.alreadyApplied,again.body.writes],[200,true,0]);
 // A moved Film refuses its restore: film 3 moves after its backfill, its index stays byte-identical.
 const intent3=items.find(item=>item.filmId===F3);
 const before3=storedTerms(file,F3);
 exec(file,"INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ("+q(F3)+",'alternative','Moved Alias',NULL);");
 bumpRevision(file,F3);
 const movedRestore=await call(env,{mode:'restore',confirmGo:true,runId:RUN,requestId:intent3.requestId,...pinsFlat((await call(env,{mode:'status',runId:RUN})).body.pins)});
 assert.deepEqual([movedRestore.status,movedRestore.body.reason,movedRestore.body.writes],[409,'localization_restore_moved',0]);
 assert.deepEqual(storedTerms(file,F3),before3,'a refused restore writes nothing');
 // Forward repair: a fresh whole-catalog pass repairs the restored film 2 and the moved film 3 (new alias), same run.
 await applyAll(env,bucket,RUN,{limit:50,writeCap:25});
 const parFinal=await parityOf(env);
 assert.deepEqual([parFinal.zeroDifferences,parFinal.indexStale],[true,0]);
 assert.ok(storedTerms(file,F3).some(row=>row.term==='moved alias'));
 console.log('film-search-backfill main loop: pages='+pages.length+' final parity zero, queries/page='+pages.map(p=>p.d1Queries).join('+'));
}

// ---- 3. A lost reply after the commit: uncertain in the checkpoint, classified and settled by recover ----
{
 const file=database();
 const A='film:tmdb:11',Bf='film:tmdb:12';
 seedFilm(file,A);sourceRow(file,A,'Одиннадцать');healthyRow(file,A,'Одиннадцать');
 seedFilm(file,Bf);sourceRow(file,Bf,'Двенадцать');healthyRow(file,Bf,'Двенадцать');
 const bucket=new MemoryBucket();
 const db=d1Standin(file),real=db.batch.bind(db);let armed=true;
 db.batch=async statements=>{const result=await real(statements);if(armed&&statements.some(item=>/film_search_term/.test(item.text))){armed=false;throw new Error('D1_ERROR: network connection lost');}return result;};
 const env={DB:db,BUCKET:bucket};
 const par=await parityOf(env);
 const lost=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-lossy-1',...pinsOfParity(par),limit:10,writeCap:10});
 assert.equal(lost.status,200,JSON.stringify(lost.body));
 assert.deepEqual([lost.body.written.length,lost.body.uncertain.length,lost.body.cursor],[0,1,''],'the committed-but-unanswered write is uncertain and the cursor does not pass it');
 assert.ok(storedTerms(file,A).length>0,'the batch did commit before the reply was lost');
 const st=await call(env,{mode:'status',runId:'air877-lossy-1'});
 assert.deepEqual([st.body.items[0].recordedState,st.body.items[0].classification.state],[ 'unknown','applied']);
 const rec=await call(env,{mode:'recover',confirmGo:true,runId:'air877-lossy-1'});
 assert.deepEqual([rec.body.items[0].settled,rec.body.items[0].classification.state],[ 'applied','applied']);
 const st2=await call(env,{mode:'status',runId:'air877-lossy-1'});
 assert.equal(st2.body.items[0].recordedState,'applied','recover settled the classification durably');
 await applyAll({DB:d1Standin(file),BUCKET:bucket},bucket,'air877-lossy-1',{limit:10,writeCap:10});
 assert.equal((await parityOf({DB:d1Standin(file),BUCKET:bucket})).zeroDifferences,true);
}

// ---- 4. The per-invocation budget cuts a page honestly; the next page continues at the settled cursor ----
{
 const file=database();
 for(const [id,value] of [['film:tmdb:21','Двадцать один'],['film:tmdb:22','Двадцать два'],['film:tmdb:23','Двадцать три']]){seedFilm(file,id);sourceRow(file,id,value);healthyRow(file,id,value);}
 const bucket=new MemoryBucket();
 const env={DB:d1Standin(file),BUCKET:bucket};
 const par=await parityOf(env);
 const cut=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-budget-1',...pinsOfParity(par),limit:10,writeCap:10},{queryLimit:60});
 assert.equal(cut.status,200,JSON.stringify(cut.body));
 assert.ok(cut.body.d1Queries<=60,'the enforced meter never sends past the budget: '+cut.body.d1Queries);
 assert.ok(cut.body.stopped!==null,'a budget-cut page reports its stop, never a silent pass');
 const items=await statusAll(env,bucket,'air877-budget-1');
 assert.ok(items.every(item=>item.recordedState!=='recorded'),'no intent is left recorded-unsettled by a cut page: '+JSON.stringify(items.map(i=>i.recordedState)));
 await applyAll(env,bucket,'air877-budget-1',{limit:10,writeCap:10});
 assert.equal((await parityOf(env)).zeroDifferences,true);
}

// ---- 5. Dark gate: with maintenance closed the operator can write nothing (version 1 is refused at the checkpoint) ----
{
 const file=database();
 const id='film:tmdb:31';seedFilm(file,id);sourceRow(file,id,'Тридцать один');
 const bucket=new MemoryBucket();
 const env={DB:d1Standin(file),BUCKET:bucket};
 const slot=Symbol.for('iptv.film-search-index.offline-test-mode');
 try{
  globalThis[slot]=false;
  const dark=await call(env,{mode:'parity'});
  assert.deepEqual([dark.body.schemaState,dark.body.zeroDifferences,dark.body.examined],[ 'dark',false,0]);
  const par=dark.body;
  const pins={expectedFilmPersonGeneration:par.pins.start.filmPerson.generation,expectedSchemaVersion:par.pins.start.filmPerson.version,expectedOwnerReviewGeneration:par.pins.start.ownerReview.generation,expectedOwnerReviewWrites:par.pins.start.ownerReview.writes};
  const page=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-dark-1',...pins,limit:10,writeCap:10});
  assert.equal(page.status,200,JSON.stringify(page.body));
  assert.deepEqual([page.body.ok,page.body.written.length,page.body.stopped],[false,0,'localization_checkpoint_failed']);
  assert.equal(page.body.error.cause,'film_search_backfill_v1_out_of_scope','the version 1 intent is refused typed at record time');
  assert.deepEqual([bucket.objects.size,receiptsOf(file,id).length,storedTerms(file,id).length,dimRow(file,id)],[0,0,0,null],'dark means exactly nothing written: the stale projection was refused at the checkpoint before any batch');
 }finally{globalThis[slot]=true;}
}

// ---- 6. Partial schema: fail closed in parity and in the apply page, nothing recorded ----
{
 const file=database();
 exec(file,'DROP TABLE film_search_sort');
 const id='film:tmdb:41';seedFilm(file,id);sourceRow(file,id,'Сорок один');healthyRow(file,id,'Сорок один');
 const bucket=new MemoryBucket();
 const env={DB:d1Standin(file),BUCKET:bucket};
 const par=await call(env,{mode:'parity'});
 assert.deepEqual([par.status,par.body.reason],[503,'film_search_index_schema_inconsistent']);
 const page=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-partial-1',expectedFilmPersonGeneration:2,expectedSchemaVersion:Number(one(file,'SELECT version FROM schema_contract WHERE id=1')),expectedOwnerReviewGeneration:1,expectedOwnerReviewWrites:'open',limit:10,writeCap:10});
 assert.equal(page.status,200,JSON.stringify(page.body));
 assert.deepEqual([page.body.written.length,page.body.stopped],[0,'film_search_index_schema_inconsistent']);
 assert.deepEqual([bucket.objects.size,receiptsOf(file,id).length],[0,0]);
}
console.log('film-search-backfill: ok');
