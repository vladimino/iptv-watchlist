// AIR-808 S3.2b (ADR 0243 decision 3): the fenced canonical Film writers (mutateFilm, writeFilmFacts) maintain the derived search index unit in their OWN fenced batch, on the sqlite3-CLI D1
// stand-in over the real migration chain. No Worker, R2, TMDB or production access. The index is inert while its tables are absent; with the tables present the owner domain must be
// provably D1-authoritative, a partial schema fails closed, an owner conflict never indexes a lower tier, and an owner commit between plan and commit refuses the whole batch.
import './film-search-index-offline-mode.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm,mergeFilms,MUTATION_STATEMENT_CAP} from '../src/canonical-mutations.js';
import {writeFilmFacts} from '../src/canonical-film-writers.js';
import {filmSearchIndexReadback} from '../src/film-search-index-writer.js';
import {displayTitleOf,planFilmSearchIndexUnit} from '../src/film-search-index-unit.js';
import {fenced} from '../src/canonical-mutations.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-index-unit-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const T='2026-12-06T10:00:00.000Z';
const ID='film:tmdb:603';
const code=expected=>error=>error.code===expected;

const templates={};
function template(kind){
 if(templates[kind])return templates[kind];
 const file=path.join(root,'tpl-'+kind+'.sqlite');
 sqlite(file,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 if(kind!=='owner_r2')sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 if(kind==='absent')sqlite(file,'DROP TABLE film_search_term;DROP TABLE film_search_sort');
 if(kind==='partial')sqlite(file,'DROP TABLE film_search_sort');
 return templates[kind]=file;
}
let n=0;
function fresh(kind='present',options={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template(kind),file);
 const batches=[];
 const env={DB:d1Standin(file,{...options,onBatch:async statements=>{batches.push(statements.map(item=>item.text??item.sql));if(options.onBatch)await options.onBatch(statements);}})};
 return {file,env,batches};
}
const ownerEntry=(file,key,value,{link=ID,generation=1}={})=>sqlite(file,`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','${key}','${JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T}}).replace(/'/g,"''")}','${link}','verified',${generation})`);
const unitRows=(file,id=ID)=>({terms:rows(file,`SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id='${id}' ORDER BY kind,term,name_id`),sort:rows(file,`SELECT sort_key,unnamed FROM film_search_sort WHERE film_id='${id}'`)});
const seed=(env,extra={})=>mutateFilm(env,{id:ID,expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:extra.originalTitle,externalIds:[{scheme:'tmdb',value:'603',trusted:true}],aliases:extra.aliases||[]}});
const exact=async(env,input)=>(await filmSearchIndexReadback(env.DB,{filmId:ID,...input})).state;
const revision=file=>Number(rows(file,`SELECT revision FROM canonical_revision WHERE kind='film' AND id='${ID}'`)[0]?.revision??0);

// 1. Both index tables ABSENT: the writer path is the old one. No index statement, no owner read; the only added read is the schema presence read.
{
 const {file,env,batches}=fresh('absent');
 await seed(env,{originalTitle:'The Matrix',aliases:[{value:'Матрица'}]});
 assert.equal(batches.length,1);
 assert.equal(batches[0].some(text=>/film_search_|owner_review_/.test(text)),false,'no index and no owner-review statement');
 assert.equal(revision(file),1);
 assert.equal(rows(file,"SELECT COUNT(*) c FROM sqlite_master WHERE name LIKE 'film_search_%'")[0].c,0);
 assert.equal(await planFilmSearchIndexUnit(env,{id:ID,assertSql:fenced.assertSql}),null,'absent: null, nothing planned');
}

// 2. A PARTIAL schema fails closed with a typed refusal and writes nothing.
{
 const {file,env,batches}=fresh('partial');
 await assert.rejects(seed(env,{originalTitle:'The Matrix'}),code('film_search_index_schema_inconsistent'));
 assert.equal(batches.length,0,'no batch');
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film')[0].c,0,'no Film row');
}

// 3. Index PRESENT, owner domain NOT D1-authoritative: fail closed, nothing written (a lower tier is never indexed on missing proof).
{
 const {file,env,batches}=fresh('owner_r2');
 await assert.rejects(seed(env,{originalTitle:'The Matrix'}),code('localization_owner_unavailable'));
 assert.equal(batches.length,0);
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film')[0].c,0);
 for(const writes of ['frozen'])void writes;
}

