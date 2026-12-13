// AIR-877 / ADR 0243 decision 3 (slice S4 preparation): the minimal backfill operator package
// (`src/film-search-backfill.js`, MCP `film_search_backfill`) over the reconciler of AIR-663/AIR-876, on real SQLite
// (the sqlite3-CLI D1 stand-in) over the real migration chain. The maintenance gate is opened ONLY through the
// real migrations (the AIR-877 stage 1 maintenance is unconditional). No Worker, production R2 or production
// D1 access: the in-memory bucket below stands in for the private R2 bucket the checkpoint port uses in production,
// and every page is one handler invocation exactly as an MCP call would be.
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
const {buildFilmSearchRows,planFilmSearchReplace}=await load('domain/film-search-index.js');


// AIR-877 stage 1: the static dark gate is retired, so the only 'index not maintainable' state left is a genuinely absent 0060 schema. The tests make it by renaming both
// tables away (and back), which the schema probe (pragma_table_info) sees exactly as a pre-0060 database.
const hideIndex=file=>exec(file,'ALTER TABLE film_search_term RENAME TO hidden_film_search_term;ALTER TABLE film_search_sort RENAME TO hidden_film_search_sort');
const hideSort=file=>exec(file,'ALTER TABLE film_search_sort RENAME TO hidden_film_search_sort');
const showSort=file=>exec(file,'ALTER TABLE hidden_film_search_sort RENAME TO film_search_sort');
const showIndex=file=>exec(file,'ALTER TABLE hidden_film_search_term RENAME TO film_search_term;ALTER TABLE hidden_film_search_sort RENAME TO film_search_sort');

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
const eventObjects=(bucket,runId,requestId)=>[...bucket.objects.keys()].filter(key=>key.startsWith('film-search-backfill/air-877/'+runId+'/events/'+requestId+'/')).length;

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
 db.batch=async statements=>{const result=await real(statements);if(armed&&statements.some(item=>/(INSERT INTO|DELETE FROM) film_search_term/.test(item.text))){armed=false;throw new Error('D1_ERROR: network connection lost');}return result;};
 const env={DB:db,BUCKET:bucket};
 const par=await parityOf(env);
 const lost=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-lossy-1',...pinsOfParity(par),limit:10,writeCap:10});
 assert.equal(lost.status,200,JSON.stringify(lost.body));
 assert.deepEqual([lost.body.written.length,lost.body.uncertain.length,lost.body.cursor],[0,1,''],'the committed-but-unanswered write is uncertain and the cursor does not pass it');
 assert.ok(storedTerms(file,A).length>0,'the batch did commit before the reply was lost');
 const st=await call(env,{mode:'status',runId:'air877-lossy-1'});
 assert.deepEqual([st.body.items[0].recordedState,st.body.items[0].classification.state],[ 'applied','applied'],'the settlement boundary re-reads the actual receipt and records the applied proof immediately, even though the write reply was lost');
 const rec=await call(env,{mode:'recover',confirmGo:true,runId:'air877-lossy-1'});
 assert.deepEqual([rec.body.items[0].settled,rec.body.items[0].classification.state],[undefined,'applied'],'recover has nothing left to settle');
 const st2=await call(env,{mode:'status',runId:'air877-lossy-1'});
 assert.equal(st2.body.items[0].recordedState,'applied');
 await applyAll({DB:d1Standin(file),BUCKET:bucket},bucket,'air877-lossy-1',{limit:10,writeCap:10});
 assert.equal((await parityOf({DB:d1Standin(file),BUCKET:bucket})).zeroDifferences,true);
}

