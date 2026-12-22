import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-808 S3.2b review P1.2: the COMPLETE fenced batch of the two general Film writers with the search index unit, measured on the real schema.
//
// What is measured: the statements the writer actually hands to D1 in ONE batch (the Film fence, the writer's own statements, the owner-evidence proof, the index unit replacement, the
// revision bump and the receipt tail), captured with their SQL and bound parameters, through `measureStatements` (src/film-search-index-writer.js, the S3.1 primitive) on the sqlite3-CLI D1
// stand-in over the real migration chain. Representative and heavy fixtures, through the REAL `mutateFilm` and `writeFilmFacts`: accumulated aliases of realistic and long names, a survivor
// with a thousand retired ids, hundreds of owner rows (more than one keyset page), and all of them together.
//
// What is asserted: the PROVIDER limits that apply to every single statement (100 bound parameters, 100 000 bytes of SQL, 2 000 000 bytes per string and per row), the exact size of the
// owner-evidence proof (1 + ceil(links/30) + ceil(edges/40) statements, 93 and 80 parameters at most), that the unit replacement is the only part that grows with the Film's names, and that
// the measured heavy batches stay inside the repository's own whole-set reference (950 statements, 1 000 000 bytes). Those last two numbers are a MEASURED budget of this fixture set, not a
// runtime ceiling: no new product cap is introduced, every supported edit is preserved, and a production-shaped measurement stays an activation obligation (docs/reference/domain/film-search.md).
// What is only REPORTED (a `BUDGET` line per scenario, quoted in docs/evidence): statements, SQL and bound bytes, the planning round trips, and local elapsed time, CPU and heap. They come
// from the local SQLite stand-in; they say nothing about D1 latency and are not asserted.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm} from '../src/canonical-mutations.js';
import {writeFilmFacts} from '../src/canonical-film-writers.js';
import {recordLocalizationSources} from '../src/localization-sources.js';
import {writeFilmLocalizationProjection,readProjectionInputs} from '../src/film-localization-projection.js';
import {measureStatements} from '../src/film-search-index-writer.js';
import {receiptedWrite,requestIdOf,digestOf} from '../src/canonical-receipts.js';
import {EVIDENCE_PROOF_EDGES,EVIDENCE_PROOF_LINKS,EVIDENCE_READ_PAGE} from '../src/film-owner-evidence.js';
import {nonFunctional} from './suite-gate.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-index-budget-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const T='2026-12-06T10:00:00.000Z';
const ID='film:tmdb:603';
const PATHS=['mutateFilm','writeFilmFacts','recordLocalizationSources','writeFilmLocalizationProjection'];
// The projection reads its owner evidence with the projection-only bounds (16 owner rows, 32 ancestors, depth 8): it is measured only inside them (a larger closure is the general writers' case).
const PROJECTION_BOUNDS={owners:16,retired:30};
const OPERATION={mutateFilm:'film_mutation',writeFilmFacts:'film_metadata',recordLocalizationSources:'localization_source',writeFilmLocalizationProjection:'film_dimension'};
let tick=0;const later=()=>new Date(Date.parse(T)+60000*(++tick)).toISOString();
const PROVIDER={params:100,sqlBytes:100000,stringBytes:2000000,rowBytes:2000000};
const REFERENCE={statements:950,bytes:1000000};
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
// The receipt baseline a receipted write needs (watermark and seal), so the measured batch carries the REAL pending-receipt tail.
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";

const template=path.join(root,'template.sqlite');
sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
sqlite(template,BASELINE);

let counter=0;
// A D1 stand-in whose prepared statements remember their SQL and bound parameters, so the batch can be measured as the provider sees it.
function world(){
 const file=path.join(root,'w'+(counter++)+'.sqlite');
 fs.copyFileSync(template,file);
 let armed=false,captured=null,queries=0;
 const base=d1Standin(file,{onQuery:async()=>{queries++;},onBatch:async list=>{if(armed)captured=list.map(item=>({sql:item.__sql,params:item.__params}));}});
 const DB={...base,prepare(sql){const prepared=base.prepare(sql);return {bind(...params){const statement=prepared.bind(...params);statement.__sql=sql;statement.__params=params;return statement;},first:()=>prepared.first(),all:()=>prepared.all(),run:()=>prepared.run()};}};
 return {file,env:{DB},arm(){armed=true;captured=null;queries=0;},result:()=>({batch:captured,queries})};
}
const name=(k,length)=>('Название '+k+' ').repeat(80).slice(0,length);
const film=extra=>({contractVersion:1,originalTitle:'The Matrix',externalIds:[{scheme:'tmdb',value:'603',trusted:true}],...extra});
const retiredId=i=>'film:tmdb:'+(100000+i);

