import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-877 S4 (Controller disposition D): the read/plan path of the reconciler (parity, dry run, apply planning) was reduced from 22-24 statements and binding round trips per Film
// to 12 statements in 6 round trips WITHOUT changing a classification, a plan, an input digest, an intent or a typed refusal. This test pins (1) the reduction as counted statements and
// round trips, (2) equivalence with an independent reference built from the full snapshot and the unmodified planner (no `facts`), over every Film shape, (3) the narrow snapshot
// against the full one, (4) the single-statement schema state in all three states and (5) the batch helper's two bindings. No production access; real SQLite over the real chain.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const R=await load('film-localization-reconciler.js');
const {readFilmSnapshot,readLocalizationSnapshot,LOCALIZATION_ROW}=await load('canonical-film-writers.js');
const {readOwnerReviewToken}=await load('film-owner-evidence.js');
const {projectionInputs,legacyCandidate}=await load('film-localization-projection.js');
const {planFilmSearchIndexUnit}=await load('film-search-index-unit.js');
const {filmSearchIndexSchemaState,filmSearchIndexSchemaStateOnce}=await load('film-search-index-writer.js');
const {readBatch}=await load('film-person-authority.js');
const {buildFilmSearchRows,planFilmSearchReplace}=await load('domain/film-search-index.js');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-parity-roundtrips-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);};
const chain=fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)).sort();
const template=path.join(root,'template.sqlite');
exec(template,chain.map(n=>fs.readFileSync('migrations/'+n,'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const T='2026-11-25T10:00:00.000Z';
const q=v=>v==null?'NULL':"'"+String(v).replace(/'/g,"''")+"'";
let count=0;
const database=()=>{
 const file=path.join(root,'d-'+(count++)+'.sqlite');fs.copyFileSync(template,file);
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 return file;
};
const film=(file,id,title=null)=>exec(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(id)},1,${q('tmdb:'+id.split(':').at(-1))},${q(title)},${q(T)});INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES (${q(id)},'tmdb',${q(id.split(':').at(-1))},1,0,NULL)`);
const source=(file,id,value)=>exec(file,`INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(id)},'tmdb',${q(value)},'v1','null','h',${q(T)},${q(T)})`);
const dimension=(file,id,value)=>exec(file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES (${q(id)},'localization','provisional','tmdb','v1',NULL,${q(value)},NULL,0,'none',${q(T)})`);
const alias=(file,id,value)=>exec(file,`INSERT INTO film_alias (film_id,kind,value) VALUES (${q(id)},'request',${q(value)})`);
const index=(file,id,input)=>{const unit=buildFilmSearchRows({filmId:id,...input});exec(file,planFilmSearchReplace(unit).map(item=>{let i=0;return item.sql.replace(/\?/g,()=>{const v=item.params[i++];return typeof v==='number'?String(v):q(v);});}).join(';\n'));};
const owner=(file,link,value,key)=>exec(file,`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',${q(key)},${q(JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T}}))},${q(link)},'verified',1)`);
const clock=()=>T;