// ---- 4. The per-invocation budget cuts a page honestly; an uncertain cut is resumed same-intent, never replanned ----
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
 // A cut may land inside the settlement boundary's receipt re-read, leaving the intent `recorded` against its
 // actual receipt — recoverable by classification (applied proof, or a live receipt to resume), never silent.
 assert.ok(items.every(item=>item.recordedState!=='recorded'||item.classification.state==='applied'||item.classification.receiptState!==null),'no intent is left without a recoverable classification: '+JSON.stringify(items.map(i=>[i.recordedState,i.classification.state,i.classification.receiptState])));
 if(cut.body.uncertain.length){
  // A cut after reservation: the recorded intent is resumed through its own receipt (at its due time when the
  // receipt is still backing off), never replaced by a fresh intent.
  const st=await call(env,{mode:'status',runId:'air877-budget-1'});
  const item=st.body.items.find(entry=>entry.requestId===cut.body.uncertain[0].requestId);
  assert.ok(item,'the uncertain intent is in the checkpoint');
  const dueAt=item.classification.nextAttemptAt&&item.classification.nextAttemptAt>T3?item.classification.nextAttemptAt:T3;
  const resumed=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-budget-1',requestId:item.requestId,...pinsFlat(st.body.pins)},{now:()=>dueAt});
  assert.equal(resumed.status,200,JSON.stringify(resumed.body));
  assert.ok(resumed.body.state==='applied'&&(resumed.body.writes===1||resumed.body.alreadyApplied===true),JSON.stringify(resumed.body));
 }
 await applyAll(env,bucket,'air877-budget-1',{limit:10,writeCap:10});
 assert.equal((await parityOf(env)).zeroDifferences,true);
}