async function scenario(label,{accumulated=0,length=100,retired=0,owners=0,ownerLinks='spread'}){
 const w=world();
 let revision=0,k=0;
 await mutateFilm(w.env,{id:ID,expectedRevision:revision++,at:T,film:film({})});
 // aliases accumulate across writes (20 per write: the writer's own statements stay inside their cap), as a real Film's do
 for(let done=0;done<accumulated;done+=20){
  const aliases=Array.from({length:Math.min(20,accumulated-done)},()=>({kind:'alternative',value:name(k++,length)}));
  await mutateFilm(w.env,{id:ID,expectedRevision:revision++,at:T,film:film({aliases})});
 }
 if(retired)sqlite(w.file,Array.from({length:retired},(_,i)=>`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${retiredId(i)}','${ID}','${T}')`).join(';\n'));
 const links=[ID,...Array.from({length:retired},(_,i)=>retiredId(i))];
 const payload=JSON.stringify({localization:{status:'reviewed',value:'Владелец',provenance:{authority:'owner'},updatedAt:T}});
 if(owners)sqlite(w.file,Array.from({length:owners},(_,i)=>`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','o${String(i).padStart(5,'0')}','${payload}','${ownerLinks==='survivor'?ID:links[(i*7)%links.length]}','verified',1)`).join(';\n'));
 const edges=retired,out={label,accumulated,length,retired,owners};
 for(const path of PATHS){
  if(path==='writeFilmLocalizationProjection'&&(retired>PROJECTION_BOUNDS.retired||owners>PROJECTION_BOUNDS.owners))continue;
  const cpu0=process.cpuUsage(),t0=process.hrtime.bigint(),heap0=process.memoryUsage().heapUsed;
 const expectedNow=revision++;
 const requestId=await requestIdOf({origin:'epg',operation:OPERATION[path],source:{label,path}});
 await receiptedWrite(w.env,{requestId,operation:OPERATION[path],origin:'epg',target:{kind:'film',id:ID},expectedRevision:expectedNow,digest:await digestOf({label,path}),now:()=>T},{atomic:true,readback:async()=>null,run:async({requestId:rid,attempt,target})=>{
  const mark={requestId:rid,attempt,now:T,target};
  w.arm();
 if(path==='mutateFilm')await mutateFilm(w.env,{id:ID,expectedRevision:expectedNow,at:T,receiptMark:mark,film:film({aliases:[{kind:'alternative',value:name(k++,length)}]})});
  else if(path==='writeFilmFacts') await writeFilmFacts(w.env,{id:ID,expectedRevision:expectedNow,at:T,receiptMark:mark,requestId:'req-'+label,film:{contractVersion:1,originalTitle:'The Matrix',source:'tmdb'},localization:{sources:[{source:'tmdb',value:'Матрица '+label,sourceVersion:'v-'+label,observedAt:T}]}});
  else if(path==='recordLocalizationSources')await recordLocalizationSources(w.env,{kind:'film',id:ID,expectedRevision:expectedNow,at:T,requestId:rid,receiptMark:mark,sources:[{source:'wikidata',value:name(k++,length),sourceVersion:'v-'+label,provenance:{query:'label'},observedAt:later()}]});
  else{const sources=[{source:'tmdb',value:name(k++,length),sourceVersion:'v-'+label,provenance:null,observedAt:later()}];await writeFilmLocalizationProjection(w.env,{id:ID,expectedRevision:expectedNow,at:T,requestId:rid,receiptMark:mark,sources,inputs:await readProjectionInputs(w.env,ID,sources)});}
  return {revision:expectedNow+1};
}});
  const elapsed=Number(process.hrtime.bigint()-t0)/1e6,cpu=process.cpuUsage(cpu0),heap=process.memoryUsage().heapUsed-heap0;
  const {batch,queries}=w.result();
  assert.ok(batch&&batch.length>0,label+' '+path+': the writer committed one batch');
  const total=measureStatements(batch);
  const cas=batch.filter(item=>/film_person_cas/.test(item.sql));
  const marker=cas.filter(item=>/owner_review_authority/.test(item.sql)).length;
  const linkProofs=cas.filter(item=>/generation<>\?\) AND/.test(item.sql));
  const edgeProofs=cas.filter(item=>/\(from_id,to_film_id\) IN \(VALUES/.test(item.sql));
  const unit=batch.filter(item=>/\b(film_search_term|film_search_sort)\b/.test(item.sql)&&(!/film_person_cas/.test(item.sql)||/COUNT\(\*\) FROM film_search_term|json_each|FROM film_search_sort/.test(item.sql)));
  // provider limits: every statement
  assert.ok(total.maxParams<=PROVIDER.params,`${label} ${path}: at most ${PROVIDER.params} bound parameters per statement (${total.maxParams})`);
  assert.ok(total.maxSqlBytes<=PROVIDER.sqlBytes,`${label} ${path}: at most ${PROVIDER.sqlBytes} bytes of SQL per statement (${total.maxSqlBytes})`);
  assert.ok(total.maxStringBytes<=PROVIDER.stringBytes&&total.maxRowBytes<=PROVIDER.rowBytes,`${label} ${path}: string and row limits`);
  // the owner-evidence proof is exact and independent of the Film's names
  if(path==='writeFilmLocalizationProjection')assert.ok(marker>=1,label+' '+path+': the bounded owner token proof carries the marker predicate');
  else assert.equal(marker,1,label+' '+path+': one marker predicate');
  if(path!=='writeFilmLocalizationProjection'){
   assert.equal(linkProofs.length,Math.ceil((1+retired)/EVIDENCE_PROOF_LINKS),label+' '+path+': link proof statements');
   assert.equal(edgeProofs.length,Math.ceil(edges/EVIDENCE_PROOF_EDGES),label+' '+path+': edge proof statements');
  }
  for(const item of linkProofs)assert.ok(item.params.length<=3*EVIDENCE_PROOF_LINKS+3,label+': link proof parameters');
  for(const item of edgeProofs)assert.ok(item.params.length<=2*EVIDENCE_PROOF_EDGES+1,label+': edge proof parameters');
  // the measured budget of the fixture set (not a runtime ceiling)
  assert.ok(total.statements<=REFERENCE.statements&&total.bytes<=REFERENCE.bytes,`${label} ${path}: inside the repository's whole-set reference (${total.statements} statements, ${total.bytes} bytes)`);
  out[path]={statements:total.statements,bytes:total.bytes,sqlBytes:total.sqlBytes,boundBytes:total.boundBytes,maxParams:total.maxParams,maxSqlBytes:total.maxSqlBytes,maxStringBytes:total.maxStringBytes,maxRowBytes:total.maxRowBytes,
   unitStatements:unit.length,unitBytes:measureStatements(unit).bytes,proofStatements:marker+linkProofs.length+edgeProofs.length,planQueries:queries,localElapsedMs:Math.round(elapsed),localCpuMs:Math.round((cpu.user+cpu.system)/1000),localHeapKB:Math.round(heap/1024)};
 }
 console.log('BUDGET '+JSON.stringify(out));
 return out;
}

