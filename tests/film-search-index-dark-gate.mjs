// AIR-808 dark compatibility gate (ADR 0243): while the static gate of src/film-search-index-writer.js is closed (the shipped state), migration 0060 can be applied without any writer
// changing behavior. For every deployed writer path that plans the search index unit (mutateFilm, writeFilmFacts, recordLocalizationSources, writeFilmLocalizationProjection), on the
// sqlite3-CLI D1 stand-in over the real migration chain, the statements and the reads are IDENTICAL with the tables absent, both present or partial: no index planning, no owner
// evidence read for the index, no term or sort write, no refusal because of a partial schema; the index tables stay empty. The active path has its own offline tests behind the
// explicit offline test mode (tests/film-search-index-offline-mode.mjs), which this file deliberately does not import. No production access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm,mutatePerson,mergeFilms,MUTATION_STATEMENT_CAP} from '../src/canonical-mutations.js';
import {receiptedWrite,requestIdOf,digestOf} from '../src/canonical-receipts.js';
import {recordLocalizationSources} from '../src/localization-sources.js';
import {writeFilmLocalizationProjection,readProjectionInputs} from '../src/film-localization-projection.js';
import {filmSearchIndexReadback} from '../src/film-search-index-writer.js';
import {displayTitleOf,planFilmSearchIndexUnit} from '../src/film-search-index-unit.js';
import {fenced} from '../src/canonical-mutations.js';
import {writeFilmFacts} from '../src/canonical-film-writers.js';
import {admitRatedFilm} from '../src/film-admission.js';
import {filmSearchIndexMaintenanceActive,FILM_SEARCH_INDEX_MAINTENANCE} from '../src/film-search-index-writer.js';
import {closeFilmSearchGate} from '../scripts/bundle-scope.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-index-unit-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
const T='2026-12-06T10:00:00.000Z';
const ID='film:tmdb:603';
const code=expected=>error=>error.code===expected;