// ---- 5. Schema absent (pre-0060): the operator can write nothing, whatever the page would classify ----
{
 const file=database();
 const id='film:tmdb:31';seedFilm(file,id);sourceRow(file,id,'Тридцать один');
 const bucket=new MemoryBucket();
 const env={DB:d1Standin(file),BUCKET:bucket};
 {
  hideIndex(file);
  const dark=await call(env,{mode:'parity'});
  assert.deepEqual([dark.body.schemaState,dark.body.zeroDifferences,dark.body.examined],[ 'absent',false,0]);
  const par=dark.body;
  const pins={expectedFilmPersonGeneration:par.pins.start.filmPerson.generation,expectedSchemaVersion:par.pins.start.filmPerson.version,expectedOwnerReviewGeneration:par.pins.start.ownerReview.generation,expectedOwnerReviewWrites:par.pins.start.ownerReview.writes};
  const page=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-dark-1',...pins,limit:10,writeCap:10});
  assert.deepEqual([page.status,page.body.reason,page.body.writes],[409,B.BACKFILL_INDEX_SCHEMA_ABSENT,0],'the absent schema refuses before any pass, whatever the page would classify');
  showIndex(file);
  assert.deepEqual([bucket.objects.size,receiptsOf(file,id).length,storedTerms(file,id).length,dimRow(file,id)],[0,0,0,null],'an absent schema means exactly nothing written');
 }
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
 assert.deepEqual([page.status,page.body.reason,page.body.writes],[503,'film_search_index_schema_inconsistent',0]);
 assert.deepEqual([bucket.objects.size,receiptsOf(file,id).length],[0,0]);
}
// ---- 7. HOLD P1.1: lost reservation reply (domain batch never ran) — due same-intent resume, fresh intent refused ----
{
 const file=database();
 const A='film:tmdb:51',Bf='film:tmdb:52';
 seedFilm(file,A);sourceRow(file,A,'Пятьдесят один');healthyRow(file,A,'Пятьдесят один');
 seedFilm(file,Bf);sourceRow(file,Bf,'Пятьдесят два');healthyRow(file,Bf,'Пятьдесят два');
 const bucket=new MemoryBucket();
 const db=d1Standin(file),real=db.batch.bind(db);let armed=true;
 // The reservation batch (INSERT receipt) commits; the domain batch (term writes, no receipt INSERT) is lost BEFORE it runs.
 db.batch=async statements=>{const texts=statements.map(item=>item.text||'');if(armed&&texts.some(t=>/(INSERT INTO|DELETE FROM) film_search_term/.test(t))&&!texts.some(t=>/INSERT INTO canonical_write_receipt/.test(t))){armed=false;throw new Error('D1_ERROR: lost before domain batch');}return real(statements);};
 const env={DB:db,BUCKET:bucket};
 const par=await parityOf(env);
 const lost=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-lostres-1',...pinsOfParity(par),limit:10,writeCap:10});
 assert.equal(lost.status,200,JSON.stringify(lost.body));
 assert.deepEqual([lost.body.written.length,lost.body.uncertain.length,lost.body.cursor],[0,1,''],'the lost reservation reply is uncertain and the cursor does not pass it');
 assert.equal(storedTerms(file,A).length,0,'the domain batch never ran');
 const receiptRows=rows(file,"SELECT state,attempts,next_attempt_at FROM canonical_write_receipt WHERE target_id="+q(A));
 assert.equal(receiptRows.length,1,'the reservation committed');
 assert.ok(['pending','failed','unknown'].includes(receiptRows[0].state),JSON.stringify(receiptRows));
 const st=await call(env,{mode:'status',runId:'air877-lostres-1'});
 const item=st.body.items.find(entry=>entry.filmId===A);
 assert.ok(item,'the intent is recorded');
 assert.deepEqual([item.recordedState,item.classification.state],[ 'unknown','not_applied']);
 assert.ok(item.classification.nextAttemptAt>T3,'the receipt is backing off at the page clock: '+item.classification.nextAttemptAt);
 const reqId=item.requestId;
 const early=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-lostres-1',requestId:reqId,...pinsFlat(st.body.pins)});
 assert.deepEqual([early.status,early.body.reason,early.body.writes],[409,'intent_in_flight',null],'before due the same intent cannot be resumed yet');
 assert.equal(Number(one(file,"SELECT attempts FROM canonical_write_receipt WHERE target_id="+q(A)+" ORDER BY attempts DESC LIMIT 1")),1,'no retry happened before due');
 const rec0=await call(env,{mode:'recover',confirmGo:true,runId:'air877-lostres-1'});
 assert.deepEqual([rec0.body.counts.inFlight,rec0.body.items[0].state],[1,'in_flight'],'recover reports in-flight without settling around it');
 const dueAt=item.classification.nextAttemptAt;
 const parDue=await parityOf(env);
 const fresh=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-lostres-1',...pinsOfParity(parDue),limit:10,writeCap:10},{now:()=>dueAt});
 assert.equal(fresh.status,200,JSON.stringify(fresh.body));
 assert.deepEqual([fresh.body.written.length,fresh.body.stopped,fresh.body.error?.cause],[0,'localization_checkpoint_failed','film_search_backfill_unsettled_intent'],'a fresh intent over the unsettled prior is refused at record time');
 const resumed=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-lostres-1',requestId:reqId,...pinsFlat(st.body.pins)},{now:()=>dueAt});
 assert.deepEqual([resumed.status,resumed.body.state,resumed.body.writes],[200,'applied',1],JSON.stringify(resumed.body));
 assert.ok(storedTerms(file,A).length>0,'the resumed exact intent landed its index unit');
 assert.equal(rows(file,"SELECT state FROM canonical_write_receipt WHERE target_id="+q(A)+" AND state='applied'").length,1);
 const again=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-lostres-1',requestId:reqId,...pinsFlat(st.body.pins)},{now:()=>dueAt});
 assert.deepEqual([again.status,again.body.alreadyApplied,again.body.writes],[200,true,0]);
 await applyAll({DB:d1Standin(file),BUCKET:bucket},bucket,'air877-lostres-1',{limit:10,writeCap:10});
 assert.equal((await parityOf({DB:d1Standin(file),BUCKET:bucket})).zeroDifferences,true);
}

