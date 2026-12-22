import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// Read-only candidate census for the Film Russian-first transition: per Film compare the current-policy unit, the candidate unit
// and the stored projection/index, and report the three populations as counts and ids. Real SQLite over the real migration chain.
// Nothing selects the candidate in a deployment. No Worker, R2, D1, model, TMDB or production access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const R=await load('film-localization-reconciler.js');
const P=await load('film-title-policy.js');
const {buildFilmSearchRows,planFilmSearchReplace}=await load('domain/film-search-index.js');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-russian-first-census-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const exec=(file,text)=>{const r=sqlite(file,text);assert.equal(r.status,0,r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
exec(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
let n=0;
function database(){
 const file=path.join(root,'e-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+BASELINE);
 exec(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 return file;
}
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const T='2026-11-25T10:00:00.000Z',T1='2026-11-25T11:00:00.000Z',T2='2026-11-25T12:00:00.000Z',T3='2026-11-25T13:00:00.000Z';
const FID='film:tmdb:1656';
const seedFilm=(file,id=FID,tmdb='1656',originalTitle=null)=>exec(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ("+q(id)+",1,"+q('tmdb:'+tmdb)+","+q(originalTitle)+","+q(T)+");INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ("+q(id)+",'tmdb',"+q(tmdb)+",1,0,NULL);");
const sourceRow=(file,id,source,value,observedAt,requestId='hist-1')=>exec(file,"INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ("+q(id)+","+q(source)+","+q(value)+",'v1','null',"+q(requestId)+","+q(observedAt)+","+q(observedAt)+")");
const ruSource=(file,id,source,value,observedAt,{language='ru',basis='explicit',languageValue=value}={})=>exec(file,"INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ("+q(id)+","+q(source)+","+q(value)+",'v1',"+q(JSON.stringify({language,languageBasis:basis,languageValue}))+",'hist-ru',"+q(observedAt)+","+q(observedAt)+")");
const healthyRow=(file,value,id=FID)=>exec(file,"INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES ("+q(id)+",'localization','provisional','tmdb','v1',NULL,"+q(value)+",NULL,0,'none',"+q(T1)+")");
const ownerPayload=value=>JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T}});
const addOwner=(file,{key='tmdb_1656',link=FID,value='Схватка'}={})=>exec(file,"INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',"+q(key)+","+q(ownerPayload(value))+","+q(link)+",'verified',1)");
const clock=()=>T3;
const memory=()=>{const log={records:[],settles:[]};return {log,record:async intent=>{log.records.push(intent);},settle:async(intent,result)=>{log.settles.push({requestId:intent.requestId,...result});}};};
const envOf=file=>({DB:d1Standin(file)});
async function seedIndex(file,id,input){
 const db=d1Standin(file),unit=buildFilmSearchRows({filmId:id,...input});
 await db.batch(planFilmSearchReplace(unit).map(item=>db.prepare(item.sql).bind(...item.params)));
 return unit;
}
const revision=(file,id=FID)=>Number(one(file,"SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id="+q(id)+"),0)")??0);
const receipts=file=>rows(file,"SELECT request_id FROM canonical_write_receipt");
const dimValue=(file,id=FID)=>one(file,"SELECT value FROM film_dimension WHERE dimension='localization' AND film_id="+q(id));
const seedPair=(file,id=FID,tmdb='1656',ru)=>{seedFilm(file,id,tmdb);sourceRow(file,id,'tmdb','Heat',T1);ruSource(file,id,'wikidata','Жара',T2,ru);};
const census=(file,extra={})=>R.diagnoseFilmRussianFirstCensus(envOf(file),{now:clock,...extra});
const reportText=out=>JSON.stringify(out);
const noValues=out=>{
 const text=reportText(out);
 for(const value of ['Heat','Жара','Схватка','Alien','Чужой'])assert.equal(text.includes(value),false,'census reports counts and ids only, never '+value);
};

assert.equal(P.ACTIVE_FILM_TITLE_POLICY,P.FILM_TITLE_POLICY_RUSSIAN_FIRST,'the active policy is film_russian_first/v1');
assert.match(fs.readFileSync('src/film-title-policy.js','utf8'),/export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY_RUSSIAN_FIRST;/);
assert.doesNotMatch(fs.readFileSync('public/catalog-search.js','utf8'),/\bconst CONSUMER\b/,'Main catalog search has no consumer constant');
assert.doesNotMatch(fs.readFileSync('src/mcp.js','utf8'),/diagnoseFilmRussianFirstCensus|titlePolicy/,'MCP tools stay on the active policy and do not expose the census');

// ---- 1. value-bound ru: display cohort, stored divergence and work; counts and ids only; no write ----
{
 const file=database();seedPair(file);healthyRow(file,'Heat');
 await seedIndex(file,FID,{displayTitle:'Heat',originalTitle:null,aliases:[]});
 const before={revision:revision(file),receipts:receipts(file).length,value:dimValue(file)};
 const out=await census(file);
 assert.deepEqual([out.currentPolicy,out.candidatePolicy],['film_russian_first/v1','film_russian_first/v1']);
 assert.equal(out.complete,true);
 assert.equal(out.examined,1);
 assert.deepEqual([out.displayChanged,out.displayChangedIds],[0,[]],'current and candidate titles agree after the switch');
 assert.equal(out.displayChangedWithoutEvidence,0);
 assert.deepEqual([out.divergent,out.divergentIds],[1,[FID]]);
 assert.equal(out.currentDivergent,1,'the stored fixed-order unit diverges from the active Russian-first policy');
 assert.ok(out.work.projectionRows+out.work.termRows+out.work.sortRows>=1,'work counts the rows the candidate would rewrite');
 assert.ok(out.termIndexDistinctIds>=1&&out.termIndexRows>=1);
 assert.ok(out.termRowsPerFilmMax>=1);
 noValues(out);
 assert.deepEqual([revision(file),receipts(file).length,dimValue(file)],[before.revision,before.receipts,before.value],'the census writes nothing');
 const parityC=await R.diagnoseFilmSearchParity(envOf(file),{now:clock,titlePolicy:P.FILM_TITLE_POLICY_RUSSIAN_FIRST});
 assert.equal(parityC.policy,'film_russian_first/v1');
 assert.ok(parityC.indexStale+parityC.projectionStale>=1,'the reused candidate parity still sees the stored divergence');
}

// ---- 2. Cyrillic without language evidence is never a display-title signal ----
{
 const file=database();seedFilm(file);sourceRow(file,FID,'tmdb','Heat',T1);sourceRow(file,FID,'wikidata','Жара',T2);healthyRow(file,'Heat');
 await seedIndex(file,FID,{displayTitle:'Heat',originalTitle:null,aliases:[]});
 await R.applyLocalizationReconcile(envOf(file),{runId:'cyr',checkpoint:memory(),now:clock,titlePolicy:P.FILM_TITLE_POLICY});
 const out=await census(file);
 assert.equal(out.displayChanged,0,'Cyrillic without value-bound ru is not a display-title change');
 assert.equal(out.displayChangedWithoutEvidence,0);
 assert.equal(out.divergent,0,'without evidence the candidate unit stays the fixed-order unit');
 noValues(out);
}

// ---- 3. owner tier is unchanged under both policies ----
{
 const file=database();seedPair(file);addOwner(file,{value:'Схватка'});
 await R.applyLocalizationReconcile(envOf(file),{runId:'own',checkpoint:memory(),now:clock});
 const out=await census(file);
 assert.equal(out.displayChanged,0,'an owner title is not a Russian-first display change');
 assert.equal(out.divergent,0);
 noValues(out);
}

// ---- 4. already converted: display cohort remains, stored candidate unit is not divergent ----
{
 const file=database();seedPair(file);healthyRow(file,'Heat');
 await R.applyLocalizationReconcile(envOf(file),{runId:'fx',checkpoint:memory(),now:clock,titlePolicy:P.FILM_TITLE_POLICY});
 await R.applyLocalizationReconcile(envOf(file),{runId:'ru',checkpoint:memory(),now:clock,titlePolicy:P.FILM_TITLE_POLICY_RUSSIAN_FIRST});
 const out=await census(file);
 assert.deepEqual([out.displayChanged,out.displayChangedIds],[0,[]],'after the switch the current and candidate titles agree');
 assert.equal(out.divergent,0,'stored projection and index already match the candidate unit');
 assert.equal(out.work.films,0);
 noValues(out);
}

// ---- 5. already-stale stored row is actual divergence even when it is also stale under the current policy ----
{
 const file=database();seedFilm(file);sourceRow(file,FID,'tmdb','Heat',T1);healthyRow(file,'Stale Title');
 await seedIndex(file,FID,{displayTitle:'Stale Title',originalTitle:null,aliases:[]});
 const out=await census(file);
 assert.equal(out.displayChanged,0);
 assert.deepEqual([out.currentDivergent,out.divergent],[1,1]);
 assert.deepEqual(out.divergentIds,[FID]);
 assert.equal(JSON.stringify(out).includes('Stale Title'),false);
}

// ---- 6. mixed catalog: one changed Film, one unchanged Film; term-index distinct ids and rows per film ----
{
 const file=database();
 seedPair(file,'film:tmdb:1','1');healthyRow(file,'Heat','film:tmdb:1');
 await seedIndex(file,'film:tmdb:1',{displayTitle:'Heat',originalTitle:null,aliases:[]});
 seedFilm(file,'film:tmdb:2','2');sourceRow(file,'film:tmdb:2','tmdb','Alien',T1);healthyRow(file,'Alien','film:tmdb:2');
 await R.applyLocalizationReconcile(envOf(file),{runId:'mix',checkpoint:memory(),now:clock,titlePolicy:P.FILM_TITLE_POLICY});
 const out=await census(file);
 assert.equal(out.examined,2);
 assert.deepEqual(out.displayChangedIds,[],'current and candidate titles agree after the switch');
 assert.ok(out.divergentIds.includes('film:tmdb:1'));
 assert.equal(out.divergentIds.includes('film:tmdb:2'),false);
 assert.equal(out.termIndexDistinctIds,2);
 assert.ok(out.termIndexRows>=2);
 const buckets=Object.values(out.termRowsPerFilm).reduce((sum,n)=>sum+n,0);
 assert.equal(buckets,out.termIndexDistinctIds);
 noValues(out);
 const resumed=await census(file,{after:'film:tmdb:1'});
 assert.equal(resumed.fromStart,false);
 assert.equal(resumed.complete,false);
 assert.equal(resumed.examined,1);
}

// ---- 7. Worker and MCP stay on the existing read-only diagnosis ----
{
 const workerCalls=[];
 for(const name of fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='film-localization-reconciler.js'))for(const match of fs.readFileSync('src/'+name,'utf8').matchAll(/FilmLocalizationReconciler\.([A-Za-z]+)/g))workerCalls.push(name+':'+match[1]);
 assert.deepEqual(workerCalls,['mcp.js:diagnoseLocalizationCohort']);
}

console.log('film-russian-first-census: ok');
