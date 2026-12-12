// AIR-899 S5b-R R2: offline executable operator package for dark-reader traversal (ADR 0243).
// Reuses `searchFilms` / `filmSearchResponse` unchanged — no second reader and no runtime surface.
// Reuses the reviewed W2 REST adapter (`createW2Adapter`) for production exports and shadow load/query;
// does NOT use or relax `scripts/d1-migration-window-production.mjs`.
// Touches no network unless a future scoped owner GO supplies credentials and invokes `run` —
// offline `classes` / `plan` / `prove` never contact Cloudflare. Nothing here is that GO.
//
//   node scripts/film-search-r2-harness.mjs classes  — pinned query-class registry + hard digest
//   node scripts/film-search-r2-harness.mjs plan     — exact proposed operation (notAGo)
//   node scripts/film-search-r2-harness.mjs prove    — offline mocked lifecycle proof (no network)
//
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {FILM_SEARCH_WORK_BOUND,FILM_SEARCH_SET_MAX,searchFilms,compareFilmSearchText} from '../src/film-search-reader.js';
import * as Search from '../src/domain/film-search.js';
import * as Index from '../src/domain/film-search-index.js';
import {assertReadOnly} from './schema-preflight.mjs';
import {createW2Adapter,W2AdapterError} from './film-search-w2-adapter.mjs';

export {createW2Adapter,W2AdapterError};

export class R2HarnessError extends Error{
 constructor(code,message,details={}){
  super(message);this.name='R2HarnessError';this.code=code;this.details=details;
 }
}

// Provisional engineering defaults — measured by R2, never product caps (ADR 0243 decision 4).
export const DEFAULT_OPTIONS=Object.freeze({workBound:FILM_SEARCH_WORK_BOUND,setMax:FILM_SEARCH_SET_MAX});

// Runaway guards for one authorized R2 harness run (GO may lower). Not latency product gates.
export const R2_CAPS=Object.freeze({
 pagesPerQuery:5000,
 pagesTotal:50000,
 rowsReadProviderTotal:50000000,
 msWallTotal:1800000,
 exportRowsReadTotal:2000000,
 exportMsTotal:120000,
 exportPageRows:1000,
 loadBatchStatements:200,
 loadBatchBytes:512*1024,
});

export const PRODUCTION_TARGET=Object.freeze({
 name:'iptv',
 uuid:'3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb',
});
export const SHADOW_NAME='iptv-s5b-r2-shadow';

// Required page.work fields — missing/non-numeric fails closed (never defaulted to zero).
export const REQUIRED_WORK_FIELDS=Object.freeze([
 'statements','roundTrips','rowsRead','driverRows','probeStatements','hydrationStatements','selectivityStatements','latencyMs',
]);

// Full-catalog export closure for same-dataset oracle + real collaborators on the shadow.
// Each entry is keyset-paginated SELECT * (or the singleton authority/schema read). Identifiers stay operator-local.
export const EXPORT_TABLES=Object.freeze([
 Object.freeze({id:'schema_contract',sql:'SELECT id, version, note FROM schema_contract WHERE id = 1',keyset:false}),
 Object.freeze({id:'film_person_authority',sql:'SELECT id, mode, cutover, generation FROM film_person_authority WHERE id = 1',keyset:false}),
 Object.freeze({id:'film',sql:'SELECT * FROM film',orderBy:'id',keyset:true}),
 Object.freeze({id:'film_alias',sql:'SELECT * FROM film_alias',orderBy:'film_id, kind, value',keyset:true}),
 Object.freeze({id:'film_redirect',sql:'SELECT * FROM film_redirect',orderBy:'from_id',keyset:true}),
 Object.freeze({id:'film_external_id',sql:'SELECT * FROM film_external_id',orderBy:'scheme, value',keyset:true}),
 Object.freeze({id:'film_metadata',sql:'SELECT * FROM film_metadata',orderBy:'film_id',keyset:true}),
 Object.freeze({id:'watchlist_film',sql:'SELECT * FROM watchlist_film',orderBy:'film_id',keyset:true}),
 Object.freeze({id:'film_dimension',sql:'SELECT * FROM film_dimension',orderBy:'film_id, dimension',keyset:true}),
 Object.freeze({id:'film_localization_source',sql:'SELECT * FROM film_localization_source',orderBy:'film_id, source, locale',keyset:true}),
 Object.freeze({id:'owner_review_entry_film',sql:"SELECT * FROM owner_review_entry WHERE kind = 'film'",orderBy:'source_key',keyset:true}),
 Object.freeze({id:'film_search_term',sql:'SELECT * FROM film_search_term',orderBy:'kind, term, film_id, name_id',keyset:true}),
 Object.freeze({id:'film_search_sort',sql:'SELECT * FROM film_search_sort',orderBy:'film_id',keyset:true}),
]);