// ---- 8. HOLD P1.1: stale pre-image — resume refuses typed, settles not_applied, then a fresh intent may repair ----
{
 const file=database();
 const C='film:tmdb:61';
 seedFilm(file,C);sourceRow(file,C,'Шестьдесят один');healthyRow(file,C,'Шестьдесят один');
 const bucket=new MemoryBucket();
 const db=d1Standin(file),real=db.batch.bind(db);let armed=true;
 // The reservation batch itself is lost before it runs: intent recorded, no receipt, no effect.
 db.batch=async statements=>{const texts=statements.map(item=>item.text||'');if(armed&&texts.some(t=>/INSERT INTO canonical_write_receipt/.test(t))){armed=false;throw new Error('D1_ERROR: lost at reservation');}return real(statements);};
 const env={DB:db,BUCKET:bucket};
 const par=await parityOf(env);
 const lost=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-stale-1',...pinsOfParity(par),limit:10,writeCap:10});
 assert.deepEqual([lost.body.written.length,lost.body.uncertain.length],[0,1]);
 assert.deepEqual([receiptsOf(file,C).length,storedTerms(file,C).length],[0,0]);
 const st=await call(env,{mode:'status',runId:'air877-stale-1'});
 const reqId=st.body.items[0].requestId;
 // The Film moves after the intent was recorded: its pre-image is stale.
 exec(file,"INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ("+q(C)+",'alternative','Moved Later',NULL);");
 bumpRevision(file,C);
 const refused=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-stale-1',requestId:reqId,...pinsFlat(st.body.pins)});
 assert.deepEqual([refused.status,refused.body.state,refused.body.recordedState,refused.body.writes],[200,'not_applied','not_applied',0],'a moved intent with no receipt settles definite not_applied without opening one: '+JSON.stringify(refused.body));
 assert.deepEqual([receiptsOf(file,C).length,storedTerms(file,C).length],[0,0],'no receipt was opened and no index row was written');
 const st2=await call(env,{mode:'status',runId:'air877-stale-1'});
 assert.equal(st2.body.items[0].recordedState,'not_applied','the refused resume settles the prior intent not_applied, freeing a fresh one');
 await applyAll(env,bucket,'air877-stale-1',{limit:10,writeCap:10});
 assert.ok(storedTerms(file,C).some(row=>row.term==='moved later'),'the fresh intent repaired the moved Film including the new alias');
 assert.equal((await parityOf(env)).zeroDifferences,true);
 // ONE effective disposition: after the fresh repair the old intent still counts terminal not_applied (raw
 // classification is diagnostic only), and repeated recover neither appends nor reopens it.
 const eventsBeforeStale=eventObjects(bucket,'air877-stale-1',reqId);
 const stFinal=await call(env,{mode:'status',runId:'air877-stale-1'});
 assert.equal(stFinal.body.counts.unknown,0,'no unresolved unknown remains in the run accounting');
 assert.deepEqual(stFinal.body.items.find(entry=>entry.requestId===reqId).disposition,'not_applied');
 await call(env,{mode:'recover',confirmGo:true,runId:'air877-stale-1'});
 assert.equal(eventObjects(bucket,'air877-stale-1',reqId),eventsBeforeStale,'repeated recover appends nothing to the terminal intent');
 assert.equal((await call(env,{mode:'status',runId:'air877-stale-1'})).body.items.find(entry=>entry.requestId===reqId).recordedState,'not_applied','the terminal checkpoint state is stable');
}

// ---- 9. HOLD P1.1: lost checkpoint settlement — D1 effect stands, recover settles it durably afterwards ----
{
 const file=database();
 const D='film:tmdb:71';
 seedFilm(file,D);sourceRow(file,D,'Семьдесят один');healthyRow(file,D,'Семьдесят один');
 class FlakyBucket extends MemoryBucket{
  constructor(){super();this.armed=true;}
  async put(key,body,options){if(this.armed&&key.includes('/events/')){this.armed=false;throw new Error('D1_ERROR: settlement lost');}return super.put(key,body,options);}
 }
 const bucket=new FlakyBucket();
 const env={DB:d1Standin(file),BUCKET:bucket};
 const par=await parityOf(env);
 const page=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-settle-1',...pinsOfParity(par),limit:10,writeCap:10});
 assert.equal(page.status,200,JSON.stringify(page.body));
 assert.deepEqual([page.body.written.map(w=>w.filmId),page.body.stopped,page.body.cursor],[ [D],'localization_checkpoint_settle_failed','']);
 assert.ok(storedTerms(file,D).length>0,'the D1 effect committed before the settlement was lost');
 const st=await call(env,{mode:'status',runId:'air877-settle-1'});
 assert.deepEqual([st.body.items[0].recordedState,st.body.items[0].classification.state],[ 'recorded','applied'],'the lost settlement leaves the intent recorded against an applied receipt');
 const rec=await call(env,{mode:'recover',confirmGo:true,runId:'air877-settle-1'});
 assert.equal(rec.body.items[0].settled,'applied');
 const st2=await call(env,{mode:'status',runId:'air877-settle-1'});
 assert.equal(st2.body.items[0].recordedState,'applied','recover completes the durable settlement without a second write');
 const resumed=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-settle-1',requestId:st2.body.items[0].requestId,...pinsFlat(st2.body.pins)});
 assert.deepEqual([resumed.status,resumed.body.alreadyApplied,resumed.body.writes],[200,true,0]);
 assert.equal((await parityOf(env)).zeroDifferences,true);
}