// 4. Present and provable: the unit is written in the SAME batch as the Film, with the owner-review predicates, and equals the exact readback of the authority.
{
 const {file,env,batches}=fresh();
 await seed(env,{originalTitle:'The Matrix',aliases:[{value:'Матрица'},{value:'Neo'}]});
 assert.equal(batches.length,1,'one batch');
 const texts=batches[0];
 assert.equal(texts.some(text=>/INSERT INTO film_search_term/.test(text)),true,'term rows in the writer batch');
 assert.equal(texts.some(text=>/film_search_sort/.test(text)),true,'sort row in the writer batch');
 assert.equal(texts.some(text=>/owner_review_authority/.test(text)),true,'owner generation predicate in the writer batch');
 assert.equal(texts.some(text=>/film_redirect WHERE to_film_id IN/.test(text)),true,'redirect closure predicate in the writer batch');
 const bump=texts.findIndex(text=>/INSERT INTO canonical_revision/.test(text));
 assert.equal(bump>texts.findIndex(text=>/INSERT INTO film_search_sort|INSERT INTO film_search_term/.test(text)),true,'the revision bump follows the index unit');
 assert.equal(await exact(env,{displayTitle:null,originalTitle:'The Matrix',aliases:['Матрица','Neo']}),'exact');
 // a later write replaces the unit as a whole: a new original title leaves no stale row of the old one
 await mutateFilm(env,{id:ID,expectedRevision:1,at:T,film:{contractVersion:1,originalTitle:'Matrix Reloaded'}});
 assert.equal(await exact(env,{displayTitle:null,originalTitle:'Matrix Reloaded',aliases:['Матрица','Neo']}),'exact');
 assert.equal(unitRows(file).terms.some(row=>row.term==='reloaded'),true);
}

// 5. The display title is the authoritative resolution over OWNER evidence: one verified owner value is the title; two distinct values are an owner conflict (no title, neither value indexed).
{
 const {file,env}=fresh();
 ownerEntry(file,'tmdb_603','Матрица (владелец)');
 await seed(env,{originalTitle:'The Matrix'});
 assert.equal(await exact(env,{displayTitle:'Матрица (владелец)',originalTitle:'The Matrix',aliases:[]}),'exact','owner evidence is the title');
}
{
 const {file,env}=fresh();
 ownerEntry(file,'tmdb_603','Первое имя');
 ownerEntry(file,'tmdb_603_b','Второе имя');
 await seed(env,{originalTitle:'The Matrix'});
 assert.equal(await exact(env,{displayTitle:null,originalTitle:'The Matrix',aliases:[]}),'exact','conflict: no title, the other names stay');
 const terms=unitRows(file).terms.map(row=>row.term).join('|');
 assert.equal(/перв|втор/.test(terms),false,'neither conflicting owner value is indexed');
}

// 6. The owner-review fence rides in the batch: an owner commit between plan and commit refuses the WHOLE batch (no Film row, no index row).
{
 let moved=false;
 const holder={};
 const {file,env}=fresh('present',{onBatch:async()=>{}});
 // moves the generation at the moment the writer's batch is about to run: the predicate of the planned token must fail
 const wrapped={DB:{...env.DB,prepare:env.DB.prepare.bind(env.DB),batch:async statements=>{if(!moved){moved=true;sqlite(file,"UPDATE owner_review_authority SET generation=2 WHERE id=1");}return env.DB.batch(statements);},first:env.DB.first?.bind(env.DB),all:env.DB.all?.bind(env.DB),get:env.DB.get?.bind(env.DB)}};
 Object.assign(holder,wrapped);
 await assert.rejects(seed(wrapped,{originalTitle:'The Matrix'}),error=>error.code==='film_person_precondition'||error.code==='film_person_revision_conflict'||error.code==='film_person_fence');
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film')[0].c,0,'no Film row');
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film_search_term')[0].c,0,'no index row');
}

// 7. writeFilmFacts: the effective title of the localization sources THIS write adds (and the dimension row it writes) is indexed in the same batch; the owner tier still wins.
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 const facts=(over={})=>({id:ID,expectedRevision:1,at:T,requestId:'req-1',film:{contractVersion:1,originalTitle:'The Matrix',source:'tmdb'},localization:{sources:[{source:'tmdb',value:'Матрица',sourceVersion:'tmdb:2026-12',observedAt:T}]},...over});
 const done=await writeFilmFacts(env,facts());
 assert.equal(done.written,true);
 assert.equal(await exact(env,{displayTitle:'Матрица',originalTitle:'The Matrix',aliases:[]}),'exact');
 // an owner decision wins over the automatic source on the next write
 ownerEntry(file,'tmdb_603','Матрица (владелец)');
 await writeFilmFacts(env,facts({expectedRevision:2,requestId:'req-2',localization:{sources:[{source:'tmdb',value:'Матрица 2',sourceVersion:'tmdb:2026-12',observedAt:'2026-12-06T11:00:00.000Z'}]}}));
 assert.equal(await exact(env,{displayTitle:'Матрица (владелец)',originalTitle:'The Matrix',aliases:[]}),'exact');
}

