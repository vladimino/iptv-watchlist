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
const {readFilmSnapshot,readLocalizationSnapshot}=await load('canonical-film-writers.js');
const {readOwnerReviewToken}=await load('film-owner-evidence.js');
const {projectionInputs}=await load('film-localization-projection.js');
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
};
const file=database();
const ids=Object.keys(SHAPES).map((name,position)=>'film:tmdb:'+(100+position));
Object.values(SHAPES).forEach((setup,position)=>setup(file,ids[position]));
film(file,'film:tmdb:900');film(file,'film:tmdb:901');exec(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:901','film:tmdb:900',${q(T)})`);ids.push('film:tmdb:900','film:tmdb:901');

// ---- 1. Independent reference: the FULL snapshot, the unmodified planner (no facts, its own schema/alias/dimension/source reads), the same comparison ----
const env={DB:d1Standin(file)};
const referenceOf=async id=>{
 const snapshot=await readFilmSnapshot(env,id);
 if(snapshot.redirect||!snapshot.film)return {state:'absent'};
 const token=await readOwnerReviewToken(env,id);
 const plan=R.planLocalizationReconcile(snapshot,token,{id,at:T});
 // the unit planned the OLD way: its own schema, alias, dimension and source reads, no handed-over facts
 const unit=await planFilmSearchIndexUnit(env,{id,assertSql:sql=>sql,token});
 return {plan,inputs:projectionInputs(snapshot,token,[]),unit,revision:snapshot.revision};
};
for(const id of ids){
 const now=await R.readReconcilePlan(env,id,{at:T});
 const ref=await referenceOf(id);
 if(ref.state==='absent'){assert.equal(now.plan.state,'absent',id);continue;}
 assert.deepEqual(now.plan,ref.plan,'the plan is identical to the full-snapshot plan: '+id);
 assert.deepEqual(now.inputs,ref.inputs,'the resolver inputs (and so the intent digest) are identical: '+id);
 assert.equal(now.revision,ref.revision);
 // the index assessment against the reference unit when the plan writes nothing to the localization row (the overlay is then empty)
 if(now.plan.state!=='write')assert.deepEqual(now.index.rows,ref.unit.rows,'the expected index rows are identical: '+id);
 assert.equal(now.index.tier,ref.unit.tier,'the title tier is identical: '+id);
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
 // reference classification over the same catalog
 const expect={examined:ids.length,indexStale:0,projectionStale:0,projectionHeld:0,projectionNoop:0,absent:1};
 for(const id of ids){
  const ref=await referenceOf(id);
  if(ref.state==='absent'){continue;}
  const now=await R.readReconcilePlan(env,id,{at:T});
  if(now.plan.state==='write')expect.projectionStale++;else if(now.plan.state==='held')expect.projectionHeld++;else expect.projectionNoop++;
  if(now.index?.state==='stale')expect.indexStale++;
 }
 assert.deepEqual({examined:report.examined,indexStale:report.indexStale,projectionStale:report.projectionStale,projectionHeld:report.projectionHeld,projectionNoop:report.projectionNoop,absent:report.absent},expect,'the walk classifies every Film exactly as the plan does');
 assert.equal(report.indexStale+report.indexExact+report.absent+report.unavailable,report.examined);
 assert.ok(report.projectionHeld>=1&&report.absent>=1&&report.indexExact>=1&&report.indexStale>=1,'the catalog exercises held, redirect, exact and stale');
}

// ---- 4. Schema state: one statement, three states ----
{
 const f=database();let seen=0;
 const both=async target=>{const [once,three]=[await filmSearchIndexSchemaStateOnce(d1Standin(target)),await filmSearchIndexSchemaState(d1Standin(target))];assert.equal(once,three,'the one-statement and the three-statement state agree');return once;};
 const db=d1Standin(f,{onQuery:async()=>{seen++;}});
 assert.equal(await filmSearchIndexSchemaStateOnce(db),'present');assert.equal(seen,1,'one statement');
 seen=0;assert.equal(await filmSearchIndexSchemaState(db),'present');assert.equal(seen,3,'the writers keep the audited three-statement form');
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
console.log('film-search-parity-roundtrips: ok');