// One catalog with every shape the classification distinguishes.
const SHAPES={
 stale:(f,id)=>{film(f,id);source(f,id,'Схватка');},                                          // projection stale + index stale
 noopExact:(f,id)=>{film(f,id);source(f,id,'Схватка');dimension(f,id,'Схватка');index(f,id,{displayTitle:'Схватка',originalTitle:null,aliases:[]});},
 indexOnly:(f,id)=>{film(f,id);source(f,id,'Схватка');dimension(f,id,'Схватка');},              // healthy projection, missing index
 aliases:(f,id)=>{film(f,id,'Heat');source(f,id,'Схватка');dimension(f,id,'Схватка');alias(f,id,'Alias 1');alias(f,id,'Alias 2');index(f,id,{displayTitle:'Схватка',originalTitle:'Heat',aliases:['Alias 1','Alias 2']});},
 extraRow:(f,id)=>{film(f,id);source(f,id,'Схватка');dimension(f,id,'Схватка');index(f,id,{displayTitle:'Схватка',originalTitle:null,aliases:[]});exec(f,`INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES ('gram','zzz',${q(id)},0,1)`);},
 owner:(f,id)=>{film(f,id);owner(f,id,'Жара','o1');},
 ownerConflict:(f,id)=>{film(f,id);owner(f,id,'Жара','c1');owner(f,id,'Зной','c2');index(f,id,{displayTitle:null,originalTitle:null,aliases:[]});},
 noSource:(f,id)=>{film(f,id,'Orig only');},
 // a stored provisional row of a source with NO source row, outranked by the tmdb source: a combined write that preserves the legacy candidate as a source row
 legacyCarry:(f,id)=>{film(f,id);source(f,id,'Схватка');exec(f,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES (${q(id)},'localization','provisional','watchlist','v1','null',${q('Из вишлиста')},NULL,0,'none',${q(T)})`);},
 // owner conflict (projection held) with an EMPTY index: an index-only write behind a held projection
 heldIndexStale:(f,id)=>{film(f,id);owner(f,id,'Жара','h1');owner(f,id,'Зной','h2');},
};
const file=database();
const ids=Object.keys(SHAPES).map((name,position)=>'film:tmdb:'+(100+position));
Object.values(SHAPES).forEach((setup,position)=>setup(file,ids[position]));
film(file,'film:tmdb:900');film(file,'film:tmdb:901');exec(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:901','film:tmdb:900',${q(T)})`);ids.push('film:tmdb:900','film:tmdb:901');

// ---- 1. Independent reference: the FULL snapshot, the unmodified planner (no facts: its own schema, alias, dimension and source reads) and the PREVIOUS overlay semantics (lossless legacy preservation),
// the stored index image read straight from SQLite, then the whole v2 intent (digest, request id, both projection images, both index images). The optimized path must equal it field for field. ----
const env={DB:d1Standin(file)};
const sqliteRows=text=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});assert.equal(r.status,0,r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const storedImageOf=id=>R.indexImageFromRows({terms:sqliteRows(`SELECT kind,term,name_id AS nameId,src_mask AS srcMask FROM film_search_term WHERE film_id=${q(id)}`),sort:(()=>{const row=sqliteRows(`SELECT sort_key AS sortKey,unnamed FROM film_search_sort WHERE film_id=${q(id)}`)[0];return row??null;})()});
const RUN='ref-run';
const referenceOf=async id=>{
 const snapshot=await readFilmSnapshot(env,id);
 if(snapshot.redirect||!snapshot.film)return {state:'absent'};
 const token=await readOwnerReviewToken(env,id);
 const plan=R.planLocalizationReconcile(snapshot,token,{id,at:T});
 // the previous overlay (indexOverlay of the reconciler before the optimization): the lossless legacy candidate and the dimension row the write adds
 let overlay=null;
 if(plan.state==='write'){
  const legacy=legacyCandidate(snapshot,new Set());
  overlay={sources:legacy?.lossless?[{source:legacy.source,value:legacy.value,sourceVersion:legacy.sourceVersion,provenanceJson:legacy.provenance,observedAt:legacy.observedAt}]:[],dimension:LOCALIZATION_ROW.row(plan.params)};
 }
 const unit=await planFilmSearchIndexUnit(env,{id,assertSql:sql=>sql,token,localization:overlay});
 const pre=storedImageOf(id),post=R.indexImageFromRows(unit.rows);
 const indexState=R.sameFilmSearchIndexImage(pre,post)?'exact':'stale';
 const outcome=R.reconcileOutcomeOf(plan,{state:indexState});
 const inputs=projectionInputs(snapshot,token,[]);
 const withIndex=plan.state==='write'||indexState==='stale';
 const base={id,inputs,preImage:plan.preImage,postImage:plan.state==='write'?plan.postImage:plan.preImage,at:T,plannedRevision:snapshot.revision,...(withIndex?{indexPreImage:pre,indexPostImage:post}:{})};
 const digest=await R.reconcileDigest(base);
 const requestId=await R.reconcileRequestId({runId:RUN,id,digest});
 const intent=withIndex?{version:2,id,runId:RUN,requestId,digest,at:T,plannedRevision:snapshot.revision,postRevision:snapshot.revision+1,inputs,preImage:base.preImage,postImage:base.postImage,indexPreImage:pre,indexPostImage:post}:null;
 return {state:'present',plan,inputs,unit,revision:snapshot.revision,indexState,outcome,intent,legacyPreserved:plan.changes?.some(change=>change.endsWith(':preserved'))??false};
};
const refs=new Map();
for(const id of ids){
 const ref=await referenceOf(id);
 refs.set(id,ref);
 const now=await R.readReconcileIntent(env,id,{runId:RUN,at:T});
 if(ref.state==='absent'){assert.equal(now.plan.state,'absent',id);assert.equal(now.intent,null,id);continue;}
 assert.deepEqual(now.plan,ref.plan,'the plan is identical to the full-snapshot plan: '+id);
 assert.equal(now.outcome,ref.outcome,'the combined outcome is identical: '+id);
 assert.deepEqual(now.index.preImage,storedImageOf(id),'the stored index image equals the one read straight from SQLite: '+id);
 assert.deepEqual(now.index.postImage,R.indexImageFromRows(ref.unit.rows),'the expected index image equals the unmodified planner with the previous overlay: '+id);
 assert.deepEqual(now.intent,ref.intent,'the v2 intent (digest, request id, projection and index pre/post images) is identical, field for field: '+id);
}
{
 const byShape=name=>refs.get(ids[Object.keys(SHAPES).indexOf(name)]);
 assert.equal(byShape('legacyCarry').legacyPreserved,true,'the catalog exercises the lossless legacy-candidate preservation');
 assert.equal(byShape('legacyCarry').plan.state,'write');
 assert.deepEqual([byShape('stale').outcome,byShape('indexOnly').outcome,byShape('noopExact').outcome,byShape('heldIndexStale').outcome,byShape('ownerConflict').outcome],['stale','index_stale','noop','index_stale','held']);
 assert.equal(byShape('heldIndexStale').plan.state,'held','a held projection with a stale index is an index-only write');
 assert.equal(byShape('stale').intent.version,2);assert.notDeepEqual(byShape('stale').intent.preImage,byShape('stale').intent.postImage,'a combined write binds different projection images');
 assert.deepEqual(byShape('indexOnly').intent.preImage,byShape('indexOnly').intent.postImage,'an index-only write binds equal projection images');
}

// ---- 2. Narrow snapshot == full snapshot on every field the reconcile consumes ----
for(const id of ids){
 const full=await readFilmSnapshot(env,id),narrow=await readLocalizationSnapshot(env,id);
 assert.deepEqual([narrow.film,narrow.redirect,narrow.revision,narrow.dimensions.localization??null,narrow.sources],[full.film,full.redirect,full.revision,full.dimensions.localization??null,full.sources],'narrow == full for '+id);
 assert.deepEqual(Object.keys(narrow.dimensions).filter(name=>name!=='localization'),[],'the identity and metadata dimensions are never read');
}

// ---- 3. Counted: statements and round trips per Film, and the classification the walk reports ----
const instrument=target=>{
 const inner=d1Standin(target),m={statements:0,roundTrips:0};
 const run=async(fn,n)=>{m.roundTrips++;m.statements+=n;return fn();};
 const wrap=prepared=>({bind:(...p)=>stmt(prepared.bind(...p)),first:()=>run(()=>prepared.first(),1),all:()=>run(()=>prepared.all(),1),run:()=>run(()=>prepared.run(),1)});
 const stmt=s=>({text:s.text,first:()=>run(()=>s.first(),1),all:()=>run(()=>s.all(),1),run:()=>run(()=>s.run(),1)});
 return {db:{prepare:sql=>wrap(inner.prepare(sql)),batch:statements=>run(()=>inner.batch(statements),statements.length)},m};
};
{
 const baselineFile=database(),one=database();SHAPES.stale(one,'film:tmdb:100');
 const a=instrument(baselineFile),b=instrument(one);
 await R.diagnoseFilmSearchParity({DB:a.db},{now:clock});
 const out=await R.diagnoseFilmSearchParity({DB:b.db},{now:clock});
 const perFilm={statements:b.m.statements-a.m.statements,roundTrips:b.m.roundTrips-a.m.roundTrips};
 // before AIR-877 S4 optimization (measured by scripts/film-search-parity-profile.mjs on the same fixture): 22 statements, 22 round trips per Film
 assert.deepEqual(perFilm,{statements:12,roundTrips:6},'one ordinary Film: 12 statements in 6 round trips (was 22 and 22)');
 assert.equal(out.maxQueriesPerFilm,6,'the meter counts a batch once, the real D1 rule');
 assert.deepEqual([out.indexStale,out.projectionStale],[1,1]);
}
{
 const report=await R.diagnoseFilmSearchParity(env,{now:clock});
 // the expected range counts come from the REFERENCE classification, never from the optimized reader
 const expect={examined:ids.length,indexStale:0,indexExact:0,projectionStale:0,projectionHeld:0,projectionNoop:0,absent:0};
 for(const [id,ref] of refs){
  if(ref.state==='absent'){expect.absent++;continue;}
  if(ref.plan.state==='write')expect.projectionStale++;else if(ref.plan.state==='held')expect.projectionHeld++;else expect.projectionNoop++;
  if(ref.indexState==='stale')expect.indexStale++;else expect.indexExact++;
 }
 assert.deepEqual({examined:report.examined,indexStale:report.indexStale,indexExact:report.indexExact,projectionStale:report.projectionStale,projectionHeld:report.projectionHeld,projectionNoop:report.projectionNoop,absent:report.absent},expect,'the walk classifies every Film exactly as the reference does');
 assert.equal(report.unavailable,0);
 assert.ok(expect.projectionHeld>=2&&expect.absent>=1&&expect.indexExact>=1&&expect.indexStale>=3&&expect.projectionStale>=2,'the catalog exercises held, redirect, exact, stale and combined writes');
}

// ---- 4. Schema state: one statement, three states ----
{
 const f=database();let seen=0;
 const both=async target=>{const [once,two]=[await filmSearchIndexSchemaStateOnce(d1Standin(target)),await filmSearchIndexSchemaState(d1Standin(target))];assert.equal(once,two,'the one-statement and the two-pragma state agree');return once;};
 const db=d1Standin(f,{onQuery:async()=>{seen++;}});
 assert.equal(await filmSearchIndexSchemaStateOnce(db),'present');assert.equal(seen,1,'one statement');
 seen=0;assert.equal(await filmSearchIndexSchemaState(db),'present');assert.equal(seen,2,'the writers keep two pragma_table_info probes');
 exec(f,'ALTER TABLE film_search_sort RENAME TO hidden_sort');
 assert.equal(await both(f),'inconsistent');
 exec(f,'ALTER TABLE film_search_term RENAME TO hidden_term');
 assert.equal(await both(f),'absent');
 exec(f,'ALTER TABLE hidden_term RENAME TO film_search_term;ALTER TABLE hidden_sort RENAME TO film_search_sort;DROP TABLE film_search_sort;CREATE TABLE film_search_sort (film_id TEXT PRIMARY KEY,sort_key TEXT,extra TEXT)');
 assert.equal(await both(f),'inconsistent','a table with other columns');
 await assert.rejects(()=>R.diagnoseFilmSearchParity({DB:d1Standin(f)},{now:clock}),error=>error.code==='film_search_index_schema_inconsistent','the typed refusal is unchanged');
}

// ---- 5. The batch helper: one binding call with db.batch, concurrent single reads without ----
{
 const f=database();film(f,'film:tmdb:1');
 const {db,m}=instrument(f);
 const rows=await readBatch(db,[['SELECT id FROM film WHERE id=?',['film:tmdb:1'],'one'],['SELECT id FROM film WHERE id=?',['film:tmdb:2'],'one'],['SELECT id FROM film',[],'many']]);
 assert.deepEqual([rows[0]?.id,rows[1],rows[2].length],['film:tmdb:1',null,1]);
 assert.deepEqual([m.roundTrips,m.statements],[1,3]);
 const plain={get:async(sql,params)=>({id:params[0]}),all:async()=>[{id:'x'}]};
 assert.deepEqual(await readBatch(plain,[['SELECT 1',['a'],'one'],['SELECT 2',[],'many']]),[{id:'a'},[{id:'x'}]],'a binding without batch answers each read on its own');
}
// ---- 6. Missing source storage behind a present index is a typed refusal, never an empty authority; the legacy (index absent) tolerance stays ----
{
 const f=database();film(f,'film:tmdb:700');source(f,'film:tmdb:700','Схватка');
 exec(f,'DROP TABLE film_localization_source');
 const dump=()=>String(sqliteSync([f,'.dump'],{encoding:'utf8',maxBuffer:1<<28}).stdout);
 const before=dump();
 const broken={DB:d1Standin(f)};
 await assert.rejects(()=>R.readReconcilePlan(broken,'film:tmdb:700',{at:T}),error=>error.code==='film_person_unavailable','planning refuses');
 const parity=await R.diagnoseFilmSearchParity(broken,{now:clock});
 assert.deepEqual([parity.failure,parity.examined,parity.zeroDifferences===true],['film_person_unavailable',0,false],'parity refuses and claims no zero');
 const log={records:[],settles:[]};
 const apply=await R.applyLocalizationReconcile(broken,{runId:'no-source',checkpoint:{record:async intent=>{log.records.push(intent);},settle:async()=>{}},now:clock});
 assert.deepEqual([apply.stopped,apply.written.length,apply.uncertain.length,log.records.length],['film_person_unavailable',0,0,0],'apply records no intent and writes nothing');
 assert.equal(dump(),before,'the database is byte-identical');
 // the supported legacy schema (both index tables absent): the old tolerance, a plan from the rows that exist
 exec(f,'ALTER TABLE film_search_term RENAME TO hidden_film_search_term;ALTER TABLE film_search_sort RENAME TO hidden_film_search_sort');
 const legacy=await R.readReconcilePlan({DB:d1Standin(f)},'film:tmdb:700',{at:T});
 assert.deepEqual([legacy.index,legacy.plan.state],[null,'noop'],'the legacy path keeps its tolerance for a missing optional source table (no source rows to project)');
}

// ---- 7. readBatch never turns a missing, failed or malformed per-statement result into an empty answer ----
{
 const stub=answers=>({prepare:()=>({bind:()=>({})}),batch:async()=>answers});
 const specs=[['SELECT 1',[],'one'],['SELECT 2',[],'many']];
 for(const [name,answers] of [['short',[{success:true,results:[]}]],['failed',[{success:true,results:[]},{success:false,results:[]}]],['no results',[{success:true,results:[]},{success:true}]],['hole',[{success:true,results:[]},null]],['not an array',{}]])
  await assert.rejects(()=>readBatch(stub(answers),specs),error=>error.code==='film_person_unavailable','refused: '+name);
 assert.deepEqual(await readBatch(stub([{success:true,results:[{a:1}]},{success:true,results:[]}]),specs),[{a:1},[]],'a well-formed answer is unchanged');
}
console.log('film-search-parity-roundtrips: ok');