export const QUERY_CLASSES=Object.freeze([
 Object.freeze({id:'exact_name',sort:'relevance',mode:'text',intent:'tier-1 exact name match',needsQ:true,density:'selective'}),
 Object.freeze({id:'prefix_name',sort:'relevance',mode:'text',intent:'tier-2 name prefix',needsQ:true,density:'selective'}),
 Object.freeze({id:'substring_rare',sort:'relevance',mode:'text',intent:'tier-3 rare trigram / selective substring',needsQ:true,density:'rare'}),
 Object.freeze({id:'substring_dense',sort:'relevance',mode:'text',intent:'tier-3 dense trigram / dense substring',needsQ:true,density:'dense'}),
 Object.freeze({id:'short_tokens',sort:'relevance',mode:'text',intent:'short-token driver (every token < 3 chars)',needsQ:true,density:'mixed'}),
 Object.freeze({id:'browse',sort:'alphabetical',mode:'browse',intent:'full named browse walk',needsQ:false,density:'full'}),
 Object.freeze({id:'alphabetical_text',sort:'alphabetical',mode:'text',intent:'alphabetical with a text constraint',needsQ:true,density:'mixed'}),
 Object.freeze({id:'watchlist_filter',sort:'alphabetical',mode:'browse',intent:'selective watchlist filter (available domain)',needsQ:false,filters:Object.freeze({watchlist:'true'}),density:'selective'}),
]);

export function classesDigest(){
 return createHash('sha256').update(JSON.stringify(QUERY_CLASSES.map(c=>[c.id,c.sort,c.mode,c.intent,c.needsQ,c.density,c.filters||null]))).digest('hex');
}
// Hard pin: any QUERY_CLASSES change must update this constant and the GO text together.
export const CLASSES_DIGEST='f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b';
if(classesDigest()!==CLASSES_DIGEST)throw new Error('CLASSES_DIGEST drift: re-pin the GO text');

export function inputForClass(klass,q){
 const input={sort:klass.sort,limit:25};
 if(klass.needsQ){
  if(typeof q!=='string'||!q)throw new R2HarnessError('class_requires_q','class '+klass.id+' requires a query string');
  input.q=q;
 }
 if(klass.filters)Object.assign(input,klass.filters);
 return input;
}

export function createBudget(caps=R2_CAPS){
 return {
  caps:Object.freeze({...caps}),
  pagesTotal:0,
  rowsReadProvider:0,
  msWall:0,
  exportRowsRead:0,
  exportMs:0,
  startedAt:Date.now(),
 };
}

function finiteNonNeg(value){
 return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
}

export function assertProviderMeta(meta,label='provider'){
 const rows_read=finiteNonNeg(meta?.rows_read);
 const rows_written=finiteNonNeg(meta?.rows_written);
 const duration=finiteNonNeg(meta?.duration);
 if(rows_read===null||rows_written===null||duration===null)throw new R2HarnessError('provider_meta_invalid',label+' lacks actual numeric rows_read/rows_written/duration',{meta});
 if(rows_written!==0)throw new R2HarnessError('provider_wrote_rows',label+' wrote rows: '+rows_written,{meta});
 return {rows_read,rows_written,duration};
}

export function holdpointBeforeRequest(budget,{kind='traversal',rowsHint=0,msHint=0}={}){
 const wall=Date.now()-budget.startedAt;
 if(wall>=budget.caps.msWallTotal)throw new R2HarnessError('cap_wall','wall budget exhausted before next request',{wall,cap:budget.caps.msWallTotal});
 if(kind==='export'){
  if(budget.exportRowsRead+rowsHint>=budget.caps.exportRowsReadTotal)throw new R2HarnessError('cap_export_rows','export rows_read budget would be exceeded',{used:budget.exportRowsRead,cap:budget.caps.exportRowsReadTotal});
  if(budget.exportMs+msHint>=budget.caps.exportMsTotal)throw new R2HarnessError('cap_export_ms','export duration budget would be exceeded',{used:budget.exportMs,cap:budget.caps.exportMsTotal});
  return;
 }
 if(budget.pagesTotal>=budget.caps.pagesTotal)throw new R2HarnessError('cap_pages_total','pagesTotal budget exhausted before next page',{used:budget.pagesTotal,cap:budget.caps.pagesTotal});
 if(budget.rowsReadProvider+rowsHint>=budget.caps.rowsReadProviderTotal)throw new R2HarnessError('cap_provider_rows','provider rows_read budget would be exceeded',{used:budget.rowsReadProvider,cap:budget.caps.rowsReadProviderTotal});
}

export function recordProviderMeta(budget,meta,{kind='traversal'}={}){
 const ok=assertProviderMeta(meta);
 budget.rowsReadProvider+=ok.rows_read;
 budget.msWall=Date.now()-budget.startedAt;
 if(kind==='export'){
  budget.exportRowsRead+=ok.rows_read;
  budget.exportMs+=ok.duration;
 }
 return ok;
}