// ---- 10. HOLD P1.2: a real mid-page owner pin move stops the page AT the moved Film (pins supplied) ----
{
 const file=database();
 const F1='film:tmdb:81',F2='film:tmdb:82',F3='film:tmdb:83';
 seedFilm(file,F1);sourceRow(file,F1,'Восемьдесят один');healthyRow(file,F1,'Восемьдесят один');
 seedFilm(file,F2);sourceRow(file,F2,'Восемьдесят два');healthyRow(file,F2,'Восемьдесят два');
 addOwner(file,{key:'b82',link:F2,value:'Alpha Two'});
 seedFilm(file,F3);sourceRow(file,F3,'Восемьдесят три');healthyRow(file,F3,'Восемьдесят три');
 await seedIndex(file,F3,{displayTitle:'Восемьдесят три',originalTitle:null,aliases:[]});
 const bucket=new MemoryBucket();
 const db=d1Standin(file),realBatch=db.batch.bind(db);let armed=true;
 // A concurrent owner write lands between F2's receipt reservation and its domain batch: the reservation commits
 // under the page pins, then F2's owner evidence and the owner generation move before its batch runs.
 db.batch=async statements=>{
  const texts=statements.map(item=>item.text||'');
  const isReservation=armed&&texts.some(t=>/INSERT INTO canonical_write_receipt/.test(t)&&t.includes("'"+F2+"'"));
  const result=await realBatch(statements);
  if(isReservation){armed=false;exec(file,"UPDATE owner_review_entry SET payload_json="+q(ownerPayload('Beta Two'))+",generation=2 WHERE source_key='b82';UPDATE owner_review_authority SET generation=generation+1 WHERE id=1;");}
  return result;
 };
 const env={DB:db,BUCKET:bucket};
 const par=await parityOf(env);
 const page=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-pinmove-1',...pinsOfParity(par),limit:10,writeCap:10});
 assert.equal(page.status,200,JSON.stringify(page.body));
 assert.deepEqual([page.body.stopped,page.body.cursor,page.body.examined],[ 'localization_inputs_moved',F1,2],'the moved unit stops the page at its previous cursor, F3 unexamined');
 assert.deepEqual(page.body.written.map(w=>w.filmId),[F1]);
 assert.deepEqual(page.body.moved.map(m=>m.id),[F2]);
 assert.equal(storedTerms(file,F2).length,0,'the moved Film wrote nothing');
 // The refusal behind F2's intent is a live FAILED receipt (retryable, nonterminal): the checkpoint must NOT
 // read settled not_applied, and no fresh intent may overtake it until the receipt reaches a terminal state
 // through due same-intent resumes (bounded retries, then abandonment by the receipt protocol).
 assert.deepEqual(rows(file,"SELECT state FROM canonical_write_receipt WHERE target_id="+q(F2)).map(r=>r.state),['failed'],'the moved unit left a failed (retryable) receipt');
 const stMoved=await call(env,{mode:'status',runId:'air877-pinmove-1'});
 const movedItem=stMoved.body.items.find(entry=>entry.filmId===F2);
 assert.deepEqual([movedItem.recordedState,movedItem.classification.state,movedItem.classification.receiptState],[ 'unknown','not_applied','failed'],'checkpoint truth: unsettled behind a live failed receipt, never terminal not_applied');
 let disposed=false;
 for(let guard=0;guard<10&&!disposed;guard++){
  const st=await call(env,{mode:'status',runId:'air877-pinmove-1'});
  const item=st.body.items.find(entry=>entry.filmId===F2);
  const dueAt=item.classification.nextAttemptAt&&item.classification.nextAttemptAt>T3?item.classification.nextAttemptAt:T3;
  const r=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-pinmove-1',requestId:item.requestId,...pinsFlat(st.body.pins)},{now:()=>dueAt});
  if(r.body.state==='not_applied'&&r.body.recordedState==='not_applied')disposed=true;
  else assert.equal(r.status,409,JSON.stringify(r.body));
 }
 assert.ok(disposed,'due resumes retire the failed receipt to terminal abandonment, checkpoint settled not_applied only then');
 assert.deepEqual(rows(file,"SELECT state FROM canonical_write_receipt WHERE target_id="+q(F2)).map(r=>r.state),['abandoned'],'the actual receipt is terminally abandoned');
 await applyAll(env,bucket,'air877-pinmove-1',{limit:10,writeCap:10});
 assert.ok(storedTerms(file,F2).some(row=>row.term==='beta two'),'after pin refresh the moved Film is repaired under its new owner value');
 assert.equal((await parityOf(env)).zeroDifferences,true);
 const eventsBeforePinmove=eventObjects(bucket,'air877-pinmove-1',movedItem.requestId);
 const stPinFinal=await call(env,{mode:'status',runId:'air877-pinmove-1'});
 assert.equal(stPinFinal.body.counts.unknown,0,'the abandoned moved intent counts terminal, never unknown, after the fresh repair');
 assert.deepEqual(stPinFinal.body.items.find(entry=>entry.requestId===movedItem.requestId).disposition,'not_applied');
 await call(env,{mode:'recover',confirmGo:true,runId:'air877-pinmove-1'});
 assert.equal(eventObjects(bucket,'air877-pinmove-1',movedItem.requestId),eventsBeforePinmove,'repeated recover never reopens the terminal intent');
}

