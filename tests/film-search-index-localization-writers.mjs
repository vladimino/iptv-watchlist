// AIR-808 S3.2c (ADR 0243 decision 3): the localization source writer and the projection write maintain the derived search index unit in their OWN fenced batch, on the sqlite3-CLI D1
// stand-in over the real migration chain. No Worker, R2, TMDB or production access. The index is inert while its tables are absent; with the tables present the owner domain must be
// provably D1-authoritative, a partial schema fails closed, an owner conflict never indexes a lower tier, and an owner commit between plan and commit refuses the whole batch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm,mergeFilms,MUTATION_STATEMENT_CAP} from '../src/canonical-mutations.js';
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
 const partial=fresh('partial');
 await assert.rejects(()=>seed(partial.env,{originalTitle:'The Matrix'}),code('film_search_index_schema_inconsistent'));
 assert.equal(revision(partial.file),0,'partial schema: nothing written');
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

// 6. writeFilmLocalizationProjection (film): the projected row and sources move the index in the same batch.
{
 const {file,env,batches}=fresh();
 await seed(env,{originalTitle:'The Matrix'});
 const sources=[src('tmdb','Матрица')];
 const before=batches.length;
 await writeFilmLocalizationProjection(env,{id:ID,expectedRevision:1,at:T,requestId:'f1',sources,inputs:await readProjectionInputs(env,ID,sources)});
 assert.equal(batches.length,before+1,'one batch');
 const texts=batches.at(-1);
 assert.equal(texts.some(text=>/INSERT INTO film_search_(term|sort)/.test(text)),true);
 assert.equal(await exact(env,{displayTitle:'Матрица',originalTitle:'The Matrix',aliases:[]}),'exact');
 const better=[src('wikidata','Матрица (Wikidata)',{sourceVersion:'v2',observedAt:'2026-12-06T09:30:00.000Z'})];
 await writeFilmLocalizationProjection(env,{id:ID,expectedRevision:2,at:T,requestId:'f2',sources:better,inputs:await readProjectionInputs(env,ID,better)});
 const exactAfter=(await filmSearchIndexReadback(env.DB,{filmId:ID,displayTitle:'Матрица (Wikidata)',originalTitle:'The Matrix',aliases:[]})).state;
 const alt=(await filmSearchIndexReadback(env.DB,{filmId:ID,displayTitle:'Матрица',originalTitle:'The Matrix',aliases:[]})).state;
 assert.equal(exactAfter==='exact'||alt==='exact',true,'the index equals the resolved title after the second projection');
}

fs.rmSync(root,{recursive:true,force:true});
console.log('film-search-index-localization-writers: ok');