export function validatePageWork(page){
 const work=page?.work;
 if(!work||typeof work!=='object')throw new R2HarnessError('work_missing','page.work is required');
 if(typeof work.plan!=='string'||!work.plan)throw new R2HarnessError('work_plan_missing','page.work.plan is required');
 for(const field of REQUIRED_WORK_FIELDS){
  const value=work[field];
  if(typeof value!=='number'||!Number.isFinite(value)||value<0)throw new R2HarnessError('work_field_invalid','page.work.'+field+' must be a finite non-negative number',{field,value});
 }
 return work;
}

export function summarizePageWork(pages,{failClosed=true}={}){
 const perPage=pages.map((page,index)=>{
  const work=failClosed?validatePageWork(page):(page.work||{});
  return {
   index,
   plan:work.plan??null,
   empty:Boolean(page.next)&&((page.items||[]).filter(item=>item.kind!=='identity').length===0),
   workBound:Boolean(page.workBound),
   items:((page.items||[]).filter(item=>item.kind!=='identity')).length,
   // Reader logical counters (returned-row accounting inside the reader — NOT provider rows_read).
   reader:{
    statements:work.statements,
    roundTrips:work.roundTrips,
    rowsRead:work.rowsRead,
    driverRows:work.driverRows,
    probeStatements:work.probeStatements,
    hydrationStatements:work.hydrationStatements,
    selectivityStatements:work.selectivityStatements,
    latencyMs:work.latencyMs,
   },
   selectivity:work.selectivity??null,
  };
 });
 const sum=(path)=>perPage.reduce((n,row)=>{
  const value=path.split('.').reduce((o,k)=>o?.[k],row);
  return n+(typeof value==='number'&&Number.isFinite(value)?value:0);
 },0);
 return {
  pages:perPage.length,
  emptyContinuations:perPage.filter(row=>row.empty).length,
  readerTotals:{
   statements:sum('reader.statements'),
   roundTrips:sum('reader.roundTrips'),
   rowsRead:sum('reader.rowsRead'),
   driverRows:sum('reader.driverRows'),
   probeStatements:sum('reader.probeStatements'),
   hydrationStatements:sum('reader.hydrationStatements'),
   selectivityStatements:sum('reader.selectivityStatements'),
   latencyMs:sum('reader.latencyMs'),
  },
  perPage,
 };
}

// D1-shaped read-only binding: SELECT only, provider meta required, shared budget holdpoints.
// `sendQuery(sql, params) -> {results, meta}` is injected (W2 adapter path or offline stand-in meter).
export function createReadOnlyTraversalDb({sendQuery,budget,accounting=null}={}){
 if(typeof sendQuery!=='function')throw new R2HarnessError('configuration','sendQuery is required');
 if(!budget)throw new R2HarnessError('configuration','budget is required');
 async function runSelect(sql,params){
  const screened=assertReadOnly(sql);
  holdpointBeforeRequest(budget,{kind:'traversal'});
  const answer=await sendQuery(screened,params||[]);
  const meta=recordProviderMeta(budget,answer?.meta,{kind:'traversal'});
  if(!Array.isArray(answer?.results))throw new R2HarnessError('provider_shape','traversal query must return a results array');
  accounting?.push?.({sql:screened,params:params||[],meta,rows:answer.results.length});
  return {results:answer.results,meta};
 }
 return Object.freeze({
  prepare(sql){
   const screened=assertReadOnly(sql);
   return {
    bind(...params){
     // Carry sql/text/params so db.batch(prepared) matches the D1 stand-in / reader contract.
     return {
      sql:screened,
      text:screened,
      params,
      async first(){const out=await runSelect(screened,params);return out.results[0]??null;},
      async all(){const out=await runSelect(screened,params);return {success:true,results:out.results,meta:out.meta};},
      async run(){throw new R2HarnessError('read_only_traversal','traversal DB refuses run() before send');},
     };
    },
    first(){return this.bind().first();},
    all(){return this.bind().all();},
    run(){throw new R2HarnessError('read_only_traversal','traversal DB refuses run() before send');},
   };
  },
  async batch(statements){
   if(!Array.isArray(statements)||!statements.length)throw new R2HarnessError('batch_empty','batch requires statements');
   for(const item of statements){
    const text=item?.text??item?.sql;
    if(typeof text!=='string')throw new R2HarnessError('batch_shape','batch items need sql/text');
    assertReadOnly(text);
   }
   const out=[];
   for(const item of statements){
    const text=item.text??item.sql;
    const params=item.params||[];
    const answer=await runSelect(assertReadOnly(text),params);
    out.push({success:true,results:answer.results,meta:answer.meta});
   }
   return out;
  },
 });
}