// 8. The index unit is OUTSIDE the project statement cap (which bounds the writer's own statements): a body at the cap still commits with its unit.
{
 const {file,env,batches}=fresh();
 const aliases=Array.from({length:MUTATION_STATEMENT_CAP-10},(_,index)=>({value:'alias number '+index}));
 await seed(env,{originalTitle:'Cap',aliases});
 const own=batches[0].filter(text=>!/film_search_|owner_review_|to_film_id IN/.test(text)).length;
 assert.equal(own<=MUTATION_STATEMENT_CAP,true,'the writer\'s own statements stay within the cap');
 assert.equal(batches[0].length>own,true,'the index unit rides on top');
 assert.equal(await exact(env,{displayTitle:null,originalTitle:'Cap',aliases:aliases.map(item=>item.value)}),'exact');
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film_alias')[0].c,aliases.length);
}

// 9. Until the merge writers are wired (slice S3.3), a merge of an INDEXED Film fails closed on the Film foreign key and changes nothing.
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 await mutateFilm(env,{id:'film:tmdb:604',expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:'Another',externalIds:[{scheme:'tmdb',value:'604',trusted:true}]}});
 const before=JSON.stringify([rows(file,'SELECT * FROM film ORDER BY id'),rows(file,'SELECT * FROM film_search_term ORDER BY film_id,kind,term'),rows(file,'SELECT * FROM film_redirect')]);
 await assert.rejects(mergeFilms(env,{from:'film:tmdb:604',to:ID,expected:{from:1,to:1},at:T,evidence:{verified:true}}),code('film_person_reference'));
 assert.equal(JSON.stringify([rows(file,'SELECT * FROM film ORDER BY id'),rows(file,'SELECT * FROM film_search_term ORDER BY film_id,kind,term'),rows(file,'SELECT * FROM film_redirect')]),before,'nothing changed');
}

// 10. PURE: the display title resolution. One owner value, a conflict, the reviewed row and the automatic order, with the same resolver the projection uses.
{
 const token=values=>({values});
 const dims=[],sources=[{id:ID,source:'tmdb',value:'Авто',source_version:'v',provenance_json:null,observed_at:T}];
 assert.deepEqual(displayTitleOf(ID,{dimensions:dims,sources},token([])),{title:'Авто',tier:'automatic'});
 assert.equal(displayTitleOf(ID,{dimensions:dims,sources},token([{value:'Владелец',at:T}])).title,'Владелец');
 assert.deepEqual(displayTitleOf(ID,{dimensions:dims,sources},token([{value:'А',at:T},{value:'Б',at:T}])),{title:null,tier:'owner_conflict'});
 assert.equal(displayTitleOf(ID,{dimensions:[{id:ID,status:'reviewed',source:'dictionary',value:'Словарь',authority:null,updated_at:T}],sources},token([])).title,'Словарь','reviewed beats automatic');
 assert.equal(displayTitleOf(ID,{dimensions:[],sources:[]},token([])).title,null,'no input: no title');
}

