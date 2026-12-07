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
import {filmSearchIndexMaintenanceActive,FILM_SEARCH_INDEX_MAINTENANCE} from '../src/film-search-index-writer.js';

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

const sqlOf=item=>item.__sql??item.text??item.sql;
function traced(kind){
 const w=fresh(kind);
 const queries=[],batches=[];
 const base=w.env.DB;
 const DB={...base,prepare(sql){const prepared=base.prepare(sql);return {bind(...params){const statement=prepared.bind(...params);statement.__sql=sql;return statement;},first:(...a)=>{queries.push(sql);return prepared.first(...a);},all:(...a)=>{queries.push(sql);return prepared.all(...a);},run:(...a)=>{queries.push(sql);return prepared.run(...a);}};},batch:async list=>{batches.push(list.map(sqlOf));return base.batch(list);}};
 return {...w,env:{DB},queries,batches};
}
const calls={
 mutateFilm:(env,rev)=>mutateFilm(env,{id:ID,expectedRevision:rev,at:T,film:{contractVersion:1,originalTitle:'The Matrix',externalIds:[{scheme:'tmdb',value:'603',trusted:true}],aliases:[{kind:'alternative',value:'Matrix'}]}}),
 writeFilmFacts:(env,rev)=>writeFilmFacts(env,{id:ID,expectedRevision:rev,at:T,requestId:'dark-facts',film:{contractVersion:1,originalTitle:'The Matrix',source:'tmdb'},localization:{sources:[{source:'tmdb',value:'Матрица',sourceVersion:'v1',provenance:{query:'label'},observedAt:'2026-12-06T09:00:00.000Z'}]}}),
 recordLocalizationSources:(env,rev)=>recordLocalizationSources(env,{kind:'film',id:ID,at:T,expectedRevision:rev,requestId:'dark-sources',sources:[src('wikidata','Матрица')]}),
 writeFilmLocalizationProjection:async(env,rev)=>{const sources=[src('tmdb','Матрица ТМДБ')];return writeFilmLocalizationProjection(env,{id:ID,expectedRevision:rev,at:T,requestId:'dark-projection',sources,inputs:await readProjectionInputs(env,ID,sources)});},
};

// 0. The shipped gate is closed and static.
assert.equal(FILM_SEARCH_INDEX_MAINTENANCE,false,'the static gate is closed');
assert.equal(filmSearchIndexMaintenanceActive(),false,'maintenance is dark in this process');

// 1. Every writer path: identical statements and reads for absent, present and partial schema; empty index; no refusal.
for(const name of Object.keys(calls)){
 const runs={};
 for(const kind of ['absent','present','partial']){
  const w=traced(kind);
  await seed(w.env,{originalTitle:'The Matrix'});
  const revision=Number(rows(w.file,`SELECT revision r FROM canonical_revision WHERE kind='film' AND id='${ID}'`)[0].r);
  w.batches.length=0;w.queries.length=0;
  await calls[name](w.env,revision);
  runs[kind]={batches:w.batches.slice(),queries:w.queries.slice()};
  if(kind!=='absent')assert.equal(rows(w.file,'SELECT COUNT(*) c FROM film_search_term')[0].c,0,name+' '+kind+': no term row');
  if(kind==='present')assert.equal(rows(w.file,'SELECT COUNT(*) c FROM film_search_sort')[0].c,0,name+' '+kind+': no sort row');
 }
 assert.ok(runs.absent.batches.length>0,name+': the writer committed');
 assert.equal(runs.absent.batches.flat().some(text=>/film_search_/.test(text)),false,name+': the legacy batch names no index table');
 assert.deepEqual(runs.present.batches,runs.absent.batches,name+': both tables present, dark: the very same statements as the legacy path');
 assert.deepEqual(runs.partial.batches,runs.absent.batches,name+': a partial schema does not block or change the write');
 assert.deepEqual(runs.present.queries,runs.absent.queries,name+': no read made only for the index (schema probe, name or owner evidence)');
 assert.deepEqual(runs.partial.queries,runs.absent.queries,name+': no schema probe on a partial schema');
}

// 2. A merge on the same schemas: the legacy merge, no index statements, index tables empty.
for(const kind of ['absent','present','partial']){
 const w=traced(kind);
 await seed(w.env,{originalTitle:'The Matrix'});
 await mutateFilm(w.env,{id:'film:tmdb:604',expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:'Reloaded',externalIds:[{scheme:'tmdb',value:'604',trusted:true}]}});
 const rev=id=>Number(rows(w.file,`SELECT revision r FROM canonical_revision WHERE kind='film' AND id='${id}'`)[0].r);
 w.batches.length=0;
 await mergeFilms(w.env,{from:'film:tmdb:604',to:ID,expected:{from:rev('film:tmdb:604'),to:rev(ID)},at:T,evidence:{verified:true}});
 assert.equal(w.batches.flat().some(text=>/film_search_|merged_title|merged_owner_candidate/.test(text)),false,kind+': the merge writes no index or merged-name statement');
 assert.equal(rows(w.file,"SELECT COUNT(*) c FROM film_alias WHERE kind LIKE 'merged_%'")[0].c,0,kind+': no merged-name alias');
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

// 4. The explicit offline mode opens the gate for this process only (last: it affects nothing else in this file).
await import('./film-search-index-offline-mode.mjs');
assert.equal(filmSearchIndexMaintenanceActive(),true,'the offline test mode opens the gate');
console.log('film-search-index-dark-gate: ok');