// Wrap a W2 shadow adapter into the traversal DB (writes refused before send; one attempt per query).
export function traversalDbFromW2Adapter(adapter,budget,accounting=null){
 if(adapter?.readOnly)throw new R2HarnessError('configuration','traversal needs a shadow adapter with prepare; production readOnly uses exportRead only');
 return createReadOnlyTraversalDb({
  budget,
  accounting,
  async sendQuery(sql,params){
   const item=await adapter.db.prepare(sql).bind(...params).all();
   // W2 adapter's all() returns {results}; meta was recorded on adapter.requests — pull the last meta.
   const last=adapter.requests[adapter.requests.length-1];
   const meta=last?.metas?.[0];
   return {results:item.results||[],meta};
  },
 });
}

export async function verifyIdentity(adapter,{uuid,name},label='target'){
 const described=await adapter.describe();
 if(described.uuid!==uuid||described.name!==name){
  throw new R2HarnessError('identity_mismatch',label+' identity mismatch',{expected:{uuid,name},actual:described});
 }
 return described;
}

export async function exportTable(prodAdapter,table,budget,{pageRows=R2_CAPS.exportPageRows}={}){
 const rows=[];
 if(!table.keyset){
  holdpointBeforeRequest(budget,{kind:'export'});
  const out=await prodAdapter.exportRead(table.sql);
  recordProviderMeta(budget,out.meta,{kind:'export'});
  rows.push(...out.rows);
  return {id:table.id,rows,pages:1,metaTotal:out.meta};
 }
 let pages=0;
 let after=null;
 for(;;){
  holdpointBeforeRequest(budget,{kind:'export'});
  const sql=after==null
   ?`${table.sql} ORDER BY ${table.orderBy} LIMIT ${pageRows}`
   :`${table.sql} WHERE (${table.orderBy}) > (${after.map(()=>'?').join(',')}) ORDER BY ${table.orderBy} LIMIT ${pageRows}`;
  // exportRead accepts a single SQL string; for keyset continuation we need binds — use a one-shot readOnly query through a bound helper.
  // Production instance is readOnly and has no prepare; encode literals via export page helper below.
  const rendered=after==null?sql:renderKeyset(table,after,pageRows);
  const out=await prodAdapter.exportRead(rendered);
  recordProviderMeta(budget,out.meta,{kind:'export'});
  pages+=1;
  rows.push(...out.rows);
  if(out.rows.length<pageRows)break;
  after=keysetCursor(out.rows[out.rows.length-1],table.orderBy);
 }
 return {id:table.id,rows,pages};
}

