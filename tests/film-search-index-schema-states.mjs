// AIR-877 stage 1 (ADR 0243): the AIR-808 static dark gate is retired, so the schema state alone decides what a writer does. For every deployed writer path that plans the search index unit
// (mutateFilm, writeFilmFacts, recordLocalizationSources, writeFilmLocalizationProjection, the admission writers: legacy r2 route, D1 rated, lid-only and unified mint/attach, the owner commit and
// mergeFilms), on the real migration chain over the sqlite3-CLI D1 stand-in: (a) with the 0060 tables ABSENT (the real v59 chain, and the current chain with both tables dropped) the statements and
// the reads are IDENTICAL to the legacy writer: no index planning, no owner evidence read made only for the index, no term or sort write; (b) with a PARTIAL schema (one table dropped) the
// writer fails closed with the typed `film_search_index_schema_inconsistent` and writes nothing. The active path with both tables present has its own tests (the film-search-index-*-writers files).
// The last section proves nothing in src or the built Worker carries a maintenance override. No production access.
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
import {commit as commitOwnerReview,ownerReviewRevision} from '../src/owner-review-d1.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {admitUnified} from '../src/film-admission-unified.js';
import {admitVerifiedLidOnly} from '../src/letterboxd-admission-d1.js';
import {planIdentityEvidence} from '../src/identity-evidence.js';
import {lidOnlyProofDigest} from '../src/domain/letterboxd-lid-only-digest.js';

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
 // 'v67partial' is the full chain: the runs seed on it with both tables present, then drop one table (partialize) right before the writer under test.
 if(kind==='v67absent')sqlite(file,'DROP TABLE film_search_term;DROP TABLE film_search_sort');
 if(kind==='v59')assert.equal(rows(file,"SELECT COUNT(*) c FROM sqlite_master WHERE name IN ('film_search_term','film_search_sort')")[0].c,0,'v59 has no index tables');
 return templates[key]=file;
}
let n=0;
// A tracer records every bound batch statement and every read with its BOUND values.
function traced(kind,owner='d1',from=null){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(from||template(kind,owner),file);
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
const partialize=(kind,file)=>{if(kind==='v67partial')sqlite(file,'DROP TABLE film_search_sort');};
const withoutReceipts=rowsByTable=>Object.fromEntries(Object.entries(rowsByTable).filter(([table])=>!/^canonical_(write_)?receipt/.test(table)));
const indexTables=file=>rows(file,"SELECT name FROM sqlite_master WHERE name IN ('film_search_term','film_search_sort') ORDER BY name").map(row=>row.name);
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

// 1. Every writer path, on the real v59 fixture and on v67 (0060 applied for real, both tables) and on v67 with a partial index schema, with the owner domain open or not: the same bound batches, the same bound reads,
// the same outcome, the same canonical rows and revision; the index tables are empty. Ordinary Film writers are not blocked when the owner domain is not D1; the projection keeps its own owner requirement.
for(const owner of ['d1','r2'])for(const name of Object.keys(allCalls)){
 const runs={};
 for(const kind of ['v59','v67absent','v67partial']){
  const w=traced(kind,owner);
  const seeded=await outcomeOf(()=>seed(w.env,{originalTitle:'The Matrix'}));
  const rev=revisionOf(w.file,ID);
  partialize(kind,w.file);
  const before=canonical(w.file);
  const termsBefore=kind==='v67partial'?rows(w.file,'SELECT COUNT(*) c FROM film_search_term')[0].c:null;
  w.batches.length=0;w.reads.length=0;
  const outcome=await outcomeOf(()=>allCalls[name](w.env,rev));
  runs[kind]={rev,before,seeded:Object.keys(seeded),outcome:outcome.error?{error:outcome.error}:{ok:true},batches:JSON.parse(JSON.stringify(w.batches)),reads:JSON.parse(JSON.stringify(w.reads)),rows:canonical(w.file),revision:revisionOf(w.file,ID)};
  if(kind==='v67absent')assert.deepEqual(indexTables(w.file),[],name+'/'+owner+': the absent schema stays absent (no index table is created)');
  if(kind==='v67partial')assert.equal(rows(w.file,'SELECT COUNT(*) c FROM film_search_term')[0].c,termsBefore,name+'/'+owner+': partial: the writer left the term rows alone');
 }
 const label=name+'/'+owner;
 if(owner==='d1')assert.equal(runs.v59.outcome.ok,true,label+': the writer commits on the legacy schema');
 if(owner==='r2'&&name!=='writeFilmLocalizationProjection'&&name!=='recordLocalizationSources')assert.equal(runs.v59.outcome.ok,true,label+': an ordinary Film writer is not blocked when the owner domain is not D1');
 if(owner==='r2'&&name==='writeFilmLocalizationProjection')assert.deepEqual(runs.v59.outcome,{error:'localization_owner_unavailable'},label+': the projection keeps its own owner requirement');
 {
  // A PARTIAL index schema fails closed: the typed refusal (the projection keeps its own owner requirement when the owner domain is not D1), no canonical row or revision change; a receipted write may only
  // leave its own reserved (never applied) receipt behind.
  const partial=runs.v67partial,code=owner==='r2'&&name==='writeFilmLocalizationProjection'?'localization_owner_unavailable':'film_search_index_schema_inconsistent';
  assert.deepEqual(partial.outcome,{error:code},label+' partial: the typed refusal');
  assert.deepEqual(withoutReceipts(partial.rows),withoutReceipts(partial.before),label+' partial: no canonical row written');
  assert.equal(partial.revision,partial.rev,label+' partial: the revision did not move');
 }
 for(const kind of ['v67absent']){
  assert.deepEqual(runs[kind].outcome,runs.v59.outcome,label+' '+kind+': the same outcome as the legacy schema');
  assert.deepEqual(runs[kind].batches,runs.v59.batches,label+' '+kind+': the very same bound batches as the legacy schema');
  assert.deepEqual(runs[kind].reads,runs.v59.reads,label+' '+kind+': the very same bound reads (no schema probe, name or owner evidence read for the index)');
  assert.deepEqual(runs[kind].revision,runs.v59.revision,label+' '+kind+': the same canonical revision');
  assert.deepEqual(runs[kind].rows,runs.v59.rows,label+' '+kind+': the same canonical rows');
 }
 assert.equal(runs.v59.batches.flat().some(([text])=>/film_search_/.test(text)),false,label+': the legacy batch names no index table');
 if(runs.v59.outcome.ok)assert.ok(runs.v59.reads.some(([,params])=>params.length>0),label+': the tracer records BOUND direct reads');
}

// 1b. The admission writers of AIR-808 S3.5 on the D1 admission route (unified mint and attach, the D1 rated writer, the lid-only mint): the same bound batches, the same bound reads, the same outcome (receipts,
// both unified tails and the revision included) and the same canonical rows on v59, v67 and v67 with a partial index schema. No search-only read or write, no refusal, the index tables stay empty.
{
 // The admission fixtures are the ones of tests/film-search-index-admission-writers.mjs: the real chain (through v59, or through v67), then the open authorities and the receipt baseline, then the D1 admission route.
 const OPEN_ADMISSION="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +BASELINE+"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;"
  +"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-25T10:00:00.000Z';";
 const admissionTemplates={};
 const admissionTemplate=kind=>{
  if(admissionTemplates[kind])return admissionTemplates[kind];
  const file=path.join(root,'adm-'+kind+'.sqlite');
  const upTo=chain.filter(name=>kind==='v59'?Number(name.slice(0,4))<=LEGACY_LAST:true);
  sqlite(file,upTo.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
  sqlite(file,OPEN_ADMISSION);
  if(kind==='v67absent')sqlite(file,'DROP TABLE film_search_term;DROP TABLE film_search_sort');
  return admissionTemplates[kind]=file;
 };
 const sha=c=>c.repeat(64);
 // A fixed clock far ahead of any wall-clock comparison of the stand-in, so the three schemas see the same timestamps on every run.
 const clock=()=>{const t0=Date.parse('2099-01-01T12:00:00.000Z');let k=0;return ()=>new Date(t0+(k++)*10).toISOString();};
 const pair={lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999};
 const unified=async env=>{
  const evidence=await planIdentityEvidence({subject:{kind:'letterboxd_lid',value:pair.lid},relation:'same_work',object:{kind:'tmdb_movie',value:pair.tmdb},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:pair.proofDigest,sourceRef:'check:'+pair.lid,observedAt:'2026-11-25T11:59:00.000Z'});
  return admitUnified(env,{pair,evidence,now:clock()});
 };
 const ratedD1=env=>admitRatedFilm(env,{receiptKey:'tmdb_603',receipt:{tmdb:'603',sourceCode:'sc603',archiveSha256:sha('a'),title:'The Matrix',year:1999,filmPath:'/film/x/',verifiedAt:'2026-11-01T09:00:00.000Z'},expectedRevision:0,at:'2026-11-07T10:00:00.000Z',requestId:'dark-rated-d1'});
 const lidOnly=async env=>{
  const proof={proofVersion:1,lid:'Ab1',finalUrl:'https://letterboxd.com/film/some-short-1999/',slug:'some-short-1999',canonicalPath:'/film/some-short-1999/',shortlink:'Ab1',typeMarker:'video.movie',idBlockOutcome:'absent',completenessOutcome:'complete',title:'Some Short',year:1999,redirectStatus:301,pageStatus:200,checkedAt:'2026-11-25T11:59:00.000Z'};
  proof.proofDigest=await lidOnlyProofDigest(proof);
  const links={fence:{key:'letterboxd/facts/links.json',parts:0,etag:null},tmdbAlias:null};
  return admitVerifiedLidOnly(env,{lid:'Ab1',route:'watchlist_admission',reacquire:async()=>({ok:true,proof,links}),now:clock()});
 };
 const cases={unifiedMint:{run:unified,expect:'admitted'},unifiedAttach:{run:unified,seed:true,expect:'attached'},ratedD1:{run:ratedD1,expect:'admitted'},lidOnly:{run:lidOnly,expect:'admitted_lid_only'}};
 for(const [name,spec] of Object.entries(cases)){
  const runs={};
  for(const kind of ['v59','v67absent','v67partial']){
   const w=traced(kind,'d1',admissionTemplate(kind));
   if(spec.seed)await seed(w.env,{originalTitle:'Seed'});
   partialize(kind,w.file);
   const before=canonical(w.file);
   const termsBefore=kind==='v67partial'?rows(w.file,'SELECT COUNT(*) c FROM film_search_term')[0].c:null;
   w.batches.length=0;w.reads.length=0;
   const out=await outcomeOf(()=>spec.run(w.env));
   runs[kind]={before,outcome:JSON.parse(JSON.stringify(out)),batches:JSON.parse(JSON.stringify(w.batches)),reads:JSON.parse(JSON.stringify(w.reads)),rows:canonical(w.file)};
   if(kind==='v67absent')assert.deepEqual(indexTables(w.file),[],name+': the absent schema stays absent');
   if(kind==='v67partial')assert.equal(rows(w.file,'SELECT COUNT(*) c FROM film_search_term')[0].c,termsBefore,name+': partial: the writer left the term rows alone');
  }
  const legacy=runs.v59;
  const text=JSON.stringify(legacy.outcome);
  assert.ok(text.includes(spec.expect),name+': the closed-gate call commits on the legacy schema: '+text.slice(0,300));
  assert.ok(legacy.batches.some(batch=>batch.some(([sql])=>/^\s*INSERT INTO film \(/i.test(sql))||(spec.seed&&batch.some(([sql])=>/canonical_revision/.test(sql)))),name+': a Film batch ran');
  assert.equal(legacy.batches.flat().some(([sql])=>/film_search_/.test(sql)),false,name+': the legacy batch names no index table');
  for(const kind of ['v67absent']){
   assert.deepEqual(runs[kind].outcome,legacy.outcome,name+' '+kind+': the same outcome (receipts, tails and revision semantics)');
   assert.deepEqual(runs[kind].batches,legacy.batches,name+' '+kind+': the very same bound batches');
   assert.deepEqual(runs[kind].reads,legacy.reads,name+' '+kind+': the very same bound reads (no search-only read)');
   assert.deepEqual(runs[kind].rows,legacy.rows,name+' '+kind+': the same canonical rows, receipts and revision');
  }
 }
}

// 1c. The owner apply, revoke and conflict path (AIR-808 S3.6) with the gate closed: the very same owner batches, bound reads, outcome and rows on v59, v67 and v67 with a partial index schema, whatever the
// owner edit does to a Film title (apply, change, conflict, revoke); no index statement, no Film proof, empty index tables.
{
 const loc=value=>({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T}});
 const steps=[{tmdb_603:loc('Матрица')},{tmdb_603:loc('Матрица'),matrix:loc('Нео')},{tmdb_603:loc('Другое')},{}];
 const runs={};
 for(const kind of ['v59','v67absent','v67partial']){
  const w=traced(kind,'d1');
  sqlite(w.file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
  await seed(w.env,{originalTitle:'The Matrix'});
  sqlite(w.file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+ID+"','letterboxd','matrix',1,0,'{}')");
  partialize(kind,w.file);
  const termsBefore=kind==='v67partial'?rows(w.file,'SELECT COUNT(*) c FROM film_search_term')[0].c:null;
  w.batches.length=0;w.reads.length=0;
  const env={DB:w.env.DB,BUCKET:new MemoryBucket()};
  const outcomes=[];
  for(const films of steps){
   const generation=rows(w.file,'SELECT generation g FROM owner_review_authority WHERE id=1')[0].g;
   outcomes.push(JSON.parse(JSON.stringify(await outcomeOf(()=>commitOwnerReview(env,{expectedRevision:ownerReviewRevision(generation),document:{contractVersion:1,films,people:{}}})))));
  }
  runs[kind]={outcomes,batches:JSON.parse(JSON.stringify(w.batches)),reads:JSON.parse(JSON.stringify(w.reads)),owners:rows(w.file,'SELECT kind,source_key,identity_link,identity_state,generation FROM owner_review_entry ORDER BY 1,2'),rows:canonical(w.file)};
  if(kind==='v67partial'){
   // The owner commit fails closed on a partial schema: every step is refused, no owner row is written, the index is left alone.
   assert.ok(outcomes.every(item=>item.ok?.ok===false&&item.ok.reason==='owner_review_unavailable'),kind+': every owner commit is refused: '+JSON.stringify(outcomes));
   assert.equal(rows(w.file,'SELECT COUNT(*) c FROM owner_review_entry')[0].c,0,kind+': no owner row written');
  }
  if(kind!=='v67partial'){
   assert.ok(outcomes.every(item=>item.ok?.ok===true),kind+': every owner commit succeeds: '+JSON.stringify(outcomes));
   assert.equal(runs[kind].batches.flat().some(([sql])=>/film_search_|film_person_cas/.test(sql)),false,kind+': the owner batch names no index table and no Film proof');
  }
  if(kind==='v67absent')assert.deepEqual(indexTables(w.file),[],kind+': the absent schema stays absent');
  if(kind==='v67partial')assert.equal(rows(w.file,'SELECT COUNT(*) c FROM film_search_term')[0].c,termsBefore,kind+': partial: the index is left alone');
 }
 for(const kind of ['v67absent']){
  assert.deepEqual(runs[kind].outcomes,runs.v59.outcomes,kind+': the same owner outcomes');
  assert.deepEqual(runs[kind].batches,runs.v59.batches,kind+': the very same owner batches as the legacy schema');
  assert.deepEqual(runs[kind].reads,runs.v59.reads,kind+': the very same bound reads (no search-only read)');
  assert.deepEqual(runs[kind].owners,runs.v59.owners,kind+': the same owner rows');
  assert.deepEqual(runs[kind].rows,runs.v59.rows,kind+': the same canonical rows');
 }
}

// 2. A merge: with the schema absent (v59, or the current chain with both tables dropped) the legacy merge: no index or merged-name statement, same outcome and canonical rows; with a partial index
// schema it fails closed with the typed refusal and writes nothing.
{
 const runs={};
 for(const kind of ['v59','v67absent','v67partial']){
  const w=traced(kind);
  await seed(w.env,{originalTitle:'The Matrix'});
  await mutateFilm(w.env,{id:'film:tmdb:604',expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:'Reloaded',externalIds:[{scheme:'tmdb',value:'604',trusted:true}]}});
  partialize(kind,w.file);
  const before=canonical(w.file);
  w.batches.length=0;w.reads.length=0;
  const outcome=await outcomeOf(()=>mergeFilms(w.env,{from:'film:tmdb:604',to:ID,expected:{from:revisionOf(w.file,'film:tmdb:604'),to:revisionOf(w.file,ID)},at:T,evidence:{verified:true}}));
  runs[kind]={batches:JSON.parse(JSON.stringify(w.batches)),reads:JSON.parse(JSON.stringify(w.reads)),rows:canonical(w.file)};
  if(kind==='v67partial'){
   assert.deepEqual(outcome,{error:'film_search_index_schema_inconsistent'},kind+': the merge fails closed with the typed refusal');
   assert.deepEqual(runs[kind].rows,before,kind+': the refused merge wrote no canonical row');
   continue;
  }
  assert.equal(outcome.error,undefined,kind+': the legacy merge commits: '+JSON.stringify(outcome));
  assert.equal(w.batches.flat().some(([text])=>/film_search_|merged_title|merged_owner_candidate/.test(text)),false,kind+': the merge writes no index or merged-name statement');
  assert.equal(rows(w.file,"SELECT COUNT(*) c FROM film_alias WHERE kind LIKE 'merged_%'")[0].c,0,kind+': no merged-name alias');
  if(kind==='v67absent')assert.deepEqual(indexTables(w.file),[],kind+': the absent schema stays absent after the merge');
 }
 for(const kind of ['v67absent']){
  assert.deepEqual(runs[kind].batches,runs.v59.batches,kind+': the merge batches equal the legacy ones');
  assert.deepEqual(runs[kind].reads,runs.v59.reads,kind+': the merge reads equal the legacy ones');
  assert.deepEqual(runs[kind].rows,runs.v59.rows,kind+': the merge leaves the same canonical rows');
 }
}

// 3. No override in the deployed code: the AIR-808 gate (constant, function, offline test slot) is gone from src, the tests, the build transform and the built Worker.
{
 const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(dir+'/'+entry.name):[dir+'/'+entry.name]);
 const names=/FILM_SEARCH_INDEX_MAINTENANCE|filmSearchIndexMaintenanceActive|OFFLINE_TEST_SLOT|offline-test-mode|film-search-index-offline-mode|closeFilmSearchGate/;
 const files=[...walk('src'),...walk('public'),'build.mjs','scripts/bundle-scope.mjs'].filter(file=>/\.(m?js|html)$/.test(file));
 assert.deepEqual(files.filter(file=>names.test(fs.readFileSync(file,'utf8'))),[],'no source, build script or page names the retired maintenance gate or its test slot');
 assert.equal(fs.existsSync('tests/film-search-index-offline-mode.mjs'),false,'the offline test mode file is gone');
 const built=path.resolve('dist/server/index.js');
 if(fs.existsSync(built))assert.equal(names.test(fs.readFileSync(built,'utf8')),false,'the built Worker carries no maintenance gate or slot');
}
console.log('film-search-index-schema-states: ok');
