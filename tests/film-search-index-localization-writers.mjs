import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-808 S3.2c (ADR 0243 decision 3): the localization source writer and the projection write maintain the derived search index unit in their OWN fenced batch, on the sqlite3-CLI D1
// stand-in over the real migration chain. No Worker, R2, TMDB or production access. The index is inert while its tables are absent; with the tables present the owner domain must be
// provably D1-authoritative, a partial schema fails closed, an owner conflict never indexes a lower tier, and an owner commit between plan and commit refuses the whole batch.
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

const templates={};
function template(kind){
 if(templates[kind])return templates[kind];
 const file=path.join(root,'tpl-'+kind+'.sqlite');
 sqlite(file,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 if(kind!=='owner_r2')sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 sqlite(file,BASELINE);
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


const src=(source,value,extra={})=>({source,value,sourceVersion:'v1',provenance:{query:'label'},observedAt:'2026-12-06T09:00:00.000Z',...extra});
const termsOf=file=>unitRows(file).terms.map(row=>row.term);
const BASE={kind:'film',id:ID,at:T};

// 1. Tables absent: both writers keep the old path (no index or owner statement).
{
 const {file,env,batches}=fresh('absent');
 await seed(env,{originalTitle:'The Matrix'});
 const before=batches.length;
 await recordLocalizationSources(env,{...BASE,expectedRevision:1,requestId:'a1',sources:[src('wikidata','Матрица')]});
 assert.equal(batches.length,before+1);
 assert.equal(batches.at(-1).some(text=>/film_search_|owner_review_/.test(text)),false);
 const sources=[src('tmdb','Матрица ТМДБ')];
 await writeFilmLocalizationProjection(env,{id:ID,expectedRevision:2,at:T,requestId:'a2',sources,inputs:await readProjectionInputs(env,ID,sources)});
 assert.equal(batches.at(-1).some(text=>/film_search_/.test(text)),false,"the projection keeps its own owner token proof; no index statement");
 assert.equal(revision(file),3);
}

// 2. recordLocalizationSources (film), tables present: the source row and the new display title land in the same batch; the index is exact.
{
 const {file,env,batches}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 const before=batches.length;
 const result=await recordLocalizationSources(env,{...BASE,expectedRevision:1,requestId:'b1',sources:[src('wikidata','Матрица')]});
 assert.equal(batches.length,before+1,'one batch');
 const texts=batches.at(-1);
 const indexAt=texts.findIndex(text=>/INSERT INTO film_search_(term|sort)/.test(text));
 const bump=texts.findIndex(text=>/INSERT INTO canonical_revision/.test(text));
 assert.equal(indexAt>=0&&bump>indexAt,true,'index unit before the revision bump');
 assert.equal(texts.some(text=>/owner_review_authority/.test(text)),true,'owner generation predicate in the batch');
 assert.equal(result.revision,2);
 assert.equal(await exact(env,{displayTitle:'Матрица',originalTitle:'The Matrix',aliases:[]}),'exact');
 assert.equal(termsOf(file).includes('матрица'),true);
 // a replay is a no-op: no batch, the index is unchanged
 const replayBefore=batches.length;
 await recordLocalizationSources(env,{...BASE,expectedRevision:1,requestId:'b1',sources:[src('wikidata','Матрица')]});
 assert.equal(batches.length,replayBefore);
 // a later source write replaces the unit as a whole
 await recordLocalizationSources(env,{...BASE,expectedRevision:2,requestId:'b2',sources:[src('wikidata','Матрица: Перезагрузка',{sourceVersion:'v2',observedAt:'2026-12-06T09:30:00.000Z'})]});
 assert.equal(await exact(env,{displayTitle:'Матрица: Перезагрузка',originalTitle:'The Matrix',aliases:[]}),'exact');
 assert.equal(termsOf(file).includes('перезагрузка'),true);
}

// 3. An owner value outranks a source value; an owner conflict yields no title and a lower source is not indexed as one.
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 ownerEntry(file,'tmdb_603','Матрица (владелец)');
 await recordLocalizationSources(env,{...BASE,expectedRevision:1,requestId:'c1',sources:[src('wikidata','Матрица')]});
 assert.equal(await exact(env,{displayTitle:'Матрица (владелец)',originalTitle:'The Matrix',aliases:[]}),'exact');
 ownerEntry(file,'tmdb_603b','Другая',{link:ID});
 await recordLocalizationSources(env,{...BASE,expectedRevision:2,requestId:'c2',sources:[src('wikidata','Матрица v2',{sourceVersion:'v2',observedAt:'2026-12-06T09:30:00.000Z'})]});
 assert.equal(await exact(env,{displayTitle:null,originalTitle:'The Matrix',aliases:[]}),'exact','owner conflict: no display title');
}

// 4. Fail closed: partial schema, owner domain not D1-authoritative; nothing is written.
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 sqlite(file,"UPDATE owner_review_authority SET mode='r2' WHERE id=1");
 const rev=revision(file);
 await assert.rejects(()=>recordLocalizationSources(env,{...BASE,expectedRevision:rev,requestId:'d1',sources:[src('wikidata','Матрица')]}),code('localization_owner_unavailable'));
 assert.equal(revision(file),rev);
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film_localization_source')[0].c,0,'no source row written');
}