function quoteLiteral(value){
 if(value==null)return 'NULL';
 if(typeof value==='number'&&Number.isFinite(value))return String(value);
 if(typeof value==='boolean')return value?'1':'0';
 return "'"+String(value).replace(/'/g,"''")+"'";
}
function keysetCursor(row,orderBy){
 return orderBy.split(',').map(part=>{
  const col=part.trim().split(/\s+/)[0];
  if(!(col in row))throw new R2HarnessError('export_keyset','missing keyset column '+col);
  return row[col];
 });
}
function renderKeyset(table,after,pageRows){
 const cols=table.orderBy.split(',').map(part=>part.trim());
 const tuple=after.map(quoteLiteral).join(', ');
 return `${table.sql} WHERE (${cols.join(', ')}) > (${tuple}) ORDER BY ${table.orderBy} LIMIT ${pageRows}`;
}

export async function exportAll(prodAdapter,budget,{tables=EXPORT_TABLES}={}){
 if(!prodAdapter?.readOnly)throw new R2HarnessError('configuration','production exports require readOnly W2 adapter (writes refused before send)');
 const exported={};
 for(const table of tables){
  exported[table.id]=await exportTable(prodAdapter,table,budget);
 }
 return exported;
}

export function consistencyChecks(counts){
 const required=['film','film_alias','film_redirect','film_search_term','film_search_sort','watchlist_film','film_metadata'];
 for(const key of required){
  if(!Number.isInteger(counts?.[key])||counts[key]<0)throw new R2HarnessError('consistency_counts','missing count for '+key,{counts});
 }
 if(counts.film_search_sort_orphans!==0)throw new R2HarnessError('consistency_orphans','film_search_sort orphans against film',{orphans:counts.film_search_sort_orphans});
 if(counts.film!==counts.film_search_sort)throw new R2HarnessError('consistency_sort_coverage','film_search_sort count must equal film count',{film:counts.film,sort:counts.film_search_sort});
 if(counts.redirect_sources_still_films!==0)throw new R2HarnessError('consistency_redirect','redirect from_id still present as film row',{n:counts.redirect_sources_still_films});
 return {ok:true,counts};
}

export const CONSISTENCY_SQL=Object.freeze({
 film:"SELECT COUNT(*) AS n FROM film",
 film_alias:"SELECT COUNT(*) AS n FROM film_alias",
 film_redirect:"SELECT COUNT(*) AS n FROM film_redirect",
 film_search_term:"SELECT COUNT(*) AS n FROM film_search_term",
 film_search_sort:"SELECT COUNT(*) AS n FROM film_search_sort",
 watchlist_film:"SELECT COUNT(*) AS n FROM watchlist_film",
 film_metadata:"SELECT COUNT(*) AS n FROM film_metadata",
 film_search_sort_orphans:"SELECT COUNT(*) AS n FROM film_search_sort s LEFT JOIN film f ON f.id = s.film_id WHERE f.id IS NULL",
 redirect_sources_still_films:"SELECT COUNT(*) AS n FROM film_redirect r JOIN film f ON f.id = r.from_id",
 schema:"SELECT version AS n FROM schema_contract WHERE id = 1",
});

// Build catalog facts for the independent oracle from canonical rows (not the search index).
export function catalogFromRows({films,aliases,metadata,watchlist,displayTitles}){
 const aliasMap=new Map();
 for(const row of aliases||[]){
  if(!aliasMap.has(row.film_id))aliasMap.set(row.film_id,[]);
  aliasMap.get(row.film_id).push(row.value);
 }
 const metaMap=new Map((metadata||[]).map(row=>[row.film_id,row]));
 const watch=new Set((watchlist||[]).map(row=>row.film_id));
 const titles=displayTitles instanceof Map?displayTitles:new Map(Object.entries(displayTitles||{}));
 const catalog=new Map();
 for(const row of films||[]){
  const display=titles.get(row.id);
  const displayTitle=typeof display==='string'?display:display?.value??null;
  const originalTitle=row.original_title??null;
  const built=Index.buildFilmSearchRows({
   filmId:row.id,
   displayTitle,
   originalTitle,
   aliases:aliasMap.get(row.id)||[],
  });
  const meta=metaMap.get(row.id);
  catalog.set(row.id,{
   id:row.id,
   displayTitle,
   originalTitle,
   aliases:aliasMap.get(row.id)||[],
   year:meta?.year??null,
   runtime:meta?.runtime??null,
   genres:meta?.genres_json?JSON.parse(meta.genres_json):[],
   watch:watch.has(row.id),
   names:built.names,
   sort:built.sort,
  });
 }
 return catalog;
}

const cmp=compareFilmSearchText;
const cmpKey=(a,b)=>{for(let i=0;i<Math.min(a.length,b.length);i+=1){const d=cmp(a[i],b[i]);if(d)return d;}return a.length-b.length;};
const passes=(film,f)=>{
 if(f.watchlist!==null&&film.watch!==f.watchlist)return false;
 return true;
};

export function oracleRelevance(catalog,query,filters={watchlist:null}){
 const parsed=Search.parseFilmSearchQuery(query);
 const long=parsed.tokens.some(token=>Array.from(token).length>=Search.FILM_SEARCH_SUBSTRING_MIN);
 const rows=[];
 for(const [id,film] of catalog){
  if(!passes(film,filters))continue;
  const tiers=film.names.map(name=>Search.filmSearchNameTier(name.text,parsed));
  const best=Math.min(...tiers.filter(t=>t!==null),9);
  if(best===9)continue;
  const matched=film.names.filter((_,i)=>tiers[i]===best);
  let key,name;
  if(best===1){key=[id];name=matched[0];}
  else if(best===2){const sorted=matched.slice().sort((a,b)=>cmp(a.text,b.text)||a.nameId-b.nameId);key=[sorted[0].text,id];name=sorted[0];}
  else if(long){name=matched.slice().sort((a,b)=>a.nameId-b.nameId)[0];key=[id];}
  else{
   const all=matched.flatMap(n=>n.text.split(' ').filter(word=>word.startsWith(parsed.tokens[0])).map(word=>({word,nameId:n.nameId,n}))).sort((a,b)=>cmp(a.word,b.word)||a.nameId-b.nameId);
   name=all[0].n;key=[all[0].word,id];
  }
  rows.push({id,tier:best,key,name});
 }
 rows.sort((a,b)=>a.tier-b.tier||cmpKey(a.key,b.key));
 return rows.map(row=>row.id);
}

export function oracleAlpha(catalog,query='',filters={watchlist:null}){
 const parsed=query?Search.parseFilmSearchQuery(query):null;
 const rows=[];
 for(const [id,film] of catalog){
  if(!passes(film,filters))continue;
  if(parsed&&parsed.tokens.length){
   const best=Search.filmSearchBestMatch(film.names.map(n=>n.text),parsed);
   if(!best)continue;
  }
  rows.push({id,unnamed:film.sort.unnamed,sortKey:film.sort.sortKey});
 }
 rows.sort((a,b)=>a.unnamed-b.unnamed||(a.unnamed?0:cmp(a.sortKey,b.sortKey))||cmp(a.id,b.id));
 return rows.map(row=>row.id);
}

export function orderedParity(actualIds,expectedIds){
 const unique=new Set(actualIds).size===actualIds.length;
 const same=unique&&actualIds.length===expectedIds.length&&actualIds.every((id,i)=>id===expectedIds[i]);
 return {ok:same,unique,actualCount:actualIds.length,expectedCount:expectedIds.length};
}

// Deterministic query derivation with tier/density witnesses over canonical catalog names.
export function deriveClassQueries(catalog){
 const names=[];
 for(const film of catalog.values())for(const name of film.names)names.push({filmId:film.id,text:name.text,nameId:name.nameId});
 if(!names.length)throw new R2HarnessError('derive_empty','catalog has no searchable names');

 const byExact=new Map();
 for(const n of names){
  if(!byExact.has(n.text))byExact.set(n.text,new Set());
  byExact.get(n.text).add(n.filmId);
 }
 const exactEntry=[...byExact.entries()].find(([,films])=>films.size===1);
 if(!exactEntry)throw new R2HarnessError('derive_exact','no unique exact name');
 const exactQ=exactEntry[0];

 let prefixQ=null,prefixWitness=null;
 for(const n of names){
  if(n.text.length<2)continue;
  const cand=n.text.slice(0,Math.min(4,n.text.length-1));
  if(!cand||byExact.has(cand))continue;
  const tier=Search.filmSearchNameTier(n.text,Search.parseFilmSearchQuery(cand));
  if(tier===2){prefixQ=cand;prefixWitness={filmId:n.filmId,name:n.text,tier};break;}
 }
 if(!prefixQ)throw new R2HarnessError('derive_prefix','no proper prefix candidate');

 const gramHits=new Map();
 for(const n of names){
  const text=n.text;
  for(let i=0;i<=text.length-3;i+=1){
   const gram=text.slice(i,i+3);
   const isPrefix=text.startsWith(gram);
   const isInterior=i>0&&!isPrefix;
   if(!isInterior)continue;
   if(!gramHits.has(gram))gramHits.set(gram,{films:new Set(),interior:true});
   gramHits.get(gram).films.add(n.filmId);
  }
 }
 const rare=[...gramHits.entries()].filter(([,v])=>v.films.size===1).sort((a,b)=>a[0]<b[0]?-1:1)[0];
 const dense=[...gramHits.entries()].sort((a,b)=>b[1].films.size-a[1].films.size||(a[0]<b[0]?-1:1))[0];
 if(!rare||!dense)throw new R2HarnessError('derive_substring','no interior gram candidates');

 let shortQ=null,shortWitness=null;
 for(const film of catalog.values()){
  const words=film.names.flatMap(n=>n.text.split(' ').filter(Boolean));
  const shorts=words.filter(w=>Array.from(w).length>0&&Array.from(w).length<3);
  if(shorts.length<2)continue;
  const a=shorts[0].slice(0,1);
  const b=shorts[1].slice(0,1);
  const q=`${a} ${b}`;
  if(byExact.has(Search.normalizeFilmSearchText(q)))continue;
  const parsed=Search.parseFilmSearchQuery(q);
  if(parsed.tokens.length!==2)continue;
  if(parsed.tokens.some(t=>Array.from(t).length>=3))continue;
  const tier=Search.filmSearchBestMatch(film.names.map(n=>n.text),parsed);
  if(tier){shortQ=q;shortWitness={filmId:film.id,tokens:parsed.tokens,tier:tier.tier};break;}
 }
 if(!shortQ)throw new R2HarnessError('derive_short_tokens','no genuine short-token query');

 const alphaText=prefixQ;

 return Object.freeze({
  exact_name:Object.freeze({q:exactQ,witness:Object.freeze({films:1,tier:1})}),
  prefix_name:Object.freeze({q:prefixQ,witness:Object.freeze(prefixWitness)}),
  substring_rare:Object.freeze({q:rare[0],witness:Object.freeze({films:rare[1].films.size,interior:true})}),
  substring_dense:Object.freeze({q:dense[0],witness:Object.freeze({films:dense[1].films.size,interior:true})}),
  short_tokens:Object.freeze({q:shortQ,witness:Object.freeze(shortWitness)}),
  browse:Object.freeze({q:null,witness:Object.freeze({mode:'browse'})}),
  alphabetical_text:Object.freeze({q:alphaText,witness:Object.freeze({reuses:'prefix_name'})}),
  watchlist_filter:Object.freeze({q:null,witness:Object.freeze({filter:'watchlist'})}),
 });
}

export async function drainSearch(env,input,{deps={},options=DEFAULT_OPTIONS,budget=null,pageLimit=null,accounting=null}={}){
 const caps=budget?.caps||R2_CAPS;
 const perQueryCap=pageLimit??caps.pagesPerQuery;
 const pages=[],items=[];
 let cursor=null;
 const seenCursors=new Set();
 for(let guard=0;guard<perQueryCap;guard+=1){
  if(budget)holdpointBeforeRequest(budget,{kind:'traversal'});
  const response=await searchFilms(env,{...input,cursor},{...deps,options});
  if(response.http!==200)throw new R2HarnessError('page_http','page http '+response.http,{body:response.body?.error||response.body});
  if(response.body?.unavailable?.length){
   throw new R2HarnessError('unexpected_unavailable','required class returned typed unavailable',{unavailable:response.body.unavailable});
  }
  validatePageWork(response.body);
  if(typeof response.body.indexLag==='number'&&response.body.indexLag<0)throw new R2HarnessError('index_lag_invalid','indexLag must be >= 0');
  pages.push(response.body);
  if(budget)budget.pagesTotal+=1;
  items.push(...(response.body.items||[]).filter(item=>item.kind!=='identity'));
  cursor=response.body.next??null;
  if(!cursor)break;
  if(seenCursors.has(cursor))throw new R2HarnessError('cursor_repeat','cursor repeated without progress');
  seenCursors.add(cursor);
  if(guard===perQueryCap-1)throw new R2HarnessError('page_cap','page_cap:'+perQueryCap);
 }
 const ids=items.map(item=>item.filmId);
 if(new Set(ids).size!==ids.length)throw new R2HarnessError('duplicate_ids','drain produced duplicate film ids');
 return {
  pages,
  items,
  ids,
  requests:pages.length,
  emptyContinuations:pages.filter(page=>page.next&&(page.items||[]).filter(item=>item.kind!=='identity').length===0).length,
  accounting,
 };
}

export async function runClass(env,klass,derived,{deps,options,budget,catalog}={}){
 const q=derived?.[klass.id]?.q;
 const input=inputForClass(klass,q);
 const drained=await drainSearch(env,input,{deps,options,budget});
 const expected=klass.sort==='alphabetical'
  ?oracleAlpha(catalog,klass.needsQ?q:'',klass.filters?.watchlist==='true'?{watchlist:true}:{watchlist:null})
  :oracleRelevance(catalog,q,klass.filters?.watchlist==='true'?{watchlist:true}:{watchlist:null});
 const parity=orderedParity(drained.ids,expected);
 if(!parity.ok)throw new R2HarnessError('ordered_parity','ordered parity failed for '+klass.id,parity);
 if(drained.pages.length&&drained.pages[drained.pages.length-1].next!=null){
  throw new R2HarnessError('not_exhausted','class '+klass.id+' did not exhaust');
 }
 return {
  id:klass.id,
  witness:derived?.[klass.id]?.witness||null,
  parity,
  emptyContinuations:drained.emptyContinuations,
  pages:drained.pages.length,
  work:summarizePageWork(drained.pages),
 };
}

export function dropShadowGuard({described,expectedUuid,expectedName,productionUuid=PRODUCTION_TARGET.uuid}){
 if(!described?.uuid||!described?.name)throw new R2HarnessError('drop_identity','shadow describe missing uuid/name');
 if(described.uuid===productionUuid)throw new R2HarnessError('drop_production','refusing to drop production database');
 if(described.uuid!==expectedUuid||described.name!==expectedName){
  throw new R2HarnessError('drop_mismatch','shadow identity does not match the GO-recorded shadow; stop and reconcile',{described,expectedUuid,expectedName});
 }
 if(described.name!==SHADOW_NAME&&!String(described.name).startsWith(SHADOW_NAME+'-')){
  throw new R2HarnessError('drop_name','shadow name is not the throwaway R2 name',{name:described.name});
 }
 return true;
}

export function emitClasses(){
 return {
  notAGo:true,
  note:'Nothing here authorizes a production or shadow D1 call. See docs/evidence/architecture/air-899-s5b-r2-go-envelope-2026-12-12.md.',
  classesDigest:CLASSES_DIGEST,
  defaults:DEFAULT_OPTIONS,
  caps:R2_CAPS,
  classes:QUERY_CLASSES,
  exportTables:EXPORT_TABLES.map(t=>t.id),
 };
}

export function emitPlan(){
 return {
  notAGo:true,
  note:'Exact proposed R2 operation. A scoped owner GO naming this plan + envelope HEAD is required before any production/shadow call.',
  classesDigest:CLASSES_DIGEST,
  production:PRODUCTION_TARGET,
  shadowName:SHADOW_NAME,
  adapter:'scripts/film-search-w2-adapter.mjs createW2Adapter (reviewed); production readOnly:true; shadow writable for load only; traversal via createReadOnlyTraversalDb',
  productionMigrationOperator:'NOT used (scripts/d1-migration-window-production.mjs neither invoked nor relaxed)',
  exportTables:EXPORT_TABLES,
  consistencySql:CONSISTENCY_SQL,
  caps:R2_CAPS,
  defaults:DEFAULT_OPTIONS,
  lifecycle:['describe-prod','export-all','create-shadow','describe-shadow-fresh','schema-chain','load-exports','consistency-checks','derive-queries','traverse-8-classes','oracle-parity','drop-shadow-guarded'],
  collaborators:['ReadModel.displayTitles / canonical displayTitles against shadow','authority open on shadow','identity reads against shadow'],
  providerAccounting:'every export/load/traversal/oracle statement records actual numeric meta; rows_written must be 0 on reads; missing meta fails closed',
 };
}

// Offline mocked lifecycle proof — no network. Used by `prove` CLI and tests.
export async function proveOffline({fetchImpl:fetchOverride}={}){
 const calls=[];
 const UUID_PROD=PRODUCTION_TARGET.uuid;
 const UUID_SHADOW='11111111-2222-4333-8444-555555555555';
 const handler=async(url,opts)=>{
  calls.push({url,method:opts.method,body:opts.body?JSON.parse(opts.body):null});
  if(opts.method==='GET'&&url.endsWith('/'+UUID_PROD))return json({success:true,result:{uuid:UUID_PROD,name:PRODUCTION_TARGET.name}});
  if(opts.method==='GET'&&url.endsWith('/'+UUID_SHADOW))return json({success:true,result:{uuid:UUID_SHADOW,name:SHADOW_NAME}});
  if(opts.method==='POST'&&url.endsWith('/'+UUID_PROD+'/query')){
   const sql=opts.body?JSON.parse(opts.body).sql:'';
   if(/\b(INSERT|UPDATE|DELETE|DROP)\b/i.test(sql))throw new Error('write should never be sent');
   return json({success:true,result:[{success:true,results:[{version:73}],meta:{rows_read:1,rows_written:0,duration:2}}]});
  }
  if(opts.method==='POST'&&url.endsWith('/'+UUID_SHADOW+'/query')){
   return json({success:true,result:[{success:true,results:[],meta:{rows_read:0,rows_written:0,duration:1}}]});
  }
  return json({success:false,errors:[{message:'unexpected '+opts.method+' '+url}]},500);
 };
 const fetchImpl=fetchOverride||((url,opts)=>handler(url,opts));
 const prod=createW2Adapter({
  target:{accountId:'a'.repeat(32),apiToken:'t',endpoint:'https://api.cloudflare.com/client/v4'},
  databaseId:UUID_PROD,
  fetchImpl,
  readOnly:true,
 });
 await verifyIdentity(prod,PRODUCTION_TARGET,'production');
 await assertRejectsWrite(prod);
 const out=await prod.exportRead('SELECT version FROM schema_contract WHERE id = 1');
 assertProviderMeta(out.meta);
 const shadow=createW2Adapter({
  target:{accountId:'a'.repeat(32),apiToken:'t',endpoint:'https://api.cloudflare.com/client/v4'},
  databaseId:UUID_SHADOW,
  fetchImpl,
 });
 await verifyIdentity(shadow,{uuid:UUID_SHADOW,name:SHADOW_NAME},'shadow');
 dropShadowGuard({described:{uuid:UUID_SHADOW,name:SHADOW_NAME},expectedUuid:UUID_SHADOW,expectedName:SHADOW_NAME});
 let dropDenied=false;
 try{dropShadowGuard({described:{uuid:UUID_PROD,name:PRODUCTION_TARGET.name},expectedUuid:UUID_SHADOW,expectedName:SHADOW_NAME});}
 catch(error){if(error.code==='drop_production')dropDenied=true;}
 if(!dropDenied)throw new R2HarnessError('prove_drop','production drop was not refused');
 const travBudget=createBudget();
 const accounting=[];
 const db=createReadOnlyTraversalDb({
  budget:travBudget,
  accounting,
  async sendQuery(){return {results:[{ok:1}],meta:{rows_read:1,rows_written:0,duration:1}};}
 });
 await db.prepare('SELECT 1 AS ok').bind().all();
 let writeDenied=false;
 try{db.prepare('DELETE FROM film');}
 catch(error){writeDenied=/read-only SELECT/.test(String(error.message));}
 if(!writeDenied)throw new R2HarnessError('prove_write','traversal write was not refused');
 return {ok:true,calls:calls.length,classesDigest:CLASSES_DIGEST};
}

async function assertRejectsWrite(prod){
 let denied=false;
 try{prod.db.prepare('SELECT 1');}
 catch(error){if(error instanceof W2AdapterError&&error.code==='read_only_instance')denied=true;}
 if(!denied)throw new R2HarnessError('prove_prepare','readOnly prepare was not refused');
 try{await prod.exportRead('DELETE FROM film');}
 catch(error){if(/read-only SELECT/.test(String(error.message)))return;}
 throw new R2HarnessError('prove_export_write','exportWrite was not refused before send');
}
function json(payload,status=200){return {ok:status>=200&&status<300,status,json:async()=>payload};}

function main(argv){
 const [command]=argv;
 if(command==='classes'){console.log(JSON.stringify(emitClasses(),null,1));return 0;}
 if(command==='plan'){console.log(JSON.stringify(emitPlan(),null,1));return 0;}
 if(command==='prove'){
  return proveOffline().then(result=>{console.log(JSON.stringify(result,null,1));return 0;},error=>{
   console.error(error);
   return 1;
  });
 }
 console.error('usage: classes | plan | prove');
 return 2;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const code=main(process.argv.slice(2));
 if(code&&typeof code.then==='function')code.then(v=>{process.exitCode=v;});
 else process.exitCode=code;
}