const seed=(env,extra={})=>mutateFilm(env,{id:ID,expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:extra.originalTitle,externalIds:[{scheme:'tmdb',value:'603',trusted:true}],aliases:extra.aliases||[]}});
const src=(source,value,extra={})=>({source,value,sourceVersion:'v1',provenance:{query:'label'},observedAt:'2026-12-06T09:00:00.000Z',...extra});
// Schemas: the REAL v59 chain (before 0060) and the real chain through 0060 to v67. `owner` 'd1' (the owner-review domain open) or 'r2' (it is not: the existing owner_r2 shape).
const LEGACY_LAST=59;
const templates={};
function template(kind,owner){
 const key=kind+'/'+owner;
 if(templates[key])return templates[key];
 const file=path.join(root,'tpl-'+kind+'-'+owner+'.sqlite');
 const numbered=chain.map(name=>({name,number:Number(name.slice(0,4))}));
 const upTo=kind==='v59'?numbered.filter(item=>item.number<=LEGACY_LAST):numbered;
 assert.ok(kind!=='v59'||!upTo.some(item=>item.number>=60),'the legacy fixture is the chain through v59');
 // The real 0060 is applied on top of the v59 fixture, then the chain continues to v67 (not a full chain with dropped tables).
 const first=upTo.filter(item=>item.number<=LEGACY_LAST);
 sqlite(file,first.map(item=>fs.readFileSync('migrations/'+item.name,'utf8')).join('\n'));
 sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 if(owner==='d1')sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 sqlite(file,BASELINE);
 for(const item of upTo.filter(item=>item.number>LEGACY_LAST))sqlite(file,fs.readFileSync('migrations/'+item.name,'utf8'));
 if(kind==='v67partial')sqlite(file,'DROP TABLE film_search_sort');
 if(kind==='v59')assert.equal(rows(file,"SELECT COUNT(*) c FROM sqlite_master WHERE name IN ('film_search_term','film_search_sort')")[0].c,0,'v59 has no index tables');
 if(kind==='v67')assert.equal(rows(file,"SELECT COUNT(*) c FROM sqlite_master WHERE name IN ('film_search_term','film_search_sort')")[0].c,2,'v67 has both index tables');
 return templates[key]=file;
}
let n=0;
// A tracer records every bound batch statement and every read with its BOUND values.
function traced(kind,owner='d1'){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template(kind,owner),file);
 const base=d1Standin(file);
 const reads=[],batches=[];
 const prepare=sql=>{const prepared=base.prepare(sql);
  // The ACTUAL bound statement is returned (text and params kept for batch()); its direct first/all/run record the SQL and bound values.
  const record=(statement,params)=>{statement.__sql=sql;statement.__params=params;for(const method of ['first','all','run']){const original=statement[method]?.bind(statement);if(original)statement[method]=(...a)=>{reads.push([sql,params]);return original(...a);};}return statement;};
  const direct=method=>(...a)=>{reads.push([sql,[]]);return prepared[method](...a);};
  return {bind:(...params)=>record(prepared.bind(...params),params),first:direct('first'),all:direct('all'),run:direct('run')};};
 const DB={...base,prepare,batch:async list=>{batches.push(list.map(item=>[item.__sql??item.text??item.sql,item.__params??[]]));return base.batch(list);}};
 return {file,env:{DB},reads,batches};
}
const revisionOf=(file,id)=>Number(rows(file,`SELECT revision r FROM canonical_revision WHERE kind='film' AND id='${id}'`)[0]?.r??0);
// The canonical rows and revision a writer left, for every canonical table of v59 (the same list on every schema).
let canonicalTables=null;
function canonical(file){
 canonicalTables||=rows(template('v59','d1'),"SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'film%' OR name LIKE 'canonical_%') ORDER BY name").map(row=>row.name).filter(name=>!/^film_search_/.test(name));
 const out={};
 for(const name of canonicalTables){
  // The columns of v59 only: later migrations add unrelated columns (not part of this proof).
  const columns=rows(template('v59','d1'),`SELECT name FROM pragma_table_info('${name}')`).map(row=>row.name);
  out[name]=rows(file,`SELECT ${columns.map(column=>'"'+column+'"').join(',')} FROM ${name} ORDER BY ${columns.map(column=>'"'+column+'"').join(',')}`);
 }
 return out;
}
const outcomeOf=async run=>{try{return {ok:await run()};}catch(error){if(process.env.DARK_DEBUG)console.error(error);return {error:String(error.code||error.message)};}};
const calls={
 mutateFilm:(env,rev)=>mutateFilm(env,{id:ID,expectedRevision:rev,at:T,film:{contractVersion:1,originalTitle:'The Matrix',externalIds:[{scheme:'tmdb',value:'603',trusted:true}],aliases:[{kind:'alternative',value:'Matrix'}]}}),
 writeFilmFacts:(env,rev)=>writeFilmFacts(env,{id:ID,expectedRevision:rev,at:T,requestId:'dark-facts',film:{contractVersion:1,originalTitle:'The Matrix',source:'tmdb'},localization:{sources:[{source:'tmdb',value:'Матрица',sourceVersion:'v1',provenance:{query:'label'},observedAt:'2026-12-06T09:00:00.000Z'}]}}),
 admitRatedFilm:(env,rev)=>admitRatedFilm(env,{receiptKey:'tmdb_603',receipt:{tmdb:'603',sourceCode:'sc603',archiveSha256:'a'.repeat(64),title:'The Matrix',year:1999,filmPath:'/film/x/',verifiedAt:'2026-11-01T09:00:00.000Z'},expectedRevision:rev,at:T,requestId:'dark-admit'}),
 recordLocalizationSources:(env,rev)=>recordLocalizationSources(env,{kind:'film',id:ID,at:T,expectedRevision:rev,requestId:'dark-sources',sources:[src('wikidata','Матрица')]}),
 writeFilmLocalizationProjection:async(env,rev)=>{const sources=[src('tmdb','Матрица ТМДБ')];return writeFilmLocalizationProjection(env,{id:ID,expectedRevision:rev,at:T,requestId:'dark-projection',sources,inputs:await readProjectionInputs(env,ID,sources)});},
};
// The receipt path through the shared receiptedWrite (the helper the receipted-writer suite uses), for the ordinary Film writer.
const receipted=async(env,rev)=>{
 const requestId=await requestIdOf({origin:'epg',operation:'film_mutation',source:{scenario:'dark-gate'}});
 return receiptedWrite(env,{requestId,operation:'film_mutation',origin:'epg',target:{kind:'film',id:ID},expectedRevision:rev,digest:await digestOf({scenario:'dark-gate'}),now:()=>T},{
  atomic:true,
  run:({requestId:id,attempt,target})=>mutateFilm(env,{id:ID,expectedRevision:rev,at:T,receiptMark:{requestId:id,attempt,now:T,target},film:{contractVersion:1,originalTitle:'The Matrix',externalIds:[{scheme:'tmdb',value:'603',trusted:true}]}}),
  readback:async()=>null,
 });
};
const allCalls={...calls,receiptedMutateFilm:receipted};