// ---- 11. HOLD P1.2: budget cuts keep the budget code through the cause chain (pre-record and post-reservation) ----
{
 const file=database();
 const id='film:tmdb:95';seedFilm(file,id);sourceRow(file,id,'Девяносто пять');healthyRow(file,id,'Девяносто пять');
 const bucket=new MemoryBucket();
 const env={DB:d1Standin(file),BUCKET:bucket};
 const pre=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-budgetpre-1',expectedFilmPersonGeneration:2,expectedSchemaVersion:Number(one(file,'SELECT version FROM schema_contract WHERE id=1')),expectedOwnerReviewGeneration:1,expectedOwnerReviewWrites:'open',limit:10,writeCap:10},{queryLimit:2});
 assert.deepEqual([pre.status,pre.body.reason,pre.body.writes],[503,'d1_query_budget',0],'a pre-record budget cut names the budget, never a wrapper code');
 assert.deepEqual([bucket.objects.size,receiptsOf(file,id).length],[0,0]);
}
{
 const file=database();
 const A='film:tmdb:96',Bf='film:tmdb:97';
 seedFilm(file,A);sourceRow(file,A,'Девяносто шесть');healthyRow(file,A,'Девяносто шесть');
 seedFilm(file,Bf);sourceRow(file,Bf,'Девяносто семь');healthyRow(file,Bf,'Девяносто семь');
 const bucket=new MemoryBucket();
 const env={DB:d1Standin(file),BUCKET:bucket};
 const par=await parityOf(env);
 const cut=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-budgetpost-1',...pinsOfParity(par),limit:10,writeCap:10},{queryLimit:40});
 assert.equal(cut.status,200,JSON.stringify(cut.body));
 assert.ok(cut.body.d1Queries<=40,'the meter never sends past the budget: '+cut.body.d1Queries);
 assert.deepEqual([cut.body.stopped,cut.body.error?.cause],['localization_checkpoint_settle_failed','d1_query_budget'],'a cut inside the settlement re-read stops as a failed durable settlement caused by the budget, never a silent pass: '+JSON.stringify(cut.body));
 assert.equal(cut.body.uncertain.length,1,'the cut Film is uncertain, not a normal continuation');
 assert.equal(cut.body.cursor,A);
 const st=await call(env,{mode:'status',runId:'air877-budgetpost-1'});
 const item=st.body.items.find(entry=>entry.requestId===cut.body.uncertain[0].requestId);
 assert.ok(item,'the uncertain intent is recorded');
 const dueAt=item.classification.nextAttemptAt&&item.classification.nextAttemptAt>T3?item.classification.nextAttemptAt:T3;
 const resumed=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-budgetpost-1',requestId:item.requestId,...pinsFlat(st.body.pins)},{now:()=>dueAt});
 assert.equal(resumed.status,200,JSON.stringify(resumed.body));
 assert.ok(resumed.body.state==='applied'&&(resumed.body.writes===1||resumed.body.alreadyApplied===true),JSON.stringify(resumed.body));
 await applyAll(env,bucket,'air877-budgetpost-1',{limit:10,writeCap:10});
 assert.equal((await parityOf(env)).zeroDifferences,true);
}