// 11. AIR-808 S3.2b review P1.1: the projection-only bounds (16 owner rows, 32 ancestors, depth 8) are NOT Film invariants. A general writer serves a survivor BEYOND them (70 retired ids, 20
// owner rows, a redirect chain deeper than 8), proves the complete evidence in its own batch in provider-safe chunks, never refuses an unrelated edit, and a change of the evidence between plan
// and commit (a redirect added or removed, an owner commit) refuses the WHOLE batch with nothing written. The projection keeps its bounds.
{
 const retired=count=>Array.from({length:count},(_,k)=>'film:tmdb:'+(1000+k));
 const heavy=async(extra=0)=>{
  const world=fresh();
  await seed(world.env,{originalTitle:'The Matrix'});
  sqlite(world.file,retired(70).map(id=>`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${id}','${ID}','${T}')`).join(';\n'));
  const links=[ID,...retired(70)];
  for(let k=0;k<20+extra;k++)ownerEntry(world.file,'owner_'+String(k).padStart(2,'0'),k<20?'Матрица (владелец)':'Другое имя',{link:links[(k*7)%links.length]});
  return world;
 };
 const racing=(world,act)=>{let done=false;const db=world.env.DB;return {DB:{...db,prepare:db.prepare.bind(db),batch:async statements=>{if(!done&&statements.length>3){done=true;act();}return db.batch(statements);},first:db.first?.bind(db),all:db.all?.bind(db),get:db.get?.bind(db)}};};
 const edit=(env,over={})=>mutateFilm(env,{id:ID,expectedRevision:1,at:T,film:{contractVersion:1,originalTitle:'The Matrix',externalIds:[{scheme:'tmdb',value:'603',trusted:true}],aliases:[{kind:'alternative',value:'Matrix'}]},...over});
 const unchanged=(world,before)=>{
  assert.equal(revision(world.file),before.revision,'the Film revision did not move');
  assert.deepEqual(rows(world.file,'SELECT COUNT(*) c FROM film_alias')[0],before.aliases,'no alias written');
  assert.deepEqual(unitRows(world.file),before.unit,'the index unit did not move');
 };
 const snapshot=world=>({revision:revision(world.file),aliases:rows(world.file,'SELECT COUNT(*) c FROM film_alias')[0],unit:unitRows(world.file)});

 // beyond the projection bounds: an unrelated alias edit commits, the owner title wins, and the readback is exact
 {
  const world=await heavy();
  await edit(world.env);
  assert.equal(await exact(world.env,{displayTitle:'Матрица (владелец)',originalTitle:'The Matrix',aliases:['Matrix']}),'exact','70 retired ids and 20 owner rows do not refuse the edit');
  const last=world.batches.at(-1);
  assert.equal(last.filter(text=>/\(from_id,to_film_id\) IN \(VALUES/.test(text)).length,Math.ceil(70/40),'the 70 redirect edges are proved in chunks of 40');
  assert.equal(last.filter(text=>/generation<>\d+\) AND/.test(text)).length,Math.ceil(71/30),'the 71 links are proved in chunks of 30');
 }
 // writeFilmFacts on the same survivor
 {
  const world=await heavy();
  const done=await writeFilmFacts(world.env,{id:ID,expectedRevision:1,at:T,requestId:'req-heavy',film:{contractVersion:1,originalTitle:'The Matrix',source:'tmdb'},localization:{sources:[{source:'tmdb',value:'Матрица',sourceVersion:'tmdb:2026-12',observedAt:T}]}});
  assert.equal(done.written,true);
  assert.equal(await exact(world.env,{displayTitle:'Матрица (владелец)',originalTitle:'The Matrix',aliases:[]}),'exact','the same survivor through writeFilmFacts');
 }
 // an owner CONFLICT beyond the bound: no title, neither value indexed, the other names stay
 {
  const world=await heavy(1);
  await edit(world.env);
  assert.equal(await exact(world.env,{displayTitle:null,originalTitle:'The Matrix',aliases:['Matrix']}),'exact','21 owner rows with two distinct values are an owner conflict');
 }
 // a chain deeper than the projection depth (foreign keys off for the fixture only): the closure is still complete
 {
  const world=fresh();
  await seed(world.env,{originalTitle:'The Matrix'});
  const chainIds=Array.from({length:12},(_,k)=>'film:tmdb:'+(2000+k));
  sqlite(world.file,'PRAGMA foreign_keys=OFF;\n'+chainIds.map((id,k)=>`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${id}','${k===0?ID:chainIds[k-1]}','${T}')`).join(';\n'));
  ownerEntry(world.file,'deep_owner','Матрица (глубокий владелец)',{link:chainIds[11]});
  await edit(world.env);
  assert.equal(await exact(world.env,{displayTitle:'Матрица (глубокий владелец)',originalTitle:'The Matrix',aliases:['Matrix']}),'exact','an owner row 12 redirects away is found');
 }
 // a redirect ADDED between plan and commit (a merge into the closure) refuses the whole batch
 {
  const world=await heavy();
  const before=snapshot(world);
  await assert.rejects(edit(racing(world,()=>sqlite(world.file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:9999','${ID}','${T}')`))),error=>['film_person_precondition','film_person_revision_conflict','film_person_fence'].includes(error.code));
  unchanged(world,before);
 }
 // a redirect REMOVED between plan and commit refuses the whole batch
 {
  const world=await heavy();
  const before=snapshot(world);
  await assert.rejects(edit(racing(world,()=>sqlite(world.file,"DELETE FROM film_redirect WHERE from_id='film:tmdb:1005'"))),error=>['film_person_precondition','film_person_revision_conflict','film_person_fence'].includes(error.code));
  unchanged(world,before);
 }
 // an owner commit between plan and commit refuses the whole batch
 {
  const world=await heavy();
  const before=snapshot(world);
  await assert.rejects(edit(racing(world,()=>sqlite(world.file,"UPDATE owner_review_authority SET generation=2 WHERE id=1;UPDATE owner_review_entry SET generation=2"))),error=>['film_person_precondition','film_person_revision_conflict','film_person_fence'].includes(error.code));
  unchanged(world,before);
 }
}

fs.rmSync(root,{recursive:true,force:true});
console.log('film-search-index-unit: the fenced Film writers keep the search index unit in their own batch: inert while absent, fail closed on a partial schema or an unproven owner domain, owner evidence and conflicts resolved, owner fence in the batch, outside the project cap');