// 0. The shipped gate is closed and static.
assert.equal(FILM_SEARCH_INDEX_MAINTENANCE,false,'the static gate is closed');
assert.equal(filmSearchIndexMaintenanceActive(),false,'maintenance is dark in this process');

// 1. Every writer path, on the real v59 fixture and on v67 (0060 applied for real, both tables) and on v67 with a partial index schema, with the owner domain open or not: the same bound batches, the same bound reads,
// the same outcome, the same canonical rows and revision; the index tables are empty. Ordinary Film writers are not blocked when the owner domain is not D1; the projection keeps its own owner requirement.
for(const owner of ['d1','r2'])for(const name of Object.keys(allCalls)){
 const runs={};
 for(const kind of ['v59','v67','v67partial']){
  const w=traced(kind,owner);
  const seeded=await outcomeOf(()=>seed(w.env,{originalTitle:'The Matrix'}));
  const rev=revisionOf(w.file,ID);
  w.batches.length=0;w.reads.length=0;
  const outcome=await outcomeOf(()=>allCalls[name](w.env,rev));
  runs[kind]={seeded:Object.keys(seeded),outcome:outcome.error?{error:outcome.error}:{ok:true},batches:JSON.parse(JSON.stringify(w.batches)),reads:JSON.parse(JSON.stringify(w.reads)),rows:canonical(w.file),revision:revisionOf(w.file,ID)};
  if(kind==='v67'){
   assert.equal(rows(w.file,'SELECT COUNT(*) c FROM film_search_term')[0].c,0,name+'/'+owner+': v67 has no term row');
   assert.equal(rows(w.file,'SELECT COUNT(*) c FROM film_search_sort')[0].c,0,name+'/'+owner+': v67 has no sort row');
  }
  if(kind==='v67partial')assert.equal(rows(w.file,'SELECT COUNT(*) c FROM film_search_term')[0].c,0,name+'/'+owner+': partial: no term row');
 }
 const label=name+'/'+owner;
 if(owner==='d1')assert.equal(runs.v59.outcome.ok,true,label+': the writer commits on the legacy schema');
 if(owner==='r2'&&name!=='writeFilmLocalizationProjection'&&name!=='recordLocalizationSources')assert.equal(runs.v59.outcome.ok,true,label+': an ordinary Film writer is not blocked when the owner domain is not D1');
 if(owner==='r2'&&name==='writeFilmLocalizationProjection')assert.deepEqual(runs.v59.outcome,{error:'localization_owner_unavailable'},label+': the projection keeps its own owner requirement');
 for(const kind of ['v67','v67partial']){
  assert.deepEqual(runs[kind].outcome,runs.v59.outcome,label+' '+kind+': the same outcome as the legacy schema');
  assert.deepEqual(runs[kind].batches,runs.v59.batches,label+' '+kind+': the very same bound batches as the legacy schema');
  assert.deepEqual(runs[kind].reads,runs.v59.reads,label+' '+kind+': the very same bound reads (no schema probe, name or owner evidence read for the index)');
  assert.deepEqual(runs[kind].revision,runs.v59.revision,label+' '+kind+': the same canonical revision');
  assert.deepEqual(runs[kind].rows,runs.v59.rows,label+' '+kind+': the same canonical rows');
 }
 assert.equal(runs.v59.batches.flat().some(([text])=>/film_search_/.test(text)),false,label+': the legacy batch names no index table');
 if(runs.v59.outcome.ok)assert.ok(runs.v59.reads.some(([,params])=>params.length>0),label+': the tracer records BOUND direct reads');
}