// ---- 12. HOLD P1.3: schema contract — a stored v2 restore/page refuses while the schema is partial (no maintenance state is left to roll back), read-only recovery remains ----
{
 const file=database();
 const E='film:tmdb:99';
 seedFilm(file,E);sourceRow(file,E,'Девяносто девять');healthyRow(file,E,'Девяносто девять');
 const bucket=new MemoryBucket();
 const env={DB:d1Standin(file),BUCKET:bucket};
 const par=await parityOf(env);
 const applied=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-dark-restore-1',...pinsOfParity(par),limit:10,writeCap:10});
 assert.equal(applied.body.written.length,1);
 const reqId=applied.body.written[0].requestId;
 const revBefore=revision(file,E),termsBefore=storedTerms(file,E).length,receiptsBefore=receiptsOf(file,E).length;
 {
  hideSort(file);
  const pinsNow=pinsFlat((await call(env,{mode:'status',runId:'air877-dark-restore-1'})).body.pins);
  const darkRestore=await call(env,{mode:'restore',confirmGo:true,runId:'air877-dark-restore-1',requestId:reqId,...pinsNow});
  assert.ok(darkRestore.status>=400&&darkRestore.body.ok===false,'a stored v2 restore is refused while the schema is partial (the index image it would restore cannot be read or proven)');
  showSort(file);
  assert.deepEqual([revision(file,E),storedTerms(file,E).length,receiptsOf(file,E).length],[revBefore,termsBefore,receiptsBefore],'no new receipt, revision or index effect while the schema is partial');
  hideSort(file);
  const darkPage=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-dark-restore-1',...pinsNow,limit:10,writeCap:10});
  assert.deepEqual([darkPage.status,darkPage.body.reason,darkPage.body.writes],[503,'film_search_index_schema_inconsistent',0],'a noop page with a partial schema cannot claim it processed a backfill');
  const darkResume=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-dark-restore-1',requestId:reqId,...pinsNow});
  assert.ok(darkResume.status===503&&darkResume.body.writes!==1,'resume of an applied receipt is refused (fail closed, no write) while the schema is partial: the index image cannot be proven');
  showSort(file);
  const okResume=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-dark-restore-1',requestId:reqId,...pinsFlat((await call(env,{mode:'status',runId:'air877-dark-restore-1'})).body.pins)});
  assert.deepEqual([okResume.status,okResume.body.state,okResume.body.alreadyApplied,okResume.body.writes],[200,'applied',true,0],'read-only recovery of the historical applied receipt is idempotent once the schema is whole');
 }
 const pinsLive=pinsFlat((await call(env,{mode:'status',runId:'air877-dark-restore-1'})).body.pins);
 const restored=await call(env,{mode:'restore',confirmGo:true,runId:'air877-dark-restore-1',requestId:reqId,...pinsLive});
 assert.deepEqual([restored.status,restored.body.state,restored.body.writes],[200,'restored',1]);
 assert.equal(storedTerms(file,E).length,0);
 {
  hideSort(file);
  const pinsDark=pinsFlat((await call(env,{mode:'status',runId:'air877-dark-restore-1'})).body.pins);
  const refused=await call(env,{mode:'restore',confirmGo:true,runId:'air877-dark-restore-1',requestId:reqId,...pinsDark});
  assert.ok(refused.status>=400&&refused.body.writes!==1,'a replay of the restore is refused (fail closed, no write) while the schema is partial');
  showSort(file);
  const pinsWhole=pinsFlat((await call(env,{mode:'status',runId:'air877-dark-restore-1'})).body.pins);
  const replay=await call(env,{mode:'restore',confirmGo:true,runId:'air877-dark-restore-1',requestId:reqId,...pinsWhole});
  assert.deepEqual([replay.status,replay.body.alreadyApplied,replay.body.writes],[200,true,0],'the already-restored replay is idempotent and read-only once the schema is whole');
 }
}
// ---- 13. Residual P1.1: due abandonment behind a moved image is terminal, exposed and settled — never in_flight ----
{
 const file=database();
 const G='film:tmdb:102';
 seedFilm(file,G);sourceRow(file,G,'Сто два');healthyRow(file,G,'Сто два');
 const bucket=new MemoryBucket();
 const db=d1Standin(file),real=db.batch.bind(db);let armed=true;
 db.batch=async statements=>{const texts=statements.map(item=>item.text||'');if(armed&&texts.some(t=>/(INSERT INTO|DELETE FROM) film_search_term/.test(t))&&!texts.some(t=>/INSERT INTO canonical_write_receipt/.test(t))){armed=false;throw new Error('D1_ERROR: lost before domain batch');}return real(statements);};
 const env={DB:db,BUCKET:bucket};
 const par=await parityOf(env);
 const lost=await call(env,{mode:'apply_page',confirmGo:true,runId:'air877-dueabandon-1',...pinsOfParity(par),limit:10,writeCap:10});
 assert.deepEqual([lost.body.uncertain.length,storedTerms(file,G).length],[1,0]);
 // The Film moves before the receipt is due: classification must expose the live receipt state on the moved branch.
 exec(file,"INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ("+q(G)+",'alternative','Moved Before Due',NULL);");
 bumpRevision(file,G);
 const st=await call(env,{mode:'status',runId:'air877-dueabandon-1'});
 const item=st.body.items.find(entry=>entry.filmId===G);
 assert.deepEqual([item.classification.state,item.classification.reason,item.classification.receiptState],['unknown','moved','unknown'],'moved image with a live unknown receipt, exposed as such');
 const dueAt=item.classification.nextAttemptAt;
 const resumed=await call(env,{mode:'resume_intent',confirmGo:true,runId:'air877-dueabandon-1',requestId:item.requestId,...pinsFlat(st.body.pins)},{now:()=>dueAt});
 assert.deepEqual([resumed.status,resumed.body.state,resumed.body.recordedState,resumed.body.writes],[200,'not_applied','not_applied',0],'due readback abandons the stale intent terminally — a completed disposition, not in_flight: '+JSON.stringify(resumed.body)+' receipts='+JSON.stringify(rows(file,"SELECT state,attempts,error_class FROM canonical_write_receipt WHERE target_id="+q(G))));
 assert.deepEqual(rows(file,"SELECT state FROM canonical_write_receipt WHERE target_id="+q(G)).map(r=>r.state),['abandoned'],'the actual receipt is terminally abandoned');
 assert.equal(storedTerms(file,G).length,0);
 await applyAll(env,bucket,'air877-dueabandon-1',{limit:10,writeCap:10});
 assert.ok(storedTerms(file,G).some(row=>row.term==='moved before due'),'after terminal disposition a fresh intent repairs the moved Film');
 assert.equal((await parityOf(env)).zeroDifferences,true);
 const eventsBeforeAbandon=eventObjects(bucket,'air877-dueabandon-1',item.requestId);
 const stAbandonFinal=await call(env,{mode:'status',runId:'air877-dueabandon-1'});
 assert.equal(stAbandonFinal.body.counts.unknown,0,'the abandoned intent counts terminal not_applied, never unknown, after repair');
 assert.deepEqual(stAbandonFinal.body.items.find(entry=>entry.requestId===item.requestId).disposition,'not_applied');
 await call(env,{mode:'recover',confirmGo:true,runId:'air877-dueabandon-1'});
 assert.equal(eventObjects(bucket,'air877-dueabandon-1',item.requestId),eventsBeforeAbandon,'repeated recover appends nothing to the abandoned intent');
}
console.log('film-search-backfill: ok');