const baseline=await scenario('baseline',{});
const aliases=await scenario('aliases-40x100',{accumulated:40,length:100});
const longNames=await scenario('aliases-40x300',{accumulated:40,length:300});
const closure=await scenario('closure-boundary',{retired:EVIDENCE_PROOF_EDGES+1,owners:1});
const pages=await scenario('owners-past-one-page',{owners:EVIDENCE_READ_PAGE*2+1,ownerLinks:'survivor'});
const bounded=await scenario('projection-bounded',{accumulated:40,length:300,retired:PROJECTION_BOUNDS.retired,owners:PROJECTION_BOUNDS.owners});

for(const path of PATHS.slice(0,3)){
 assert.equal(aliases[path].proofStatements,baseline[path].proofStatements,'aliases do not change the proof');
 assert.ok(closure[path].unitStatements<=baseline[path].unitStatements+1,'a closure past one edge chunk does not change the unit');
 assert.ok(closure[path].proofStatements>baseline[path].proofStatements,'a closure past one edge chunk grows the proof');
 assert.equal(closure[path].proofStatements,1+Math.ceil((1+EVIDENCE_PROOF_EDGES+1)/EVIDENCE_PROOF_LINKS)+Math.ceil((EVIDENCE_PROOF_EDGES+1)/EVIDENCE_PROOF_EDGES),path+' proof is the exact chunk count');
 assert.ok(aliases[path].unitBytes>baseline[path].unitBytes&&longNames[path].unitBytes>aliases[path].unitBytes,'the unit grows with the names and their length');
 assert.ok(pages[path].planQueries>baseline[path].planQueries+1,'owner rows past one keyset page take more than one query');
}
// The projection (bounded evidence) is measured at the bounded maximum and on the accumulated-name fixtures; it carries the same unit, a bounded proof and no more than the general writers.
const PROJ='writeFilmLocalizationProjection';
assert.ok(bounded[PROJ],'the projection was measured at the bounded maximum');
assert.ok(aliases[PROJ].unitBytes>baseline[PROJ].unitBytes&&longNames[PROJ].unitBytes>aliases[PROJ].unitBytes,'the projection unit grows with the names');
assert.ok(bounded[PROJ].statements<=REFERENCE.statements&&bounded[PROJ].bytes<=REFERENCE.bytes);
assert.ok(bounded[PROJ].statements<=bounded.recordLocalizationSources.statements+25,'the bounded projection costs about what the general source writer costs on the same Film (measured +18 statements: its own source and dimension rows and the token proof)');
await nonFunctional('film-search-index-unit-budget-heavy',async()=>{
 const wide=await scenario('aliases-480x100',{accumulated:480,length:100});
 const wideLong=await scenario('aliases-480x300',{accumulated:480,length:300});
 const bigClosure=await scenario('closure-1000-owners-200',{accumulated:0,retired:1000,owners:200});
 const manyOwners=await scenario('owners-1200-one-link',{owners:1200,ownerLinks:'survivor'});
 const heavy=await scenario('heavy-all',{accumulated:480,length:300,retired:1000,owners:200});
 // An owner localization protects the display title, so a source write that leaves the names unchanged keeps the stored unit (planFilmIndexMaintained): in `heavy-all` the unit-keeping
 // writers cost less than the alias-only fixture by design. The combined worst case for the unit rewrite is therefore the same fixture without an owner row.
 const heavyUnowned=await scenario('heavy-unowned',{accumulated:480,length:300,retired:1000,owners:0});
 for(const path of PATHS.slice(0,3)){
  assert.equal(wide[path].proofStatements,baseline[path].proofStatements,'a wide alias set does not change the proof');
  assert.ok(bigClosure[path].unitStatements<=baseline[path].unitStatements+1,'a large closure does not change the unit');
  assert.ok(bigClosure[path].proofStatements>baseline[path].proofStatements,'a large closure grows the proof');
  assert.ok(wide[path].unitBytes>baseline[path].unitBytes&&wideLong[path].unitBytes>wide[path].unitBytes,'the unit grows with the names and their length');
  assert.ok(manyOwners[path].planQueries>baseline[path].planQueries+1,'1200 owner rows on one link take more than one page');
  assert.ok(heavyUnowned[path].statements>=Math.max(wideLong[path].statements,bigClosure[path].statements),'the combined fixture is the heaviest');
  assert.ok(heavy[path].statements>=bigClosure[path].statements&&heavy[path].proofStatements===bigClosure[path].proofStatements,'the owner-protected combination carries the same proof as its closure');
  if(path==='mutateFilm')assert.ok(heavy[path].statements>=wideLong[path].statements,'a new alias rewrites the unit even under an owner localization');
  else assert.ok(heavy[path].unitStatements<=wideLong[path].unitStatements,'an owner-protected display title keeps the stored unit');
 }
 const wideProjection=await scenario('projection-bounded-max',{accumulated:480,length:300,retired:PROJECTION_BOUNDS.retired,owners:PROJECTION_BOUNDS.owners});
 assert.ok(wide[PROJ].unitBytes>baseline[PROJ].unitBytes&&wideLong[PROJ].unitBytes>wide[PROJ].unitBytes,'the projection unit grows with the names');
 assert.ok(wideProjection[PROJ].statements<=REFERENCE.statements&&wideProjection[PROJ].bytes<=REFERENCE.bytes);
 assert.ok(wideProjection[PROJ].statements<=wideProjection.recordLocalizationSources.statements+25,'the bounded projection costs about what the general source writer costs on the same Film');
});
fs.rmSync(root,{recursive:true,force:true});
console.log('film-search-index-unit-budget: the complete fenced batch of mutateFilm, writeFilmFacts, recordLocalizationSources and writeFilmLocalizationProjection with the search index unit, measured on the real schema at representative and heavy fixtures: every statement inside the provider limits, the owner proof exact, one driver per cost, the measured budget inside the repository reference');