// 2. A merge at v59 and at v67 (both tables, partial): the legacy merge, no index or merged-name statement, empty index, normal outcome and canonical rows.
{
 const runs={};
 for(const kind of ['v59','v67','v67partial']){
  const w=traced(kind);
  await seed(w.env,{originalTitle:'The Matrix'});
  await mutateFilm(w.env,{id:'film:tmdb:604',expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:'Reloaded',externalIds:[{scheme:'tmdb',value:'604',trusted:true}]}});
  w.batches.length=0;w.reads.length=0;
  await mergeFilms(w.env,{from:'film:tmdb:604',to:ID,expected:{from:revisionOf(w.file,'film:tmdb:604'),to:revisionOf(w.file,ID)},at:T,evidence:{verified:true}});
  runs[kind]={batches:JSON.parse(JSON.stringify(w.batches)),reads:JSON.parse(JSON.stringify(w.reads)),rows:canonical(w.file)};
  assert.equal(w.batches.flat().some(([text])=>/film_search_|merged_title|merged_owner_candidate/.test(text)),false,kind+': the merge writes no index or merged-name statement');
  assert.equal(rows(w.file,"SELECT COUNT(*) c FROM film_alias WHERE kind LIKE 'merged_%'")[0].c,0,kind+': no merged-name alias');
  if(kind!=='v59')assert.equal(rows(w.file,'SELECT COUNT(*) c FROM film_search_term')[0].c,0,kind+': no term row after the merge');
 }
 for(const kind of ['v67','v67partial']){
  assert.deepEqual(runs[kind].batches,runs.v59.batches,kind+': the merge batches equal the legacy ones');
  assert.deepEqual(runs[kind].reads,runs.v59.reads,kind+': the merge reads equal the legacy ones');
  assert.deepEqual(runs[kind].rows,runs.v59.rows,kind+': the merge leaves the same canonical rows');
 }
}

// 3. No override in the deployed code: only the seam knows the slot; nothing in src or the Worker bundle imports the offline mode or sets the slot; the gate reads no environment.
{
 const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(dir+'/'+entry.name):[dir+'/'+entry.name]);
 const sources=[...walk('src'),...walk('public')].filter(file=>/\.(m?js|html)$/.test(file));
 const referencing=sources.filter(file=>/offline-test-mode|film-search-index-offline-mode/.test(fs.readFileSync(file,'utf8')));
 assert.deepEqual(referencing,['src/film-search-index-writer.js'],'only the gate itself names the offline slot');
 const text=fs.readFileSync('src/film-search-index-writer.js','utf8');
 const gate=text.slice(text.indexOf('export function filmSearchIndexMaintenanceActive'),text.indexOf('}',text.indexOf('export function filmSearchIndexMaintenanceActive'))+1);
 assert.ok(!/process|env\b|Symbol\.for\(['"][^'"]*['"]\)\s*\]\s*=/.test(gate),'the gate reads no environment and sets nothing');
 assert.ok(/FILM_SEARCH_INDEX_MAINTENANCE=false/.test(text),'the constant is the literal false');
}

// 3b. The production bundle cannot open the gate: the build transform replaces the test expression with the static literal and removes the slot; it fails when the source shape changes.
{
 const text=fs.readFileSync('src/film-search-index-writer.js','utf8');
 const closed=closeFilmSearchGate(text);
 assert.ok(!/OFFLINE_TEST_SLOT|offline-test-mode/.test(closed),'the bundled gate does not name the test slot');
 assert.ok(/export function filmSearchIndexMaintenanceActive\(\)\{\s*return FILM_SEARCH_INDEX_MAINTENANCE===true;\s*\}/.test(closed),'the bundled gate is the static literal only');
 assert.throws(()=>closeFilmSearchGate(text.replace('globalThis[OFFLINE_TEST_SLOT]===true','globalThis[OFFLINE_TEST_SLOT]===true||false')),/offline test slot/,'a changed gate shape fails the build');
 const built=path.resolve('dist/server/index.js');
 if(fs.existsSync(built)){const bundle=fs.readFileSync(built,'utf8');assert.ok(!/iptv\.film-search-index\.offline-test-mode/.test(bundle),'the built Worker names no offline slot');}
}

// 4. The explicit offline mode opens the gate for this process only (last: it affects nothing else in this file).
await import('./film-search-index-offline-mode.mjs');
assert.equal(filmSearchIndexMaintenanceActive(),true,'the offline test mode opens the gate');
console.log('film-search-index-dark-gate: ok');