// 5. An owner commit between plan and commit refuses the whole batch.
{
 let armed=false;
 const {file,env}=fresh('present',{onBatch:async()=>{}});
 await seed(env,{originalTitle:'The Matrix'});
 ownerEntry(file,'tmdb_603','Матрица (владелец)');
 const rev=revision(file);
 // move the owner generation after the plan reads it: the plan reads inside the writer, so commit the owner change through a wrapping DB
 const real=env.DB.batch.bind(env.DB);
 env.DB.batch=async statements=>{if(!armed){armed=true;sqlite(file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1;UPDATE owner_review_entry SET generation=(SELECT generation FROM owner_review_authority WHERE id=1)");}return real(statements);};
 await assert.rejects(()=>recordLocalizationSources(env,{...BASE,expectedRevision:rev,requestId:'e1',sources:[src('wikidata','Матрица')]}));
 assert.equal(revision(file),rev);
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film_localization_source')[0].c,0);
}

// 6. writeFilmLocalizationProjection (film): fixed_order/v1 is letterboxd > tmdb > wikidata; each write moves the index to the EXACT resolved winner in the same batch.
{
 const {file,env,batches}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 const project=async(requestId,sources,expectedRevision)=>writeFilmLocalizationProjection(env,{id:ID,expectedRevision,at:T,requestId,sources,inputs:await readProjectionInputs(env,ID,sources)});
 const title=async displayTitle=>exact(env,{displayTitle,originalTitle:'The Matrix',aliases:[]});
 const before=batches.length;
 await project('f1',[src('tmdb','Матрица')],1);
 assert.equal(batches.length,before+1,'one batch');
 assert.equal(batches.at(-1).some(text=>/INSERT INTO film_search_(term|sort)/.test(text)),true);
 assert.equal(await title('Матрица'),'exact');
 // a LOWER-ranked source arrives: tmdb stays the winner, the unit is NOT the Wikidata title
 await project('f2',[src('wikidata','Матрица (Wikidata)',{observedAt:'2026-12-06T09:30:00.000Z'})],2);
 assert.equal(await title('Матрица'),'exact','tmdb still wins over wikidata');
 assert.notEqual(await title('Матрица (Wikidata)'),'exact','the lower-ranked value is not the indexed title');
 // a newer observation of the WINNING source changes the unit
 await project('f3',[src('tmdb','Матрица: новая',{sourceVersion:'v2',observedAt:'2026-12-06T09:45:00.000Z'})],revision(file));
 assert.equal(await title('Матрица: новая'),'exact');
 assert.notEqual(await title('Матрица'),'exact','the replaced title leaves no stale row');
 // a HIGHER-ranked source (letterboxd) arriving takes over
 await project('f4',[src('letterboxd','Матрица LB',{observedAt:'2026-12-06T09:50:00.000Z'})],revision(file));
 assert.equal(await title('Матрица LB'),'exact');
 assert.equal(termsOf(file).includes('новая'),false,'the previous winner terms are gone');
}

// 7. Per-path guards: no index mutation for held, no-op or Person; partial schema through the real writers; rollback; owner revocation.
{
 // held (owner conflict): no batch, the index is unchanged
 const {file,env,batches}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 const sources=[src('tmdb','Матрица')];
 await writeFilmLocalizationProjection(env,{id:ID,expectedRevision:1,at:T,requestId:'g1',sources,inputs:await readProjectionInputs(env,ID,sources)});
 const snapshot=JSON.stringify(unitRows(file)),count=batches.length;
 ownerEntry(file,'tmdb_603','Один');ownerEntry(file,'tmdb_603b','Два',{link:ID});
 const held=await writeFilmLocalizationProjection(env,{id:ID,expectedRevision:revision(file),at:T,requestId:'g2',sources:[src('tmdb','Другое',{observedAt:'2026-12-06T09:59:00.000Z'})],inputs:await readProjectionInputs(env,ID,[src('tmdb','Другое',{observedAt:'2026-12-06T09:59:00.000Z'})])});
 assert.equal(held.held,true,'owner conflict holds the projection');
 assert.equal(batches.length,count,'held: no batch');
 assert.equal(JSON.stringify(unitRows(file)),snapshot,'held: the index is untouched');
}
{
 // no-op: the same observation again writes nothing
 const {file,env,batches}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 const sources=[src('tmdb','Матрица')];
 await writeFilmLocalizationProjection(env,{id:ID,expectedRevision:1,at:T,requestId:'h1',sources,inputs:await readProjectionInputs(env,ID,sources)});
 const snapshot=JSON.stringify(unitRows(file)),count=batches.length;
 const again=await writeFilmLocalizationProjection(env,{id:ID,expectedRevision:revision(file),at:T,requestId:'h2',sources,inputs:await readProjectionInputs(env,ID,sources)});
 assert.equal(again.written,false);
 assert.equal(batches.length,count,'no-op: no batch');
 assert.equal(JSON.stringify(unitRows(file)),snapshot);
}
{
 // Person path: no index or owner statement and no additional read, compared with a world without the index tables
 const run=async kind=>{
  const reads=[];
  const {file,env,batches}=fresh(kind,{onQuery:async q=>{reads.push(String(q?.sql??q?.text??q).replace(/\s+/g,' ').slice(0,80));}});
  await mutatePerson(env,{id:'person:director/1',expectedRevision:0,at:T,person:{roleId:'director/1',contractVersion:1}});
  reads.length=0;batches.length=0;
  await recordLocalizationSources(env,{kind:'person',id:'person:director/1',expectedRevision:1,at:T,requestId:'p1',sources:[src('wikidata','Режиссёр')]});
  return {reads,batch:batches.at(-1)};
 };
 const present=await run('present'),absent=await run('absent');
 assert.equal(present.batch.some(text=>/film_search_|owner_review_/.test(text)),false,'person: no index or owner statement');
 assert.deepEqual(present.reads,absent.reads,'person: the index schema adds no read');
 assert.equal(present.batch.length,absent.batch.length,'person: the same statements');
}
{
 // partial schema through the REAL writers: seed first, drop one table, then call each writer
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 sqlite(file,'DROP TABLE film_search_sort');
 const rev=revision(file);
 await assert.rejects(()=>recordLocalizationSources(env,{...BASE,expectedRevision:rev,requestId:'q1',sources:[src('wikidata','Матрица')]}),code('film_search_index_schema_inconsistent'));
 const sources=[src('tmdb','Матрица')];
 await assert.rejects(async()=>writeFilmLocalizationProjection(env,{id:ID,expectedRevision:rev,at:T,requestId:'q2',sources,inputs:await readProjectionInputs(env,ID,sources)}),code('film_search_index_schema_inconsistent'));
 assert.equal(revision(file),rev,'nothing written');
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film_localization_source')[0].c,0);
}
{
 // receipted projection: success leaves the receipt applied and the index exact; a refused batch (stale revision) rolls the index back too
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 const sources=[src('tmdb','Матрица')];
 const target={kind:'film',id:ID};
 const receipted=async(tag,expectedRevision,callRevision)=>{
  const requestId=await requestIdOf({origin:'epg',operation:'film_dimension',source:{tag}});
  return receiptedWrite(env,{requestId,operation:'film_dimension',origin:'epg',target,expectedRevision,digest:await digestOf({tag}),now:()=>T},{atomic:true,readback:async()=>null,run:async({requestId:rid,attempt,target:t})=>writeFilmLocalizationProjection(env,{id:ID,expectedRevision:callRevision,at:T,requestId:rid,sources,receiptMark:{requestId:rid,attempt,now:T,target:t},inputs:await readProjectionInputs(env,ID,sources)})});
 };
 const before=JSON.stringify(unitRows(file));
 await assert.rejects(()=>receipted('stale',1,0));
 assert.equal(JSON.stringify(unitRows(file)),before,'a stale revision fails the leading CAS: the index snapshot is unchanged');
 assert.equal(revision(file),1);
 // A FAILING RECEIPT TAIL: current revision, valid inputs, a real pending receipt, but a mark of the wrong attempt (valid shape). The batch reaches the tail: the index replacement comes before
 // the revision bump, which comes before the receipt UPDATE and its changes() assertion, and the whole batch is refused with nothing written (source, dimension, revision, receipt and index).
 const state=()=>JSON.stringify({sources:rows(file,'SELECT source,value,observed_at FROM film_localization_source ORDER BY source'),dimension:rows(file,"SELECT status,source,value FROM film_dimension WHERE dimension='localization'"),revision:revision(file),index:unitRows(file),applied:rows(file,"SELECT COUNT(*) c FROM canonical_write_receipt WHERE state='applied'")[0].c});
 const preState=state();let submitted=null;
 const wrongRequest=await requestIdOf({origin:'epg',operation:'film_dimension',source:{tag:'wrong-attempt'}});
 const tailEnv={DB:{...env.DB,batch:async list=>{const texts=list.map(item=>item.text??item.sql);if(texts.some(text=>/film_search_/.test(text)))submitted=texts;return env.DB.batch(list);}}};
 const tailError=await receiptedWrite(env,{requestId:wrongRequest,operation:'film_dimension',origin:'epg',target,expectedRevision:1,digest:await digestOf({tag:'wrong-attempt'}),now:()=>T},{atomic:true,readback:async()=>null,run:async({requestId:rid,attempt,target:t})=>writeFilmLocalizationProjection(tailEnv,{id:ID,expectedRevision:1,at:T,requestId:rid,sources,receiptMark:{requestId:rid,attempt:attempt+1,now:T,target:t},inputs:await readProjectionInputs(env,ID,sources)})}).then(()=>null,error=>error);
 assert.equal(tailError?.code,'film_person_precondition','the failing receipt tail is a typed refusal');
 assert.ok(submitted,'the refused batch contained the index replacement');
 const at=pattern=>submitted.findIndex(text=>pattern.test(text));
 const indexAt=at(/INSERT INTO film_search_(term|sort)/),bumpAt=at(/INSERT INTO canonical_revision/),receiptAt=at(/canonical_write_receipt/),changesAt=at(/changes\(\)/);
 assert.ok(indexAt>=0&&bumpAt>indexAt&&receiptAt>bumpAt&&changesAt>=receiptAt,'order: index unit, then the revision bump, then the receipt tail and its changes() assertion '+JSON.stringify([indexAt,bumpAt,receiptAt,changesAt]));
 const afterState=JSON.parse(state()),before0=JSON.parse(preState);
 assert.deepEqual({...afterState},{...before0},'nothing written: sources, dimension, revision, index and applied receipts are identical');
 assert.equal(rows(file,"SELECT COUNT(*) c FROM canonical_write_receipt WHERE request_id='"+wrongRequest+"' AND state='applied'")[0].c,0,'the receipt is not applied');
 const ok=await receipted('ok',1,1);
 assert.equal(ok.state,'applied');
 assert.equal(await exact(env,{displayTitle:'Матрица',originalTitle:'The Matrix',aliases:[]}),'exact');
 assert.equal(rows(file,"SELECT COUNT(*) c FROM canonical_write_receipt WHERE state='applied'")[0].c,1);
}
{
 // owner revocation: removing the owner row (a whole-set commit at a new generation) returns the title to the source value on the next write
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 ownerEntry(file,'tmdb_603','Матрица (владелец)');
 await recordLocalizationSources(env,{...BASE,expectedRevision:1,requestId:'r1',sources:[src('wikidata','Матрица')]});
 assert.equal(await exact(env,{displayTitle:'Матрица (владелец)',originalTitle:'The Matrix',aliases:[]}),'exact');
 sqlite(file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1;DELETE FROM owner_review_entry");
 await recordLocalizationSources(env,{...BASE,expectedRevision:2,requestId:'r2',sources:[src('wikidata','Матрица 2',{sourceVersion:'v2',observedAt:'2026-12-06T09:30:00.000Z'})]});
 assert.equal(await exact(env,{displayTitle:'Матрица 2',originalTitle:'The Matrix',aliases:[]}),'exact','the revoked owner value no longer outranks the source');
}

fs.rmSync(root,{recursive:true,force:true});
console.log('film-search-index-localization-writers: ok');
