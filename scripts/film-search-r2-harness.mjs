// AIR-899 S5b-R R2: offline executable operator package for dark-reader traversal (ADR 0243).
// Reuses `searchFilms` / `filmSearchResponse` unchanged — no second reader and no runtime surface.
// Reuses the reviewed W2 REST adapter (`createW2Adapter`) for production exports and shadow load/query;
// does NOT use or relax `scripts/d1-migration-window-production.mjs`.
// Touches no network unless a future scoped owner GO supplies credentials and invokes `run` —
// offline `classes` / `plan` / `prove` never contact Cloudflare. Nothing here is that GO.
//
//   node scripts/film-search-r2-harness.mjs classes  — pinned query-class registry + hard digest
//   node scripts/film-search-r2-harness.mjs plan     — exact proposed operation (notAGo)
//   node scripts/film-search-r2-harness.mjs run      — executable operator entry (still notAGo)
//   node scripts/film-search-r2-harness.mjs prove    — offline mocked lifecycle proof (no network)
//   node scripts/film-search-r2-harness.mjs schema-dry-run — local sqlite chain to SCHEMA_PIN (no network)
//
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {Agent} from 'undici';
import {mkdir,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {FILM_SEARCH_WORK_BOUND,FILM_SEARCH_SET_MAX,searchFilms,compareFilmSearchText} from '../src/film-search-reader.js';
import * as Search from '../src/domain/film-search.js';
import * as Index from '../src/domain/film-search-index.js';
import {renderSql} from './d1-adapter.mjs';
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
 loadRowsWrittenTotal:50000000,
});

export const PRODUCTION_TARGET=Object.freeze({
 name:'iptv',
 uuid:'3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb',
});
export const SHADOW_NAME='iptv-s5b-r2-shadow';
export const SCHEMA_PIN=75;

const MIGRATIONS_DIR=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','migrations');

export function numberedMigrationFiles(dir,upTo){
 return fs.readdirSync(dir).filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=upTo).sort();
}

// git-blob lines, the same shape as the earlier envelopes. Recomputed for the pin, not frozen at 74.
export function migrationChainDigest(dir,upTo){
 const lines=numberedMigrationFiles(dir,upTo).map(name=>{
  const bytes=fs.readFileSync(path.join(dir,name));
  const header=`blob ${bytes.length}\0`;
  const blob=createHash('sha1').update(header).update(bytes).digest('hex');
  return `${name} ${blob}`;
 });
 return createHash('sha256').update(lines.join('\n')+'\n').digest('hex');
}

// Same statement boundaries as migrationStatements, but comments stay in the text. Dropping them
// changes the DDL sqlite stores for a CREATE that contains a comment.
export function migrationScriptStatements(text){
 const source=String(text);
 const statements=[];
 let current='',depth=0,index=0;
 const flushWord=word=>{
  const upper=word.toUpperCase();
  if(upper==='BEGIN'||upper==='CASE')depth++;
  else if(upper==='END'&&depth>0)depth--;
 };
 while(index<source.length){
  const character=source[index],next=source[index+1];
  if(character==="'"||character==='"'){
   let end=index+1;
   while(end<source.length){
    if(source[end]===character){if(source[end+1]===character){end+=2;continue;}break;}
    end++;
   }
   current+=source.slice(index,Math.min(end+1,source.length));
   index=end+1;
   continue;
  }
  if(character==='-'&&next==='-'){
   let end=index;
   while(end<source.length&&source[end]!=='\n')end++;
   current+=source.slice(index,end);
   index=end;
   continue;
  }
  if(character==='/'&&next==='*'){
   const end=source.indexOf('*/',index+2);
   const stop=end<0?source.length:end+2;
   current+=source.slice(index,stop);
   index=stop;
   continue;
  }
  if(/[A-Za-z_]/.test(character)){
   let end=index+1;
   while(end<source.length&&/[A-Za-z0-9_]/.test(source[end]))end++;
   const word=source.slice(index,end);
   flushWord(word);
   current+=word;
   index=end;
   continue;
  }
  if(character===';'&&depth===0){
   pushStatement(statements,current);
   current='';
   index++;
   continue;
  }
  current+=character;
  index++;
 }
 pushStatement(statements,current);
 return statements;
}

function pushStatement(statements,text){
 const sql=String(text||'').trim();
 if(sql&&statementHasSql(sql))statements.push(sql);
}

function statementHasSql(statement){
 let index=0;
 const source=statement;
 while(index<source.length){
  const character=source[index],next=source[index+1];
  if(character==="'"||character==='"'){
   let end=index+1;
   while(end<source.length){
    if(source[end]===character){if(source[end+1]===character){end+=2;continue;}break;}
    end++;
   }
   return true;
  }
  if(character==='-'&&next==='-'){
   while(index<source.length&&source[index]!=='\n')index++;
   continue;
  }
  if(character==='/'&&next==='*'){
   const end=source.indexOf('*/',index+2);
   index=end<0?source.length:end+2;
   continue;
  }
  if(/[A-Za-z0-9_]/.test(character))return true;
  index++;
 }
 return false;
}

// True when prepare/bind would refuse the statement because a literal '?' was read as a placeholder.
export function bindingRewritesQuestionMark(statement){
 try{renderSql(statement,[]);return false;}
 catch(error){return error?.message==='Missing SQL parameter';}
}

function sqliteDump(file){
 const result=spawnSync('sqlite3',['-bail',file],{input:"SELECT version FROM schema_contract WHERE id=1;\nSELECT type, name, replace(sql, char(10), ' ') FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name;\n",encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'sqlite dump failed');
 const [versionLine,...ddl]=result.stdout.trim().split('\n');
 return {version:Number(versionLine),ddl:ddl.join('\n')};
}

// Local sqlite adapter. rawBatch runs one statement at a time, which is the REST batch boundary.
export function createLocalSchemaAdapter(file,{uuid,name}={}){
 let sends=0;
 return {
  readOnly:false,
  get sends(){return sends;},
  async describe(){return {uuid,name};},
  async rawBatch(statements){
   sends+=1;
   for(const sql of statements){
    const result=spawnSync('sqlite3',['-bail',file],{input:sql+';\n',encoding:'utf8',maxBuffer:1<<26});
    if(result.status!==0)throw new R2HarnessError('batch_refused','local schema statement refused');
   }
  },
  db:{
   prepare(sql){
    return {bind(){return {async first(){
     const result=spawnSync('sqlite3',['-bail',file],{input:sql+';\n',encoding:'utf8'});
     if(result.status!==0)throw new R2HarnessError('schema_pin','schema read failed');
     return {version:Number(result.stdout.trim().split('\n').pop())};
    }};}};
   },
  },
 };
}

// Applies the numbered chain through applyMigrationChain and compares it with sqlite reading the files.
// No Cloudflare call. Temporary files are removed.
export async function schemaDryRun({dir=MIGRATIONS_DIR,upTo=SCHEMA_PIN}={}){
 const files=numberedMigrationFiles(dir,upTo);
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'air899-schema-'));
 try{
  const referenceFile=path.join(root,'reference.sqlite');
  const splitFile=path.join(root,'split.sqlite');
  const concatenated=files.map(name=>fs.readFileSync(path.join(dir,name),'utf8')).join('\n');
  const reference=spawnSync('sqlite3',['-bail',referenceFile],{input:'PRAGMA foreign_keys=ON;\n'+concatenated,encoding:'utf8'});
  if(reference.status!==0)throw new Error(reference.stderr||'reference chain failed');
  const questionMarkFiles=[];
  let statements=0;
  for(const name of files){
   const piece=migrationScriptStatements(fs.readFileSync(path.join(dir,name),'utf8'));
   if(piece.some(statement=>!statementHasSql(statement)))throw new Error('comment-only statement');
   if(piece.some(bindingRewritesQuestionMark))questionMarkFiles.push(name);
   statements+=piece.length;
  }
  const digest=migrationChainDigest(dir,upTo);
  const adapter=createLocalSchemaAdapter(splitFile,{uuid:'11111111-2222-4333-8444-555555555555',name:SHADOW_NAME});
  const applied=await applyMigrationChain(adapter,{dir,upTo,expectedDigest:digest,expectedShadow:{uuid:'11111111-2222-4333-8444-555555555555',name:SHADOW_NAME}});
  const left=sqliteDump(referenceFile);
  const right=sqliteDump(splitFile);
  return {
   ok:left.version===upTo&&right.version===upTo&&left.ddl===right.ddl&&applied.version===upTo,
   version:right.version,
   files:files.length,
   statements,
   batches:adapter.sends,
   questionMarkFiles,
   digest,
  };
 }finally{
  fs.rmSync(root,{recursive:true,force:true});
 }
}

export async function applyMigrationChain(adapter,{dir=MIGRATIONS_DIR,upTo=SCHEMA_PIN,expectedDigest,expectedShadow,productionUuid=PRODUCTION_TARGET.uuid,maxStatements=R2_CAPS.loadBatchStatements,maxBytes=R2_CAPS.loadBatchBytes}={}){
 if(!adapter?.rawBatch)throw new R2HarnessError('configuration','shadow adapter must expose rawBatch');
 const digest=migrationChainDigest(dir,upTo);
 if(digest!==expectedDigest)throw new R2HarnessError('chain_digest','migration chain digest does not match the approved pin',{actual:digest});
 await assertShadowWritable(adapter,{expectedUuid:expectedShadow?.uuid,expectedName:expectedShadow?.name,productionUuid});
 const files=numberedMigrationFiles(dir,upTo);
 let batch=[];
 let bytes=0;
 const flush=async()=>{
  if(!batch.length)return;
  const sending=batch;
  batch=[];bytes=0;
  await adapter.rawBatch(sending);
 };
 for(const name of files){
  for(const sql of migrationScriptStatements(fs.readFileSync(path.join(dir,name),'utf8'))){
   if(!statementHasSql(sql))throw new R2HarnessError('batch_empty','refusing an empty or comment-only migration statement');
   const size=Buffer.byteLength(sql,'utf8');
   if(size>maxBytes)throw new R2HarnessError('batch_too_large','one migration statement exceeds the batch byte limit',{bytes:size});
   if(batch.length&&(batch.length>=maxStatements||bytes+size>maxBytes))await flush();
   batch.push(sql);
   bytes+=size;
  }
 }
 await flush();
 const version=(await adapter.db.prepare('SELECT version FROM schema_contract WHERE id=1').bind().first())?.version;
 if(version!==upTo)throw new R2HarnessError('schema_pin','applied chain did not land the pin',{actual:version,schemaPin:upTo});
 return {files:files.length,version,digest};
}

// Required page.work fields — missing/non-numeric fails closed (never defaulted to zero).
export const REQUIRED_WORK_FIELDS=Object.freeze([
 'statements','roundTrips','rowsRead','driverRows','probeStatements','hydrationStatements','selectivityStatements','latencyMs',
]);

// Full-catalog export closure for same-dataset oracle + real collaborators on the shadow.
// Keyset orderBy must be the UNIQUE key (or PK). Tables whose SELECT already has WHERE use AND for page 2+.
// Singletons are verified/updated on the shadow (migrations already seed them); they are not re-INSERTed blindly.
export const EXPORT_TABLES=Object.freeze([
 Object.freeze({id:'schema_contract',sql:'SELECT id, version, note FROM schema_contract WHERE id = 1',keyset:false,singleton:true,load:'verify'}),
 // Shadow starts at migration seed (r2/gen0). load:'authority_transition' walks the legal trigger path to d1 open/held.
 Object.freeze({id:'film_person_authority',sql:'SELECT id, mode, cutover, generation FROM film_person_authority WHERE id = 1',keyset:false,singleton:true,load:'authority_transition'}),
 Object.freeze({id:'owner_review_authority',sql:'SELECT id, mode, generation, mirror_generation, mirror_etag, writes FROM owner_review_authority WHERE id = 1',keyset:false,singleton:true,load:'update'}),
 Object.freeze({id:'owner_review_cas',sql:'SELECT id, ok FROM owner_review_cas WHERE id = 1',keyset:false,singleton:true,load:'verify'}),
 Object.freeze({id:'film',sql:'SELECT * FROM film',orderBy:'id',keyset:true,load:'insert'}),
 Object.freeze({id:'film_alias',sql:'SELECT * FROM film_alias',orderBy:'film_id, kind, value',keyset:true,load:'insert'}),
 Object.freeze({id:'film_redirect',sql:'SELECT * FROM film_redirect',orderBy:'from_id',keyset:true,load:'insert'}),
 // PK is (film_id, scheme, value) — (scheme, value) alone is NOT unique (partial unique index only for trusted).
 Object.freeze({id:'film_external_id',sql:'SELECT * FROM film_external_id',orderBy:'film_id, scheme, value',keyset:true,load:'insert'}),
 Object.freeze({id:'film_metadata',sql:'SELECT * FROM film_metadata',orderBy:'film_id',keyset:true,load:'insert'}),
 Object.freeze({id:'watchlist_film',sql:'SELECT * FROM watchlist_film',orderBy:'film_id',keyset:true,load:'insert'}),
 Object.freeze({id:'film_dimension',sql:'SELECT * FROM film_dimension',orderBy:'film_id, dimension',keyset:true,load:'insert'}),
 // PK is (film_id, source); there is no locale column (migration 0014 / 0021).
 Object.freeze({id:'film_localization_source',sql:'SELECT * FROM film_localization_source',orderBy:'film_id, source',keyset:true,load:'insert'}),
 Object.freeze({id:'owner_review_entry_film',sql:"SELECT * FROM owner_review_entry WHERE kind = 'film'",orderBy:'kind, source_key',keyset:true,load:'insert'}),
 Object.freeze({id:'film_search_term',sql:'SELECT * FROM film_search_term',orderBy:'kind, term, film_id, name_id',keyset:true,load:'insert'}),
 Object.freeze({id:'film_search_sort',sql:'SELECT * FROM film_search_sort',orderBy:'film_id',keyset:true,load:'insert'}),
]);

// Load order respects FKs and singleton seed rows from the migration chain.
export const LOAD_ORDER=Object.freeze(EXPORT_TABLES.map(t=>t.id));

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

// AIR-934 operation B inputs. A bounded index range plus a capped count. No GROUP BY and no full posting list.
export const SAMPLE_RANGE_SQL="SELECT DISTINCT term FROM film_search_term WHERE kind=? AND term>=? AND term<? ORDER BY term LIMIT 8";
export const SAMPLE_COUNT_SQL='SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind=? AND term=? LIMIT 501)';
export function assertSampleSqlBounded(sql){
 if(/\bGROUP\s+BY\b/i.test(sql))throw new R2HarnessError('unbounded_sample','a sample statement must not aggregate the index');
 if(!/LIMIT\s+(8|501)\b/.test(sql))throw new R2HarnessError('unbounded_sample','a sample statement must carry LIMIT 8 or LIMIT 501');
 return sql;
}
// terms are {kind, term, count} from the capped count (501 means denser than 500). Returns the eight class inputs or incomplete.
export function classifyServingSample(terms){
 const names=terms.filter(row=>row.kind==='name'&&row.count>=1&&row.count<=500);
 const grams=terms.filter(row=>row.kind==='gram');
 const tokens=terms.filter(row=>row.kind==='token'&&[...row.term].length<3);
 const exact=names[0]||null;
 const prefix=exact&&[...exact.term].length>=2?[...exact.term].slice(0,2).join(''):null;
 const rare=[...grams].filter(row=>row.count>=1&&row.count<=500).sort((a,b)=>a.count-b.count)[0]||null;
 const dense=grams.find(row=>row.count>=501)||null;
 const short=tokens[0]||null;
 const classes={
  exact_name:exact?{q:exact.term,plan:'relevance'}:null,
  prefix_name:prefix?{q:prefix,plan:'relevance'}:null,
  alphabetical_text:prefix?{q:prefix,plan:'alphabetical'}:null,
  substring_rare:rare?{q:rare.term,plan:'relevance'}:null,
  substring_dense:dense?{q:dense.term,plan:'relevance'}:null,
  short_tokens:short?{q:short.term,plan:'relevance'}:null,
  browse:{q:null,plan:'walk'},
  watchlist_filter:{q:null,plan:'set'},
 };
 const incomplete=Object.entries(classes).filter(([,value])=>!value).map(([id])=>id);
 return {classes,incomplete};
}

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
  sends:0,
  rowsReadProvider:0,
  providerDuration:0,
  msWall:0,
  exportRowsRead:0,
  exportMs:0,
  loadStatements:0,
  loadBytes:0,
  loadRowsWritten:0,
  startedAt:Date.now(),
  stop:null, // sticky STOP: first fatal error latches; later requests refuse before send
 };
}

export function assertNotStopped(budget){
 if(budget?.stop)throw budget.stop;
}

export function latchStop(budget,error){
 if(!budget)return error;
 if(!budget.stop){
  budget.stop=error instanceof R2HarnessError?error:new R2HarnessError('stop',String(error?.message||error),{cause:error});
 }
 return budget.stop;
}

function finiteNonNeg(value){
 return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
}

export function assertProviderMeta(meta,label='provider',{allowWrites=false}={}){
 const rows_read=finiteNonNeg(meta?.rows_read);
 const rows_written=finiteNonNeg(meta?.rows_written);
 const duration=finiteNonNeg(meta?.duration);
 if(rows_read===null||rows_written===null||duration===null)throw new R2HarnessError('provider_meta_invalid',label+' lacks actual numeric rows_read/rows_written/duration',{meta});
 if(!allowWrites&&rows_written!==0)throw new R2HarnessError('provider_wrote_rows',label+' wrote rows: '+rows_written,{meta});
 return {rows_read,rows_written,duration};
}

// Shared caps apply to every stage (export/load/traversal/collaborator). Hold before the next send.
export function holdpointBeforeRequest(budget,{kind='traversal',rowsHint=0,msHint=0,statementsHint=0,bytesHint=0}={}){
 assertNotStopped(budget);
 try{
  const wall=Date.now()-budget.startedAt;
  if(wall>=budget.caps.msWallTotal)throw new R2HarnessError('cap_wall','wall budget exhausted before next request',{wall,cap:budget.caps.msWallTotal});
  if(Number.isInteger(budget.caps.sendsTotal)&&budget.sends>=budget.caps.sendsTotal)throw new R2HarnessError('cap_sends','send ceiling reached before next request',{used:budget.sends,cap:budget.caps.sendsTotal});
  if(budget.rowsReadProvider+rowsHint>=budget.caps.rowsReadProviderTotal){
   throw new R2HarnessError('cap_provider_rows','provider rows_read budget would be exceeded',{used:budget.rowsReadProvider,cap:budget.caps.rowsReadProviderTotal,kind});
  }
  if(kind==='export'){
   if(budget.exportRowsRead+rowsHint>=budget.caps.exportRowsReadTotal)throw new R2HarnessError('cap_export_rows','export rows_read budget would be exceeded',{used:budget.exportRowsRead,cap:budget.caps.exportRowsReadTotal});
   if(budget.exportMs+msHint>=budget.caps.exportMsTotal)throw new R2HarnessError('cap_export_ms','export duration budget would be exceeded',{used:budget.exportMs,cap:budget.caps.exportMsTotal});
   return;
  }
  if(kind==='load'){
   if(statementsHint>budget.caps.loadBatchStatements||bytesHint>budget.caps.loadBatchBytes){
    throw new R2HarnessError('cap_load_batch','load batch exceeds configured statement/byte limits; refused before send',{statementsHint,bytesHint,caps:budget.caps});
   }
   if(budget.loadRowsWritten+rowsHint>=budget.caps.loadRowsWrittenTotal){
    throw new R2HarnessError('cap_load_rows','load rows_written budget would be exceeded',{used:budget.loadRowsWritten,cap:budget.caps.loadRowsWrittenTotal});
   }
   return;
  }
  if(budget.pagesTotal>=budget.caps.pagesTotal)throw new R2HarnessError('cap_pages_total','pagesTotal budget exhausted before next page',{used:budget.pagesTotal,cap:budget.caps.pagesTotal});
 }catch(error){
  throw latchStop(budget,error);
 }
}

// Terminal check after a response is accepted — catches last-response overruns with no subsequent holdpoint.
export function assertWithinCaps(budget,{label='budget'}={}){
 budget.msWall=Date.now()-budget.startedAt;
 if(budget.msWall>budget.caps.msWallTotal)throw new R2HarnessError('cap_wall_exceeded',label+' wall exceeded after response',{wall:budget.msWall,cap:budget.caps.msWallTotal});
  if(budget.rowsReadProvider>budget.caps.rowsReadProviderTotal)throw new R2HarnessError('cap_provider_rows_exceeded',label+' provider rows_read exceeded after response',{used:budget.rowsReadProvider,cap:budget.caps.rowsReadProviderTotal});
  if(Number.isInteger(budget.caps.sendsTotal)&&budget.sends>budget.caps.sendsTotal)throw new R2HarnessError('cap_sends_exceeded',label+' sends exceeded after response',{used:budget.sends,cap:budget.caps.sendsTotal});
 if(budget.pagesTotal>budget.caps.pagesTotal)throw new R2HarnessError('cap_pages_total_exceeded',label+' pagesTotal exceeded after response',{used:budget.pagesTotal,cap:budget.caps.pagesTotal});
 if(budget.exportRowsRead>budget.caps.exportRowsReadTotal)throw new R2HarnessError('cap_export_rows_exceeded',label+' export rows_read exceeded after response',{used:budget.exportRowsRead,cap:budget.caps.exportRowsReadTotal});
 if(budget.exportMs>budget.caps.exportMsTotal)throw new R2HarnessError('cap_export_ms_exceeded',label+' export duration exceeded after response',{used:budget.exportMs,cap:budget.caps.exportMsTotal});
 if(budget.loadRowsWritten>budget.caps.loadRowsWrittenTotal)throw new R2HarnessError('cap_load_rows_exceeded',label+' load rows_written exceeded after response',{used:budget.loadRowsWritten,cap:budget.caps.loadRowsWrittenTotal});
 return budget;
}

export function recordProviderMeta(budget,meta,{kind='traversal',allowWrites=false,label=kind}={}){
 assertNotStopped(budget);
 try{
  const ok=assertProviderMeta(meta,label,{allowWrites});
  budget.rowsReadProvider+=ok.rows_read;
  budget.providerDuration+=ok.duration;
  budget.msWall=Date.now()-budget.startedAt;
  if(kind==='export'){
   budget.exportRowsRead+=ok.rows_read;
   budget.exportMs+=ok.duration;
  }
  if(kind==='load'){
   budget.loadRowsWritten+=ok.rows_written;
  }
  assertWithinCaps(budget,{label});
  return ok;
 }catch(error){
  throw latchStop(budget,error);
 }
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
// Holdpoint + send + meta/terminal validation run inside ONE serial critical section so concurrent
// collaborator Promise.all cannot both clear the holdpoint then send after an overrun. First STOP
// latches on budget.stop; queued work refuses before sendQuery.
// `sendQuery(sql, params) -> {results, meta}` is injected (W2 adapter path or offline stand-in meter).
// Statement-shape fingerprint for STOP diagnostics: literals and numbers removed, whitespace collapsed, hashed.
// Never carries values, titles or ids.
export function sqlFingerprint(sql){
 const shape=String(sql)
  .replace(/'(?:[^']|'')*'/g,'?')
  .replace(/\b\d+(?:\.\d+)?\b/g,'?')
  .replace(/\s+/g,' ')
  .replace(/\s*([=<>(),!*+|-])\s*/g,'$1')
  .trim()
  .toLowerCase();
 return createHash('sha256').update(shape).digest('hex').slice(0,16);
}

// Stable operation label for a statement: verb plus the tables it names, in order. No literals, no columns.
export function sqlOperation(sql){
 const text=String(sql).replace(/'(?:[^']|'')*'/g,'?');
 const verb=(text.trim().match(/^[a-z]+/i)?.[0]||'sql').toLowerCase();
 const tables=[];
 for(const m of text.matchAll(/\b(?:from|join|into|update)\s+([a-z_][a-z0-9_]*)/gi)){
  const name=m[1].toLowerCase();
  if(!tables.includes(name))tables.push(name);
 }
 return verb+':'+(tables.join('+')||'-');
}

const CONTROLLED_CODE=/^[a-z][a-z0-9_]{0,63}$/;
export function controlledCode(value){
 if(value==null)return null;
 return typeof value==='string'&&CONTROLLED_CODE.test(value)?value:'other';
}

function stopLocation(budget){
 return {
  phase:budget.phase??null,classId:budget.currentClass??null,page:budget.currentPage??null,
  classElapsedMs:budget.classStartedAt?Date.now()-budget.classStartedAt:null,
 };
}

// First STOP context only: a later queued refusal never overwrites it. Codes are controlled identifiers;
// provider text, SQL and parameters are never stored.
export function captureStopContext(budget,ctx){
 if(!budget||budget.stopContext)return null;
 budget.stopContext={
  ...stopLocation(budget),
  ...ctx,
  errorCode:controlledCode(ctx.errorCode),
  providerStatus:Number.isInteger(ctx.providerStatus)?ctx.providerStatus:null,
  readerReason:controlledCode(ctx.readerReason),
  // Zero-based index in the shared shadow request log of the request that was dispatched.
  // Null when the STOP happened before a send. Never the first traversal request's ordinal.
  requestOrdinal:Number.isInteger(ctx.requestOrdinal)?ctx.requestOrdinal:null,
 };
 return budget.stopContext;
}

function readerReasonOf(error){
 return error?.reason??error?.details?.body?.reason??null;
}

const LOAD_REFUSAL_COUNTS=['batchIndex','attemptedStatements','attemptedBytes','acceptedBatches','acceptedStatements','tableStatements'];
function loadRefusalEvidence(stop){
 const d=stop?.code==='load_refused'?stop.details:null;
 if(!d)return null;
 const out={table:controlledCode(d.table),providerCode:controlledCode(d.providerCode),reason:controlledCode(d.reason),
  providerStatus:Number.isInteger(d.providerStatus)?d.providerStatus:null,pace:d.pace?{...d.pace}:null};
 for(const key of LOAD_REFUSAL_COUNTS)out[key]=Number.isFinite(d[key])?d[key]:null;
 return out;
}

// Sanitized STOP hand-off for evidence: controlled codes, counters and summaries only.
export function extractStopEvidence(budget){
 if(!budget)return null;
 return {
  stop:budget.stop?{code:controlledCode(budget.stop.code)}:null,
  context:budget.stopContext?{...budget.stopContext}:null,
  current:budget.currentClass?{classId:budget.currentClass,page:budget.currentPage??null,firstPageMs:budget.firstPageMs??null,
   classElapsedMs:budget.classStartedAt?Date.now()-budget.classStartedAt:null}:null,
  completedClasses:(budget.completedClasses||[]).map(c=>({...c})),
  load:loadRefusalEvidence(budget.stop),
  indexImage:budget.indexImage?JSON.parse(JSON.stringify(budget.indexImage)):null,
  writerIntegrity:budget.writerIntegrity?JSON.parse(JSON.stringify(budget.writerIntegrity)):null,
  titleResolution:budget.titleResolution?{...budget.titleResolution}:null,
  preTraversal:publicPreTraversal(budget.preTraversal),
  loadPace:budget.loadPace?{...budget.loadPace}:null,
  totals:{
   pagesTotal:budget.pagesTotal,rowsReadProvider:budget.rowsReadProvider,providerDuration:budget.providerDuration,
   exportRowsRead:budget.exportRowsRead,exportMs:budget.exportMs,loadStatements:budget.loadStatements,
   loadRowsWritten:budget.loadRowsWritten,msWall:Date.now()-budget.startedAt,
  },
 };
}

export function createReadOnlyTraversalDb({sendQuery,budget,accounting=null}={}){
 if(typeof sendQuery!=='function')throw new R2HarnessError('configuration','sendQuery is required');
 if(!budget)throw new R2HarnessError('configuration','budget is required');
 let chain=Promise.resolve();
 async function critical(sql,params){
  try{
  assertNotStopped(budget);
  const screened=assertReadOnly(sql);
  const base={fingerprint:sqlFingerprint(screened),operation:sqlOperation(screened),requestKind:'query',statements:1,binds:(params||[]).length};
  const live=!budget.stop;
  try{
   holdpointBeforeRequest(budget,{kind:'traversal'});
   assertNotStopped(budget);
  }catch(error){
   if(live)captureStopContext(budget,{kind:'pre_send_refusal',...base,errorCode:error?.code});
   throw latchStop(budget,error);
  }
   const startedAt=Date.now();
   budget.sends+=1;
   budget.inFlight={...base,...stopLocation(budget),startedAt};
  let answer;
  try{
   answer=await sendQuery(screened,params||[]);
   if(Number.isInteger(budget.caps.msPerCall)&&Date.now()-startedAt>budget.caps.msPerCall)throw new R2HarnessError('cap_call','provider call exceeded its timeout',{elapsed:Date.now()-startedAt,cap:budget.caps.msPerCall});
  }catch(error){
   captureStopContext(budget,{kind:'in_flight',...base,elapsedMs:Date.now()-startedAt,errorCode:error?.code,providerStatus:error?.details?.status,requestOrdinal:budget.dispatchedOrdinal});
   budget.inFlight=null;
   throw latchStop(budget,error);
  }
  budget.inFlight=null;
  try{
   const meta=recordProviderMeta(budget,answer?.meta,{kind:'traversal'});
   if(!Array.isArray(answer?.results))throw new R2HarnessError('provider_shape','traversal query must return a results array');
   accounting?.push?.({sql:screened,params:params||[],meta,rows:answer.results.length});
   return {results:answer.results,meta};
  }catch(error){
   captureStopContext(budget,{kind:'response_validation',...base,elapsedMs:Date.now()-startedAt,errorCode:error?.code,requestOrdinal:budget.dispatchedOrdinal});
   throw latchStop(budget,error);
  }
  }finally{
   budget.dispatchedOrdinal=null;
  }
 }
 async function runSelect(sql,params){
  // Always enter critical after the previous slot (success or failure) so the latch is observed
  // before any subsequent send. chain.then(run,run) would re-enter after a failure without latching.
  const next=chain.then(()=>critical(sql,params),()=>critical(sql,params));
  chain=next.then(()=>{},()=>{});
  return next;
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

// Wrap a W2/metered shadow adapter into the traversal DB. Serialization + sticky STOP live in
// createReadOnlyTraversalDb; this only binds meta to the exact request index (never requests[last]).
export function traversalDbFromW2Adapter(adapter,budget,accounting=null){
 if(adapter?.readOnly)throw new R2HarnessError('configuration','traversal needs a shadow adapter with prepare; production readOnly uses exportRead only');
 return createReadOnlyTraversalDb({
  budget,
  accounting,
  async sendQuery(sql,params){
   const before=adapter.requests.length;
   budget.dispatchedOrdinal=before;
   if(budget.preTraversal&&budget.preTraversal.firstRequestOrdinal==null){
    budget.preTraversal.firstRequestMs=budget.preTraversal.deriveDoneMark?msSince(budget.preTraversal.deriveDoneMark):null;
    budget.preTraversal.msReadbackToFirstRequest=budget.preTraversal.readbackMark?msSince(budget.preTraversal.readbackMark):null;
    budget.preTraversal.firstRequestOrdinal=before;
   }
   const item=await adapter.db.prepare(sql).bind(...params).all();
   const entries=adapter.requests.slice(before);
   if(entries.length!==1)throw new R2HarnessError('adapter_meta_bind','expected exactly one serialized provider request for this query',{observed:entries.length});
   return {results:item.results||[],meta:entries[0]?.metas?.[0]};
  },
 });
}

// Traversal uses a new undici Agent. The loopback fixture showed that a second Agent does not reuse the
// load pool's socket. A child process would need a second copy of the catalog and a second lifecycle.
// The session shares the adapter request log and the caller's budget, so caps and ordinals carry over.
// Sqlite stand-ins have no pool; they keep the same adapter.
export function openTraversalSession(adapter){
 if(typeof adapter?.bindFetch!=='function'){
  return {adapter,pool:'sqlite_stand_in',async close(){}};
 }
 const agent=new Agent({connections:1,pipelining:1,keepAliveTimeout:60_000,keepAliveMaxTimeout:60_000});
 let closed=false;
 const session=adapter.bindFetch(init=>({...init,dispatcher:agent}));
 return {
  adapter:session,
  pool:'undici_agent',
  async close(){
   if(closed)return;
   closed=true;
   await agent.destroy();
  },
 };
}

function msSince(mark){
 return Math.round(Number(process.hrtime.bigint()-mark)/1e4)/100;
}

export function publicPreTraversal(gap){
 if(!gap)return null;
 return {
  pool:gap.pool,
  imageMs:gap.imageMs??null,
  deriveMs:gap.deriveMs,
  deriveCpuUserUs:gap.deriveCpuUserUs,
  deriveCpuSystemUs:gap.deriveCpuSystemUs,
  firstRequestMs:gap.firstRequestMs,
  msReadbackToFirstRequest:gap.msReadbackToFirstRequest??null,
  firstRequestOrdinal:gap.firstRequestOrdinal,
 };
}

// Re-verify shadow identity before any write (production uuid / wrong or pre-existing name refuse).
export async function assertShadowWritable(adapter,{expectedUuid,expectedName,productionUuid=PRODUCTION_TARGET.uuid}={}){
 if(adapter?.readOnly)throw new R2HarnessError('configuration','shadow writes require a writable adapter');
 if(!expectedUuid||!expectedName)throw new R2HarnessError('configuration','expected shadow uuid+name are required before writes');
 const described=await adapter.describe();
 if(described.uuid===productionUuid)throw new R2HarnessError('shadow_production','refusing writes against production uuid');
 if(described.uuid!==expectedUuid||described.name!==expectedName){
  throw new R2HarnessError('shadow_identity','shadow identity does not match the GO-recorded fresh shadow; stop and reconcile',{described,expectedUuid,expectedName});
 }
 if(described.name!==SHADOW_NAME&&!String(described.name).startsWith(SHADOW_NAME+'-')){
  throw new R2HarnessError('shadow_name','shadow name is not the throwaway R2 name',{name:described.name});
 }
 return described;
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
  // Production readOnly instance has no prepare; keyset pages use rendered literals.
  const rendered=renderKeyset(table,after,pageRows);
  const out=await prodAdapter.exportRead(rendered);
  recordProviderMeta(budget,out.meta,{kind:'export'});
  pages+=1;
  rows.push(...out.rows);
  if(out.rows.length<pageRows)break;
  after=keysetCursor(out.rows[out.rows.length-1],table.orderBy);
 }
 assertWithinCaps(budget,{label:'export:'+table.id});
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
export function renderKeyset(table,after,pageRows){
 if(after==null)return `${table.sql} ORDER BY ${table.orderBy} LIMIT ${pageRows}`;
 const cols=table.orderBy.split(',').map(part=>part.trim());
 const tuple=after.map(quoteLiteral).join(', ');
 const clause=`(${cols.join(', ')}) > (${tuple})`;
 // SELECT that already carries WHERE (e.g. owner_review_entry kind='film') must AND the keyset, never a second WHERE.
 const joiner=/\bWHERE\b/i.test(table.sql)?' AND ':' WHERE ';
 return `${table.sql}${joiner}${clause} ORDER BY ${table.orderBy} LIMIT ${pageRows}`;
}

// Bounded keyset read of a full table/query through the metered traversal path (no unbounded SELECT).
// `fetchPage(sql) -> rows[]` is injected (typically travDb.prepare(...).all().results).
export async function readAllKeyset(fetchPage,{sql,orderBy,pageRows=R2_CAPS.exportPageRows}={}){
 if(typeof fetchPage!=='function')throw new R2HarnessError('configuration','readAllKeyset requires fetchPage');
 if(typeof sql!=='string'||!sql)throw new R2HarnessError('configuration','readAllKeyset sql is required');
 if(typeof orderBy!=='string'||!orderBy)throw new R2HarnessError('configuration','readAllKeyset orderBy is required');
 const table={sql,orderBy,keyset:true};
 const rows=[];
 let pages=0;
 let after=null;
 for(;;){
  const rendered=renderKeyset(table,after,pageRows);
  const page=await fetchPage(rendered);
  if(!Array.isArray(page))throw new R2HarnessError('provider_shape','readAllKeyset page must be a rows array');
  pages+=1;
  rows.push(...page);
  if(page.length<pageRows)break;
  after=keysetCursor(page[page.length-1],orderBy);
 }
 return {rows,pages};
}

export function budgetSnapshot(budget,{requests=null}={}){
 return {
  pagesTotal:budget.pagesTotal,
  rowsReadProvider:budget.rowsReadProvider,
  providerDuration:budget.providerDuration,
  exportRowsRead:budget.exportRowsRead,
  exportMs:budget.exportMs,
  loadStatements:budget.loadStatements,
  loadBytes:budget.loadBytes,
  loadRowsWritten:budget.loadRowsWritten,
  msWall:Date.now()-budget.startedAt,
  requests,
 };
}

export function budgetDelta(before,after){
 const num=(a,b)=>typeof a==='number'&&typeof b==='number'?b-a:null;
 return {
  pagesTotal:num(before.pagesTotal,after.pagesTotal),
  rowsReadProvider:num(before.rowsReadProvider,after.rowsReadProvider),
  providerDuration:num(before.providerDuration,after.providerDuration),
  requests:num(before.requests,after.requests),
 };
}

// Sanitized per-class evidence for the GO result / published file (no titles, raw q, or film ids).
export function sanitizeClassEvidence(result){
 const witness=result?.witness&&typeof result.witness==='object'
  ?Object.fromEntries(Object.entries(result.witness).filter(([key])=>!/^(filmId|name|tokens|q)$/i.test(key)))
  :null;
 const work=result?.work||null;
 return {
  id:result.id,
  pages:result.pages,
  emptyContinuations:result.emptyContinuations,
  parity:result.parity?{
   ok:!!result.parity.ok,
   unique:!!result.parity.unique,
   actualCount:result.parity.actualCount,
   expectedCount:result.parity.expectedCount,
  }:null,
  work:work?{
   pages:work.pages,
   emptyContinuations:work.emptyContinuations,
   readerTotals:work.readerTotals,
   perPage:(work.perPage||[]).map(page=>({
    index:page.index,
    plan:page.plan,
    empty:page.empty,
    workBound:page.workBound,
    items:page.items,
    reader:page.reader,
   })),
  }:null,
  provider:result.provider||null,
  witness,
 };
}

export async function exportAll(prodAdapter,budget,{tables=EXPORT_TABLES,pageRows=R2_CAPS.exportPageRows}={}){
 if(!prodAdapter?.readOnly)throw new R2HarnessError('configuration','production exports require readOnly W2 adapter (writes refused before send)');
 const exported={};
 for(const table of tables){
  exported[table.id]=await exportTable(prodAdapter,table,budget,{pageRows});
 }
 assertWithinCaps(budget,{label:'exportAll'});
 return exported;
}

function rowColumns(row){
 return Object.keys(row);
}
function insertSql(tableName,row){
 const cols=rowColumns(row);
 return `INSERT INTO ${tableName} (${cols.join(', ')}) VALUES (${cols.map(()=>'?').join(', ')})`;
}
function tableNameOf(table){
 if(table.id==='owner_review_entry_film')return 'owner_review_entry';
 return table.id;
}

// Load pacing: D1 refused the shadow with HTTP 429 "too many resources consumed within a 10 second window"
// (R2 actual run); the exhausted resource dimension is unknown. Two conservative operator settings, not measured
// D1 limits: a fixed minimum gap after each completed batch, and a pre-send soft trigger that waits while
// provider-reported duration in the trailing window is at or above maxProviderMsPerWindow (one batch may still
// overshoot it; it is not a strict rolling ceiling). Waits send nothing, never retry, check sticky STOP before
// and after sleeping, and refuse a wait that would outlast the remaining lifecycle wall budget.
export const R2_LOAD_PACE=Object.freeze({minGapMs:300,windowMs:10000,maxProviderMsPerWindow:2500});

const positiveFinite=value=>typeof value==='number'&&Number.isFinite(value)&&value>0;

export function createLoadPacer({minGapMs,windowMs,maxProviderMsPerWindow}=R2_LOAD_PACE,{now=()=>Date.now(),sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 if(!positiveFinite(windowMs)||!positiveFinite(maxProviderMsPerWindow)||!(minGapMs===0||positiveFinite(minGapMs))){
  throw new R2HarnessError('configuration','load pace needs finite positive windowMs/maxProviderMsPerWindow and finite non-negative minGapMs');
 }
 const spent=[];
 let lastDoneAt=null;
 const stats={batches:0,waits:0,waitedMs:0,gapWaits:0,windowWaits:0,maxWindowProviderMs:0};
 const inWindow=t=>{while(spent.length&&spent[0].at<=t-windowMs)spent.shift();return spent.reduce((s,e)=>s+e.ms,0);};
 async function wait(ms,budget,kind){
  assertNotStopped(budget);
  if(budget){
   const remaining=budget.caps.msWallTotal-(Date.now()-budget.startedAt);
   if(ms>=remaining){
    throw latchStop(budget,new R2HarnessError('cap_wall_pace','load pacing wait would exceed the remaining wall budget',{waitMs:ms,remainingMs:Math.max(0,remaining)}));
   }
  }
  stats.waits+=1;stats.waitedMs+=ms;
  if(kind==='gap')stats.gapWaits+=1;else stats.windowWaits+=1;
  await sleep(ms);
  assertNotStopped(budget);
 }
 return {
  stats,
  async beforeBatch(budget=null){
   assertNotStopped(budget);
   if(lastDoneAt!==null&&minGapMs>0){
    const gap=lastDoneAt+minGapMs-now();
    if(gap>0)await wait(gap,budget,'gap');
   }
   for(;;){
    const t=now();
    if(inWindow(t)<maxProviderMsPerWindow||!spent.length)return;
    await wait(Math.max(1,spent[0].at+windowMs-t),budget,'window');
   }
  },
  afterBatch(providerMs){
   const t=now();
   spent.push({at:t,ms:Number.isFinite(providerMs)&&providerMs>0?providerMs:0});
   lastDoneAt=t;
   stats.batches+=1;
   stats.maxWindowProviderMs=Math.max(stats.maxWindowProviderMs,inWindow(t));
  },
 };
}

function loadRefusalReason(error){
 const status=error?.details?.status??null;
 if(status===429&&/overloaded|too many resources/i.test(String(error?.message||'')))return 'provider_429_resource_window';
 if(status===429)return 'provider_429';
 return error?.code||'provider_error';
}

// Pre-class catalog title resolution through the canonical read model, in its own supported chunk size
// (CANONICAL_READ_CHUNK, within CANONICAL_READ_MAX_IDS). Progress lives on the budget so it survives a STOP.
export async function resolveCatalogTitles(model,env,ids,budget=null){
 const size=Number(model.CANONICAL_READ_CHUNK)||80;
 const max=Number(model.CANONICAL_READ_MAX_IDS)||200;
 if(!(size>0&&size<=max))throw new R2HarnessError('configuration','title chunk must be within the read model maximum',{size,max});
 const progress={total:ids.length,chunks:0,ids:0,chunkSize:size};
 if(budget)budget.titleResolution=progress;
 const out=new Map();
 for(let at=0;at<ids.length;at+=size){
  assertNotStopped(budget);
  const chunk=ids.slice(at,at+size);
  const more=await model.displayTitles(env,chunk);
  if(!(more?.titles instanceof Map))throw new R2HarnessError('display_titles','canonical displayTitles did not return titles Map');
  for(const id of chunk)out.set(id,more.titles.get(id)?.value??null);
  progress.chunks+=1;progress.ids+=chunk.length;
 }
 return out;
}

// The shadow owner marker must equal the exported production marker (load:'update' copies it) and be in D1
// mode; the migration seed is r2/0. No generation threshold: production's own generation is whatever it is.
export function assertOwnerMarker(ownerAuth,exportedRow){
 const pick=row=>row?{mode:row.mode,generation:Number(row.generation),writes:row.writes}:null;
 const got=pick(ownerAuth),want=pick(exportedRow);
 if(!got||!want||got.mode!=='d1'||got.mode!==want.mode||got.generation!==want.generation||got.writes!==want.writes){
  throw new R2HarnessError('owner_marker','shadow owner_review_authority must equal the exported d1 marker',{ownerAuth:got,exported:want});
 }
 return got;
}

// Load one exported table into the shadow. Singletons are verified or UPDATEd (migration chain already seeded them).
// Batches respect loadBatchStatements / loadBatchBytes and share the run budget; meta is required.
export async function loadTable(shadowAdapter,table,rows,budget,{accounting=null,pacer=null}={}){
 if(!Array.isArray(rows))throw new R2HarnessError('load_rows','rows must be an array');
 const name=tableNameOf(table);
 if(table.load==='verify'){
  if(rows.length!==1)throw new R2HarnessError('load_singleton','verify load expects exactly one row for '+table.id,{count:rows.length});
  holdpointBeforeRequest(budget,{kind:'traversal'});
  const before=shadowAdapter.requests.length;
  const current=await shadowAdapter.db.prepare(table.sql).bind().all();
  const entry=shadowAdapter.requests[before];
  if(!entry||!entry.metas?.[0])throw new R2HarnessError('provider_meta_invalid','verify read missing provider meta for '+table.id);
  recordProviderMeta(budget,entry.metas[0],{kind:'traversal',label:'verify:'+table.id});
  const got=current.results?.[0];
  // schema_contract note text can differ across historical apply paths; pin the version only.
  const keys=table.id==='schema_contract'?['id','version']:Object.keys(rows[0]);
  for(const key of keys){
   const value=rows[0][key];
   if(got?.[key]!==value&&String(got?.[key])!==String(value)){
    throw new R2HarnessError('load_verify_mismatch',table.id+' shadow value mismatch for '+key,{expected:value,actual:got?.[key]});
   }
  }
  return {id:table.id,mode:'verify',rows:1};
 }
 if(table.load==='authority_transition'){
  if(rows.length!==1)throw new R2HarnessError('load_singleton','authority_transition expects exactly one exported row',{count:rows.length});
  const target=rows[0];
  if(target.mode!=='d1'||(target.cutover!=='open'&&target.cutover!=='held')){
   throw new R2HarnessError('authority_target','exported film_person_authority must be d1 open or held for R2 shadow',{target});
  }
  // Legal path from migration seed (r2/gen0, baseline empty). Generation on the shadow is local (2 or 3); mode/cutover must match export.
  const steps=[
   {sql:"UPDATE film_person_baseline SET state='loading', reference=?, updated_at=? WHERE id=1",params:['r2-shadow-load','2026-12-12T00:00:00.000Z']},
   {sql:"UPDATE film_person_baseline SET state='verified' WHERE id=1",params:[]},
   {sql:"UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1",params:[]},
   {sql:"UPDATE film_person_authority SET mode='d1', cutover='open', generation=2 WHERE id=1",params:[]},
  ];
  if(target.cutover==='held'){
   steps.push({sql:"UPDATE film_person_authority SET mode='d1', cutover='held', generation=3 WHERE id=1",params:[]});
  }
  for(const step of steps){
   const bytes=Buffer.byteLength(step.sql,'utf8');
   holdpointBeforeRequest(budget,{kind:'load',statementsHint:1,bytesHint:bytes,rowsHint:1});
   const before=shadowAdapter.requests.length;
   await shadowAdapter.db.prepare(step.sql).bind(...step.params).run();
   const entry=shadowAdapter.requests[before];
   if(!entry?.metas?.[0])throw new R2HarnessError('provider_meta_invalid','authority transition missing meta');
   recordProviderMeta(budget,entry.metas[0],{kind:'load',allowWrites:true,label:'authority_transition'});
   budget.loadStatements+=1;
   budget.loadBytes+=bytes;
  }
  holdpointBeforeRequest(budget,{kind:'traversal'});
  const checkBefore=shadowAdapter.requests.length;
  const check=await shadowAdapter.db.prepare('SELECT mode, cutover, generation FROM film_person_authority WHERE id=1').bind().all();
  const checkEntry=shadowAdapter.requests[checkBefore];
  if(!checkEntry?.metas?.[0])throw new R2HarnessError('provider_meta_invalid','authority transition readback missing meta');
  recordProviderMeta(budget,checkEntry.metas[0],{kind:'traversal',label:'authority_transition_readback'});
  const got=check.results?.[0];
  if(got?.mode!=='d1'||got?.cutover!==target.cutover){
   throw new R2HarnessError('authority_transition_mismatch','shadow authority mode/cutover does not match export',{got,target});
  }
  accounting?.push?.({id:table.id,mode:'authority_transition',cutover:got.cutover,generation:got.generation,exportedGeneration:target.generation});
  return {id:table.id,mode:'authority_transition',rows:1,generation:got.generation};
 }
 if(table.load==='update'){
  if(rows.length!==1)throw new R2HarnessError('load_singleton','update load expects exactly one row for '+table.id,{count:rows.length});
  const row=rows[0];
  const cols=rowColumns(row).filter(col=>col!=='id');
  const sql=`UPDATE ${name} SET ${cols.map(col=>col+'=?').join(', ')} WHERE id=?`;
  const params=[...cols.map(col=>row[col]),row.id];
  const rendered=renderBoundSql(sql,params);
  const bytes=Buffer.byteLength(rendered,'utf8');
  holdpointBeforeRequest(budget,{kind:'load',statementsHint:1,bytesHint:bytes,rowsHint:1});
  const before=shadowAdapter.requests.length;
  await shadowAdapter.db.prepare(sql).bind(...params).run();
  const entry=shadowAdapter.requests[before];
  const meta=entry?.metas?.[0];
  recordProviderMeta(budget,meta,{kind:'load',allowWrites:true,label:'update:'+table.id});
  budget.loadStatements+=1;
  budget.loadBytes+=bytes;
  accounting?.push?.({id:table.id,mode:'update',meta});
  return {id:table.id,mode:'update',rows:1};
 }
 // insert path — chunk by exact rendered statement/byte caps; never split mid-statement.
 const statements=[];
 for(const row of rows){
  const sql=insertSql(name,row);
  const params=rowColumns(row).map(col=>row[col]);
  const rendered=renderBoundSql(sql,params);
  const bytes=Buffer.byteLength(rendered,'utf8');
  statements.push({sql,params,rendered,bytes});
 }
 let loaded=0;
 const accepted={batches:0};
 for(let at=0;at<statements.length;){
  const batch=[];
  let bytes=0;
  while(at+batch.length<statements.length){
   const next=statements[at+batch.length];
   if(batch.length>=budget.caps.loadBatchStatements)break;
   if(batch.length&&bytes+next.bytes>budget.caps.loadBatchBytes)break;
   if(next.bytes>budget.caps.loadBatchBytes)throw new R2HarnessError('cap_load_batch','single insert exceeds loadBatchBytes',{bytes:next.bytes});
   bytes+=next.bytes;
   batch.push(next);
  }
  if(pacer)await pacer.beforeBatch(budget);
  holdpointBeforeRequest(budget,{kind:'load',statementsHint:batch.length,bytesHint:bytes,rowsHint:batch.length});
  const before=shadowAdapter.requests.length;
  const prepared=batch.map(item=>shadowAdapter.db.prepare(item.sql).bind(...item.params));
  try{
   await shadowAdapter.db.batch(prepared);
  }catch(error){
   throw latchStop(budget,new R2HarnessError('load_refused','shadow load batch refused for '+table.id+'; not retried',{
    table:table.id,batchIndex:accepted.batches,attemptedStatements:batch.length,attemptedBytes:bytes,
    acceptedBatches:accepted.batches,acceptedStatements:loaded,tableStatements:statements.length,
    providerCode:error?.code??null,providerStatus:error?.details?.status??null,
    reason:loadRefusalReason(error),pace:pacer?{...pacer.stats}:null,
   }));
  }
  const entry=shadowAdapter.requests[before];
  const metas=entry?.metas||[];
  if(metas.length!==batch.length)throw new R2HarnessError('load_meta_bind','load batch meta count mismatch',{expected:batch.length,got:metas.length});
  for(const meta of metas)recordProviderMeta(budget,meta,{kind:'load',allowWrites:true,label:'insert:'+table.id});
  if(pacer)pacer.afterBatch(metas.reduce((s,m)=>s+(Number(m?.duration)||0),0));
  accepted.batches+=1;
  budget.loadStatements+=batch.length;
  budget.loadBytes+=bytes;
  accounting?.push?.({id:table.id,mode:'insert',statements:batch.length,bytes,metas});
  loaded+=batch.length;
  at+=batch.length;
 }
 assertWithinCaps(budget,{label:'load:'+table.id});
 return {id:table.id,mode:'insert',rows:loaded};
}

// Identity: re-verify GO-bound fresh shadow uuid+name once before the load phase and again before
// each EXPORT_TABLE begins (not before every insert batch within a table). The immutable uuid from
// create is bound for the whole run via expectedShadow; wrong/production uuid refuses.
export async function loadExports(shadowAdapter,exported,budget,{
 tables=EXPORT_TABLES,
 accounting=null,
 expectedShadow=null,
 productionUuid=PRODUCTION_TARGET.uuid,
 pacer=null,
}={}){
 if(!expectedShadow?.uuid||!expectedShadow?.name){
  throw new R2HarnessError('configuration','loadExports requires expectedShadow {uuid,name} and re-verifies before any write');
 }
 await assertShadowWritable(shadowAdapter,{expectedUuid:expectedShadow.uuid,expectedName:expectedShadow.name,productionUuid});
 const results=[];
 for(const table of tables){
  await assertShadowWritable(shadowAdapter,{expectedUuid:expectedShadow.uuid,expectedName:expectedShadow.name,productionUuid});
  const pack=exported[table.id];
  if(!pack)throw new R2HarnessError('load_missing','exported pack missing for '+table.id);
  results.push(await loadTable(shadowAdapter,table,pack.rows,budget,{accounting,pacer}));
 }
 assertWithinCaps(budget,{label:'loadExports'});
 return results;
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

function codePoints(text){return Array.from(text);}

// Best-tier distinct film hits for a normalized query over catalog facts (not index postings alone).
function bestTierForQuery(catalog,q){
 const parsed=Search.parseFilmSearchQuery(q);
 const byTier={1:new Set(),2:new Set(),3:new Set()};
 for(const film of catalog.values()){
  const best=Search.filmSearchBestMatch(film.names.map(n=>n.text),parsed);
  if(best)byTier[best.tier].add(film.id);
 }
 return {parsed,byTier,bestDistinct:byTier[1].size+byTier[2].size+byTier[3].size};
}

// Raw gram posting size = DISTINCT films that carry the gram as an index term (code-point trigram, no spaces).
function gramPostings(catalog,gram){
 const films=new Set();
 for(const film of catalog.values()){
  for(const name of film.names){
   const points=codePoints(name.text);
   for(let i=0;i+3<=points.length;i+=1){
    const g=points.slice(i,i+3).join('');
    if(g===gram){films.add(film.id);break;}
   }
  }
 }
 return films;
}

// Deterministic query derivation with tier/driver/density witnesses over canonical catalog names.
// Grams are normalized Unicode code-point trigrams without spaces (same as film-search-index).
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
 const exactMeasure=bestTierForQuery(catalog,exactQ);
 if(exactMeasure.byTier[1].size!==1||exactMeasure.bestDistinct!==1){
  throw new R2HarnessError('derive_exact_tier','exact witness is not sole tier-1 hit',exactMeasure);
 }

 let prefixQ=null,prefixWitness=null;
 for(const n of names){
  const points=codePoints(n.text);
  if(points.length<2)continue;
  const take=Math.min(4,points.length-1);
  const cand=points.slice(0,take).join('');
  if(!cand||byExact.has(cand))continue;
  const parsed=Search.parseFilmSearchQuery(cand);
  if(parsed.normalized!==cand)continue;
  const tier=Search.filmSearchNameTier(n.text,parsed);
  if(tier!==2)continue;
  const measure=bestTierForQuery(catalog,cand);
  // Intended best tier is 2: allow additional lower-quality hits, but require at least one tier-2 and no better-only collapse to exact.
  if(measure.byTier[1].size>0)continue;
  if(measure.byTier[2].size<1)continue;
  prefixQ=cand;
  prefixWitness={filmId:n.filmId,name:n.text,tier:2,bestTier:2,bestDistinct:measure.bestDistinct,tierCounts:{1:measure.byTier[1].size,2:measure.byTier[2].size,3:measure.byTier[3].size}};
  break;
 }
 if(!prefixQ)throw new R2HarnessError('derive_prefix','no proper prefix candidate');

 // Interior code-point trigrams (not at name start), no spaces — matches index gram builder.
 const gramStats=new Map();
 for(const n of names){
  const points=codePoints(n.text);
  for(let i=1;i+3<=points.length;i+=1){
   const gram=points.slice(i,i+3).join('');
   if(gram.includes(' '))continue;
   if(!gramStats.has(gram))gramStats.set(gram,{postings:null,bestTier3:null});
  }
 }
 const posting=new Map();
 const started=new Map();
 for(const n of names){
  const points=codePoints(n.text);
  const seen=new Set();
  for(let i=0;i+3<=points.length;i+=1){
   const gram=points.slice(i,i+3).join('');
   if(!gramStats.has(gram))continue;
   if(!seen.has(gram)){
    seen.add(gram);
    if(!posting.has(gram))posting.set(gram,new Set());
    posting.get(gram).add(n.filmId);
   }
   if(i===0){
    if(!started.has(gram))started.set(gram,new Set());
    started.get(gram).add(n.filmId);
   }
  }
 }
 for(const [gram,stat] of gramStats){
  const parsed=Search.parseFilmSearchQuery(gram);
  let measure,postings;
  if(parsed.normalized!==gram){
   postings=gramPostings(catalog,gram);
   measure=bestTierForQuery(catalog,gram);
  }else{
   const exact=byExact.get(gram)||new Set();
   const start=started.get(gram)||new Set();
   const posts=posting.get(gram)||new Set();
   const films=new Set([...exact,...start,...posts]);
   const byTier={1:new Set(),2:new Set(),3:new Set()};
   for(const id of films){
    if(exact.has(id))byTier[1].add(id);
    else if(start.has(id))byTier[2].add(id);
    else byTier[3].add(id);
   }
   postings=posts;
   measure={byTier,bestDistinct:byTier[1].size+byTier[2].size+byTier[3].size};
  }
  if(measure.byTier[1].size>0||measure.byTier[2].size>0)continue;
  if(measure.byTier[3].size<1)continue;
  stat.postings=postings.size;
  stat.bestTier3=measure.byTier[3].size;
  stat.bestDistinct=measure.bestDistinct;
 }
 const eligible=[...gramStats.entries()].filter(([,s])=>s.bestTier3!=null);
 if(!eligible.length)throw new R2HarnessError('derive_substring','no interior code-point gram with sole best-tier-3 hits');
 eligible.sort((a,b)=>a[1].bestTier3-b[1].bestTier3||a[1].postings-b[1].postings||(a[0]<b[0]?-1:1));
 const rare=eligible[0];
 const dense=[...eligible].sort((a,b)=>b[1].bestTier3-a[1].bestTier3||b[1].postings-a[1].postings||(a[0]<b[0]?-1:1))[0];

 let shortQ=null,shortWitness=null;
 for(const film of catalog.values()){
  const words=film.names.flatMap(n=>n.text.split(' ').filter(Boolean));
  const shorts=words.filter(w=>codePoints(w).length>0&&codePoints(w).length<3);
  if(shorts.length<2)continue;
  const a=codePoints(shorts[0])[0];
  const b=codePoints(shorts[1])[0];
  const q=`${a} ${b}`;
  if(byExact.has(Search.normalizeFilmSearchText(q)))continue;
  const parsed=Search.parseFilmSearchQuery(q);
  if(parsed.tokens.length!==2)continue;
  if(parsed.tokens.some(t=>codePoints(t).length>=3))continue;
  const best=Search.filmSearchBestMatch(film.names.map(n=>n.text),parsed);
  if(!best||best.tier!==3)continue;
  const measure=bestTierForQuery(catalog,q);
  if(measure.byTier[1].size>0)continue;
  // Short-token driver: every token < 3 chars ⇒ reader chooses token driver (not gram).
  shortQ=q;
  shortWitness={
   filmId:film.id,
   tokens:parsed.tokens,
   tier:3,
   driver:'token',
   bestDistinct:measure.bestDistinct,
   tierCounts:{1:measure.byTier[1].size,2:measure.byTier[2].size,3:measure.byTier[3].size},
  };
  break;
 }
 if(!shortQ)throw new R2HarnessError('derive_short_tokens','no genuine short-token query with tier-3/token driver');

 const alphaText=prefixQ;

 return Object.freeze({
  exact_name:Object.freeze({q:exactQ,witness:Object.freeze({films:1,tier:1,bestDistinct:exactMeasure.bestDistinct,driver:'name'})}),
  prefix_name:Object.freeze({q:prefixQ,witness:Object.freeze(prefixWitness)}),
  substring_rare:Object.freeze({q:rare[0],witness:Object.freeze({
   films:rare[1].bestTier3,interior:true,bestTier:3,driver:'gram',
   // distinctFilmPostings = DISTINCT Films carrying the gram (not raw film_search_term row count).
   distinctFilmPostings:rare[1].postings,bestDistinct:rare[1].bestDistinct,
  })}),
  substring_dense:Object.freeze({q:dense[0],witness:Object.freeze({
   films:dense[1].bestTier3,interior:true,bestTier:3,driver:'gram',
   distinctFilmPostings:dense[1].postings,bestDistinct:dense[1].bestDistinct,
  })}),
  short_tokens:Object.freeze({q:shortQ,witness:Object.freeze(shortWitness)}),
  browse:Object.freeze({q:null,witness:Object.freeze({mode:'browse',driver:'sort'})}),
  alphabetical_text:Object.freeze({q:alphaText,witness:Object.freeze({reuses:'prefix_name',driver:'sort'})}),
  watchlist_filter:Object.freeze({q:null,witness:Object.freeze({filter:'watchlist',driver:'sort'})}),
 });
}

// Sanitized shape of a term-set mismatch: counts by kind on each side, affected Films, and how many of those are
// missing from the exported catalog. No term text, name id or Film id leaves this function.
export function termSetDifference(expectedTerms,actualTerms,catalog){
 const side=(from,other)=>{
  const byKind={};const films=new Set();
  for(const key of from){
   if(other.has(key))continue;
   const [kind,,filmId]=key.split('\u0001');
   const k=controlledCode(kind);
   byKind[k]=(byKind[k]||0)+1;films.add(filmId);
  }
  return {byKind,rows:Object.values(byKind).reduce((a,b)=>a+b,0),films:films.size,filmsNotInCatalog:[...films].filter(id=>!catalog.has(id)).length,filmsSet:films};
 };
 const expectedOnly=side(expectedTerms,actualTerms);
 const actualOnly=side(actualTerms,expectedTerms);
 const both=[...expectedOnly.filmsSet].filter(id=>actualOnly.filmsSet.has(id)).length;
 delete expectedOnly.filmsSet;delete actualOnly.filmsSet;
 return {expectedOnly,actualOnly,filmsOnBothSides:both};
}

// Above this many affected Films a targeted re-read is not the default; the finding stays inconclusive.
export const INDEX_FOLLOW_UP_MAX=50;

function builtIndex(catalog){
 const terms=[];
 const sorts=new Map();
 for(const film of catalog.values()){
  const built=Index.buildFilmSearchRows({
   filmId:film.id,displayTitle:film.displayTitle,originalTitle:film.originalTitle,aliases:film.aliases||[],
  });
  for(const term of built.terms){
   terms.push({kind:term.kind,term:term.term,film_id:term.filmId,name_id:term.nameId,src_mask:term.srcMask});
  }
  sorts.set(film.id,[built.sort.unnamed?1:0,built.sort.unnamed?'':(built.sort.sortKey??'')].join('\u0001'));
 }
 return {terms,sorts};
}

// Rows to insert into the shadow: the production builder's image of the captured catalog, including src_mask.
export function rebuiltIndexRows(catalog){
 const {terms,sorts}=builtIndex(catalog);
 return {
  terms,
  sorts:[...sorts].map(([film_id,packed])=>{
   const [unnamed,sort_key]=packed.split('\u0001');
   return {film_id,sort_key,unnamed:Number(unnamed)};
  }),
 };
}

// Readback rows replace the previous array by reference. Spreading them into splice exceeds the call-stack
// limit at the fourth-attempt term count (~258k).
export function adoptReadback(rows){
 if(!Array.isArray(rows))throw new R2HarnessError('readback','readback rows must be an array');
 return rows;
}

// Captured production index versus the image rebuilt from the captured catalog. A mismatch is inconclusive:
// a multi-table paged export is not one production snapshot, so it cannot prove writer drift by itself.
// `report` is safe to publish. `privateWitness` holds Film ids and the captured rows of at most INDEX_FOLLOW_UP_MAX
// affected Films; it stays on the operator's budget and must not be logged, extracted or committed.
export function writerIntegrityReport(catalog,termRows,sortRows){
 const {terms,sorts}=builtIndex(catalog);
 const expectedKeys=new Set();
 const expectedMask=new Map();
 for(const row of terms){
  const key=[row.kind,row.term,row.film_id,String(row.name_id)].join('\u0001');
  expectedKeys.add(key);
  expectedMask.set(key,Number(row.src_mask));
 }
 const actualKeys=new Set();
 const maskByKind={}; let maskRows=0;
 const films=new Set();
 for(const row of termRows||[]){
  const key=[row.kind,row.term,row.film_id,String(row.name_id)].join('\u0001');
  actualKeys.add(key);
  if(!expectedKeys.has(key))films.add(row.film_id);
  else if(expectedMask.get(key)!==Number(row.src_mask)){
   const k=controlledCode(row.kind);
   maskByKind[k]=(maskByKind[k]||0)+1; maskRows+=1; films.add(row.film_id);
  }
 }
 for(const key of expectedKeys) if(!actualKeys.has(key))films.add(key.split('\u0001')[2]);
 const keys=termSetDifference(expectedKeys,actualKeys,catalog);
 const actualSorts=new Map((sortRows||[]).map(row=>[row.film_id,[Number(row.unnamed)||0,row.sort_key??''].join('\u0001')]));
 let sortMissing=0,sortExtra=0,sortValue=0;
 for(const [id,packed] of sorts){
  if(!actualSorts.has(id)){sortMissing+=1;films.add(id);}
  else if(actualSorts.get(id)!==packed){sortValue+=1;films.add(id);}
 }
 for(const id of actualSorts.keys()) if(!sorts.has(id)){sortExtra+=1;films.add(id);}
 const affected=films.size;
 const mismatch=keys.expectedOnly.rows||keys.actualOnly.rows||maskRows||sortMissing||sortExtra||sortValue;
 const followUp=!mismatch?'not_needed':affected<=INDEX_FOLLOW_UP_MAX?'eligible':'over_cap';
 const report={
  status:mismatch?'inconclusive':'captured_match',
  capture:'not_a_production_snapshot',
  terms:{
   expected:expectedKeys.size,actual:actualKeys.size,
   expectedOnly:{byKind:keys.expectedOnly.byKind,rows:keys.expectedOnly.rows,films:keys.expectedOnly.films},
   actualOnly:{byKind:keys.actualOnly.byKind,rows:keys.actualOnly.rows,films:keys.actualOnly.films},
   filmsOnBothSides:keys.filmsOnBothSides,
   srcMaskMismatch:{rows:maskRows,films:0,byKind:maskByKind},
  },
  sort:{expected:sorts.size,actual:actualSorts.size,missing:sortMissing,extra:sortExtra,valueMismatch:sortValue},
  affectedFilms:affected,
  followUp,
 };
 // The mask film count above re-scans. Replace it with the set collected during the first pass.
 report.terms.srcMaskMismatch.films=maskFilmCount(termRows,expectedMask);
 let privateWitness=null;
 if(followUp==='eligible'){
  const want=films;
  const rowOf=(row)=>({kind:row.kind,term:row.term,film_id:row.film_id,name_id:row.name_id,src_mask:row.src_mask});
  privateWitness={
   films:[...want].map(id=>{
    const film=catalog.get(id);
    return {film_id:id,absent:!film,displayTitle:film?.displayTitle??null,originalTitle:film?.originalTitle??null,aliases:film?.aliases?[...film.aliases]:[]};
   }),
   captured:{
    terms:(termRows||[]).filter(row=>want.has(row.film_id)).map(rowOf),
    sorts:(sortRows||[]).filter(row=>want.has(row.film_id)).map(row=>({film_id:row.film_id,sort_key:row.sort_key??'',unnamed:Number(row.unnamed)||0})),
   },
   expected:{
    terms:terms.filter(row=>want.has(row.film_id)).map(rowOf),
    sorts:[...sorts].filter(([id])=>want.has(id)).map(([film_id,packed])=>{
     const [unnamed,sort_key]=packed.split('\u0001');
     return {film_id,sort_key,unnamed:Number(unnamed)};
    }),
   },
  };
 }
 return {report,privateWitness};
}

function maskFilmCount(termRows,expectedMask){
 const films=new Set();
 for(const row of termRows||[]){
  const key=[row.kind,row.term,row.film_id,String(row.name_id)].join('\u0001');
  if(expectedMask.has(key)&&expectedMask.get(key)!==Number(row.src_mask))films.add(row.film_id);
 }
 return films.size;
}

// A later bounded re-read is a separate operation and is not designed here. The observation must say that the
// candidate set and the captured facts were compared (`candidateSetEqual`, `factsCompared`) and whether the
// index difference is still present. A missing flag stays inconclusive. These labels are observations only:
// they do not name a cause.
export function classifyIndexFollowUp({affectedFilms,observation=null}={}){
 if(!affectedFilms)return {classification:'no_mismatch'};
 if(affectedFilms>INDEX_FOLLOW_UP_MAX)return {classification:'inconclusive',reason:'over_cap'};
 if(!observation||observation.complete!==true||observation.candidateSetEqual!==true||observation.factsCompared!==true){
  return {classification:'inconclusive',reason:observation?'incomplete':'not_run'};
 }
 if(observation.differencePersists===true)return {classification:'difference_persists',bounded:true,films:affectedFilms};
 if(observation.differencePersists===false)return {classification:'not_reproduced',bounded:true,films:affectedFilms};
 return {classification:'inconclusive',reason:'incomplete'};
}

// Operator-only file for a later separate GO. Mode 0600, the witness alone, never the budget.
// Dispose when that GO is declined or finished, or after seven days, whichever is first.
export async function writePrivateWitness(witness,file){
 if(!witness)return null;
 await mkdir(path.dirname(file),{recursive:true});
 await writeFile(file,JSON.stringify(witness),{mode:0o600});
 return {films:witness.films.length};
}

export function assertRebuiltSrcMask(catalog,termRows){
 const expected=new Map();
 for(const film of catalog.values()){
  const built=Index.buildFilmSearchRows({filmId:film.id,displayTitle:film.displayTitle,originalTitle:film.originalTitle,aliases:film.aliases||[]});
  for(const term of built.terms)expected.set([term.kind,term.term,term.filmId,String(term.nameId)].join('\u0001'),Number(term.srcMask));
 }
 let rows=0;
 for(const row of termRows||[]){
  const key=[row.kind,row.term,row.film_id,String(row.name_id)].join('\u0001');
  if(expected.get(key)!==Number(row.src_mask))rows+=1;
 }
 if(rows||expected.size!==(termRows||[]).length){
  throw new R2HarnessError('index_image_src_mask','rebuilt src_mask does not match the production builder',{rows,expected:expected.size,actual:(termRows||[]).length});
 }
 return {ok:true,rows:expected.size};
}

// Compare rebuilt name/gram/token/sort sets from catalog facts against loaded index rows (full sets, not counts alone).
export function indexImageConsistency(catalog,termRows,sortRows){
 const expectedTerms=new Set();
 const expectedSorts=new Map();
 for(const film of catalog.values()){
  const built=Index.buildFilmSearchRows({
   filmId:film.id,
   displayTitle:film.displayTitle,
   originalTitle:film.originalTitle,
   aliases:film.aliases||[],
  });
  for(const term of built.terms){
   expectedTerms.add([term.kind,term.term,term.filmId,String(term.nameId)].join('\u0001'));
  }
  expectedSorts.set(film.id,[built.sort.unnamed?1:0,built.sort.unnamed?'':(built.sort.sortKey??'')].join('\u0001'));
 }
 const actualTerms=new Set((termRows||[]).map(row=>[row.kind,row.term,row.film_id,String(row.name_id)].join('\u0001')));
 const actualSorts=new Map((sortRows||[]).map(row=>[row.film_id,[Number(row.unnamed)||0,row.sort_key??''].join('\u0001')]));
 if(expectedTerms.size!==actualTerms.size||[...expectedTerms].some(key=>!actualTerms.has(key))){
  throw new R2HarnessError('index_image_terms','loaded film_search_term set does not match rebuilt catalog image',{
   expected:expectedTerms.size,actual:actualTerms.size,...termSetDifference(expectedTerms,actualTerms,catalog),
  });
 }
 if(expectedSorts.size!==actualSorts.size){
  throw new R2HarnessError('index_image_sort','loaded film_search_sort coverage mismatch',{expected:expectedSorts.size,actual:actualSorts.size});
 }
 for(const [id,key] of expectedSorts){
  if(actualSorts.get(id)!==key)throw new R2HarnessError('index_image_sort_row','sort row mismatch for film',{id});
 }
 return {ok:true,terms:expectedTerms.size,sorts:expectedSorts.size,note:'coherent source image vs loaded index; not a temporal production snapshot'};
}

export async function drainSearch(env,input,{deps={},options=DEFAULT_OPTIONS,budget=null,pageLimit=null,accounting=null,allowIndexLag=false}={}){
 const caps=budget?.caps||R2_CAPS;
 const perQueryCap=pageLimit??caps.pagesPerQuery;
 const pages=[],items=[];
 let cursor=null;
 const seenCursors=new Set();
 for(let guard=0;guard<perQueryCap;guard+=1){
  if(budget){budget.currentPage=guard;holdpointBeforeRequest(budget,{kind:'traversal'});}
  const response=await searchFilms(env,{...input,cursor},{...deps,options});
  if(response.http!==200)throw new R2HarnessError('page_http','page http '+response.http,{body:response.body?.error||response.body});
  if(response.body?.unavailable?.length){
   throw new R2HarnessError('unexpected_unavailable','required class returned typed unavailable',{unavailable:response.body.unavailable});
  }
  validatePageWork(response.body);
  const lag=response.body.indexLag;
  if(typeof lag!=='number'||!Number.isFinite(lag)||lag<0){
   throw new R2HarnessError('index_lag_invalid','indexLag must be a finite number >= 0',{indexLag:lag});
  }
  // Required classes on a coherent shadow image must not see positive lag unless explicitly allowed (documented non-PASS).
  if(!allowIndexLag&&lag!==0){
   throw new R2HarnessError('index_lag_unexpected','required class saw unexpected indexLag',{indexLag:lag});
  }
  pages.push(response.body);
  if(budget){
   if(guard===0&&budget.classStartedAt)budget.firstPageMs=Date.now()-budget.classStartedAt;
   budget.pagesTotal+=1;
   assertWithinCaps(budget,{label:'drainSearch'});
  }
  items.push(...(response.body.items||[]).filter(item=>item.kind!=='identity'));
  cursor=response.body.next??null;
  if(!cursor)break;
  if(seenCursors.has(cursor))throw new R2HarnessError('cursor_repeat','cursor repeated without progress');
  seenCursors.add(cursor);
  if(guard===perQueryCap-1)throw new R2HarnessError('page_cap','page_cap:'+perQueryCap);
 }
 const ids=items.map(item=>item.filmId);
 if(new Set(ids).size!==ids.length)throw new R2HarnessError('duplicate_ids','drain produced duplicate film ids');
 if(budget)assertWithinCaps(budget,{label:'drainSearch:done'});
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
  schemaPin:SCHEMA_PIN,
  adapter:'scripts/film-search-w2-adapter.mjs createW2Adapter (reviewed); production readOnly:true; shadow writable for load only; orchestrator runShadowLifecycle; traversal via createReadOnlyTraversalDb (sticky STOP + serial critical section)',
  productionMigrationOperator:'NOT used (scripts/d1-migration-window-production.mjs neither invoked nor relaxed)',
  exportTables:EXPORT_TABLES,
  loadOrder:LOAD_ORDER,
  consistencySql:CONSISTENCY_SQL,
  caps:R2_CAPS,
  defaults:DEFAULT_OPTIONS,
  orchestrator:'runShadowLifecycle({prodAdapter, shadowAdapter, expectedShadow:{uuid,name}})',
  lifecycle:[
   'describe-prod','export-all','create-shadow-fresh','describe-shadow','schema-chain-to-pin-'+SCHEMA_PIN,
   'assertShadowWritable-per-EXPORT_TABLE','load-exports','consistency+per-table-counts','keyset-paged-catalog-reads','index-image-consistency','canonical-displayTitles',
   'derive-queries','traverse-8-classes+retain-sanitized-parity/work/provider','oracle-parity','assert-not-stopped+within-caps','drop-shadow-guarded',
  ],
  operatorCommands:emitOperatorRun().commands,
  collaborators:['ReadModel.displayTitles / canonical displayTitles against shadow','authority open on shadow','identity reads against shadow'],
  providerAccounting:'every export/load/traversal/collaborator statement records actual numeric meta through adapters; sticky STOP latch; terminal assertWithinCaps; missing meta fails closed; result retains per-class provider deltas and export/load budget',
  executableEntry:'node scripts/film-search-r2-harness.mjs plan|run|prove — prove runs offline mock E2E through runShadowLifecycle (no Cloudflare)',
 };
}

// Exact operator instructions for a future scoped GO (still notAGo). Does not contact Cloudflare.
export function emitOperatorRun(){
 return {
  notAGo:true,
  note:'Executable operator entry. Under a scoped owner GO: build W2 adapters, create a FRESH shadow, apply migrations to schema pin, then call runShadowLifecycle. Never reuse a pre-existing shadow name/uuid. No retries.',
  schemaPin:SCHEMA_PIN,
  commands:[
   '1. createW2Adapter({readOnly:true, databaseId:PRODUCTION_TARGET.uuid, timeoutMs:120000, target:{...,maxBatchStatements:R2_CAPS.loadBatchStatements,maxBatchBytes:R2_CAPS.loadBatchBytes}, ...creds}) → prodAdapter; verifyIdentity(prod, PRODUCTION_TARGET)',
   '2. Cloudflare D1 create database name=iptv-s5b-r2-shadow (STOP if name exists); record returned uuid; createW2Adapter writable with the same timeoutMs + maxBatch* pins → shadowAdapter; verifyIdentity + assertShadowWritable',
   '3. applyMigrationChain(shadowAdapter,{upTo:'+SCHEMA_PIN+',expectedDigest:<approved chain digest>,expectedShadow:{uuid,name:SHADOW_NAME}}) checks the digest and assertShadowWritable before the first rawBatch. Comments stay in the statement text. A literal question mark is not a bound parameter. The same expectedShadow is passed to runShadowLifecycle and to the guarded drop. STOP if the digest, identity or landed version does not match. No retries.',
   '4. runShadowLifecycle({prodAdapter, shadowAdapter, expectedShadow:{uuid,name:SHADOW_NAME}, schemaPin:'+SCHEMA_PIN+', options:DEFAULT_OPTIONS, pageRows:R2_CAPS.exportPageRows}) — ONE adapter-injected orchestrator; identity re-check per EXPORT_TABLE (not every insert batch); keyset-paged post-load reads. After the index image, traversal opens one new undici Agent (openTraversalSession) and sends the reader through it. Catalog reads stay on the load adapter. The shared budget, caps and sticky STOP are unchanged. No retry. The parent destroys the Agent on success and on STOP.',
   '5. On success or failure: dropShadowGuard then drop shadow; describe-gone. Never drop production uuid. Ambiguous create/drop → STOP and reconcile',
  ],
  orchestrator:'runShadowLifecycle',
  identityFence:'assertShadowWritable before load phase and again before each EXPORT_TABLE; insert batches within a table share the GO-bound uuid without per-batch describe',
  stickyStop:'createReadOnlyTraversalDb serial critical section (holdpoint+send+record+terminal); budget.stop latches first fatal; queued/follow-up refuse before send',
  measurementDelivery:'result.classes[] keeps sanitized parity + reader work (plan/driver/probe/hydration/latency) + per-class provider deltas; result.budget keeps exportRowsRead/exportMs/loadRowsWritten; result.phases export/load/catalog/traversal; result.preTraversal is derive CPU/wall, the delay to the first traversal request, its ordinal and the pool name',
  offlineProof:'node scripts/film-search-r2-harness.mjs prove',
 };
}

function renderBoundSql(sql,params){
 let i=0;
 return String(sql).replace(/\?/g,()=>{
  if(i>=params.length)throw new R2HarnessError('bind_count','missing bound parameter');
  return quoteLiteral(params[i++]);
 });
}

// W2-shaped adapter over a local D1 stand-in: records per-request meta so load/traversal accounting matches the live path.
export function createMeteredSqliteAdapter(db,{databaseId,name,readOnly=false}={}){
 const requests=[];
 const push=(kind,statements,metas)=>requests.push({kind,status:200,elapsedMs:1,statements,metas});
 const meta=(rowsRead,rowsWritten=0)=>({rows_read:rowsRead,rows_written:rowsWritten,duration:1});
 function bound(sql,params){
  const prepared=db.prepare(sql).bind(...params);
  const rendered=renderBoundSql(sql,params);
  return {
   sql,params,text:rendered,rendered,
   async first(){
    if(readOnly)throw new W2AdapterError('read_only_instance','read-only metered adapter refuses first() via prepare');
    const row=await prepared.first();
    push('query',[{sql,params,rendered}],[meta(row?1:0,0)]);
    return row;
   },
   async all(){
    if(readOnly)throw new W2AdapterError('read_only_instance','read-only metered adapter refuses all() via prepare');
    const out=await prepared.all();
    push('query',[{sql,params,rendered}],[meta((out.results||[]).length,0)]);
    return out;
   },
   async run(){
    if(readOnly)throw new W2AdapterError('read_only_instance','read-only metered adapter refuses run()');
    await prepared.run();
    push('query',[{sql,params,rendered}],[meta(0,1)]);
    return {success:true};
   },
  };
 }
 const surface=Object.freeze({
  prepare(sql){
   if(readOnly)throw new W2AdapterError('read_only_instance','read-only instance exposes no prepare surface; production reads go only through exportRead');
   return {bind:(...params)=>bound(sql,params)};
  },
  async batch(prepared){
   if(readOnly)throw new W2AdapterError('read_only_instance','batches refused on read-only instance');
   const results=await db.batch(prepared);
   const metas=results.map((item,i)=>{
    const text=prepared[i]?.text??prepared[i]?.sql??'';
    const written=/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(text)?1:0;
    const read=Array.isArray(item?.results)?item.results.length:0;
    return meta(read,written);
   });
   push('batch',prepared.map(p=>({sql:p.sql||p.text,params:p.params||[]})),metas);
   return results;
  },
 });
 async function exportRead(sql){
  const screened=assertReadOnly(sql);
  const out=await db.prepare(screened).bind().all();
  const rows=out.results||[];
  const m=meta(rows.length,0);
  push('export',[{sql:screened,params:[]}],[m]);
  return {rows,meta:m};
 }
 async function describe(){return {uuid:databaseId,name};}
 return Object.freeze({db:surface,requests,describe,exportRead,readOnly:!!readOnly,databaseId});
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

// ONE adapter-injected orchestrator for the R2 shadow lifecycle. Callers supply production readOnly
// and shadow writable adapters (live W2 under a future GO, or metered/mock adapters offline).
// Every SELECT after load — consistency, catalog, collaborator — goes through the metered traversal DB.
async function runShadowLifecycleBody({
 prodAdapter,
 shadowAdapter,
 expectedShadow,
 production=PRODUCTION_TARGET,
 pageRows=R2_CAPS.exportPageRows,
 budget=null,
 options=DEFAULT_OPTIONS,
 schemaPin=SCHEMA_PIN,
 ReadModel=null,
 requireMultiPage=false,
 loadPace=R2_LOAD_PACE,
 pacerClock=undefined,
 indexMode='captured',
}={}){
 if(!prodAdapter?.readOnly)throw new R2HarnessError('configuration','prodAdapter must be readOnly');
 if(!shadowAdapter||shadowAdapter.readOnly)throw new R2HarnessError('configuration','shadowAdapter must be writable');
 if(!expectedShadow?.uuid||!expectedShadow?.name)throw new R2HarnessError('configuration','expectedShadow {uuid,name} required');
 if(indexMode!=='captured'&&indexMode!=='rebuild')throw new R2HarnessError('configuration','indexMode must be captured or rebuild',{indexMode});
 const runBudget=budget;
 await verifyIdentity(prodAdapter,production,'production');
 await assertRejectsWrite(prodAdapter);
 await verifyIdentity(shadowAdapter,{uuid:expectedShadow.uuid,name:expectedShadow.name},'shadow');
 await assertShadowWritable(shadowAdapter,{expectedUuid:expectedShadow.uuid,expectedName:expectedShadow.name,productionUuid:production.uuid});

 runBudget.phase='export';
 const exported=await exportAll(prodAdapter,runBudget,{pageRows});
 if(requireMultiPage&&!Object.values(exported).some(pack=>pack.pages>1)){
  throw new R2HarnessError('export_pages','expected at least one export table to span >1 page under pageRows='+pageRows);
 }
 const phaseExport=budgetSnapshot(runBudget,{requests:prodAdapter.requests?.length??null});

 runBudget.phase='load';
 const loadAccounting=[];
 const pacer=loadPace?createLoadPacer(loadPace,pacerClock):null;
 // Live reference so pacing stats survive a STOP path (the result object is only built on success).
 runBudget.loadPace=pacer?pacer.stats:null;
 const loadTables=indexMode==='rebuild'
  ?EXPORT_TABLES.filter(table=>table.id!=='film_search_term'&&table.id!=='film_search_sort')
  :EXPORT_TABLES;
 await loadExports(shadowAdapter,exported,runBudget,{
  tables:loadTables,
  pacer,
  accounting:loadAccounting,
  expectedShadow,
  productionUuid:production.uuid,
 });
 const phaseLoad=budgetSnapshot(runBudget,{requests:shadowAdapter.requests?.length??null});

 runBudget.phase='catalog';
 const travDb=traversalDbFromW2Adapter(shadowAdapter,runBudget);
 const env={DB:travDb};
 async function qAll(sql,params=[]){
  const out=await travDb.prepare(sql).bind(...params).all();
  return out.results||[];
 }
 async function qOne(sql,params=[]){
  return (await qAll(sql,params))[0]??null;
 }
 async function qPaged(sql,orderBy){
  return readAllKeyset((rendered)=>qAll(rendered),{sql,orderBy,pageRows});
 }

 const counts={};
 for(const [key,sql] of Object.entries(CONSISTENCY_SQL)){
  const row=await qOne(sql);
  counts[key]=Number(row?.n)||0;
 }
 if(counts.schema!==schemaPin)throw new R2HarnessError('schema_pin','shadow schema_contract.version must equal pin '+schemaPin,{actual:counts.schema,schemaPin});
 // Redirects are not part of the index rebuild. Refuse them before the rebuild writes. Sort coverage is checked
 // after the rebuild, because the index tables are still empty here.
 if(counts.redirect_sources_still_films!==0){
  throw new R2HarnessError('consistency_redirect','redirect from_id still present as film row',{n:counts.redirect_sources_still_films});
 }
 if(indexMode!=='rebuild')consistencyChecks(counts);
 else if(counts.film_search_sort_orphans!==0){
  throw new R2HarnessError('consistency_orphans','film_search_sort orphans against film',{orphans:counts.film_search_sort_orphans});
 }

 // Per-table loaded vs exported row counts (singletons verify/update still count as 1).
 const tableCounts={};
 for(const table of EXPORT_TABLES){
  const name=tableNameOf(table);
  const exportedRows=exported[table.id]?.rows?.length??0;
  let loaded;
  if(table.singleton){
   loaded=(await qOne(`SELECT COUNT(*) AS n FROM ${name}`))?.n;
  }else if(table.id==='owner_review_entry_film'){
   loaded=(await qOne(`SELECT COUNT(*) AS n FROM owner_review_entry WHERE kind='film'`))?.n;
  }else{
   loaded=(await qOne(`SELECT COUNT(*) AS n FROM ${name}`))?.n;
  }
  loaded=Number(loaded)||0;
  if(indexMode==='rebuild'&&(table.id==='film_search_term'||table.id==='film_search_sort')){
   if(loaded!==0)throw new R2HarnessError('rebuild_preload','index tables must be empty before the rebuild',{table:table.id,loaded});
  }else if(loaded!==exportedRows){
   throw new R2HarnessError('load_count_mismatch','loaded count != exported for '+table.id,{exported:exportedRows,loaded});
  }
  tableCounts[table.id]={exported:exportedRows,loaded};
 }

 // Full post-load catalog/index reads are keyset-paged (R1-sized film_search_term must not be one unbounded SELECT).
 const filmsPack=await qPaged('SELECT id, original_title FROM film','id');
 const aliasesPack=await qPaged('SELECT film_id, kind, value FROM film_alias','film_id, kind, value');
 const metadataPack=await qPaged('SELECT film_id, year, runtime, genres_json FROM film_metadata','film_id');
 const watchlistPack=await qPaged('SELECT film_id FROM watchlist_film','film_id');
 const termPack=indexMode==='rebuild'?{rows:[],pages:0}:await qPaged('SELECT kind, term, film_id, name_id FROM film_search_term','kind, term, film_id, name_id');
 const sortPack=indexMode==='rebuild'?{rows:[],pages:0}:await qPaged('SELECT film_id, sort_key, unnamed FROM film_search_sort','film_id');
 const catalogReadPages={
  film:filmsPack.pages,film_alias:aliasesPack.pages,film_metadata:metadataPack.pages,
  watchlist_film:watchlistPack.pages,film_search_term:termPack.pages,film_search_sort:sortPack.pages,
 };
 const films=filmsPack.rows;
 const aliases=aliasesPack.rows;
 const metadata=metadataPack.rows;
 const watchlist=watchlistPack.rows;
 let termRows=termPack.rows;
 let sortRows=sortPack.rows;
 const ownerAuth=await qOne('SELECT mode, generation, writes FROM owner_review_authority WHERE id=1');
 assertOwnerMarker(ownerAuth,exported.owner_review_authority?.rows?.[0]);
 const phaseCatalog=budgetSnapshot(runBudget,{requests:shadowAdapter.requests?.length??null});

 const model=ReadModel||await import('../src/canonical-read-model.js');
 runBudget.phase='titles';
 const displayTitles=await resolveCatalogTitles(model,env,films.map(r=>r.id),runBudget);

 const catalog=catalogFromRows({films,aliases,metadata,watchlist,displayTitles});
 let writerIntegrity=null;
 const phaseBeforeRebuild=indexMode==='rebuild'?budgetSnapshot(runBudget,{requests:shadowAdapter.requests?.length??null}):null;
 if(indexMode==='rebuild'){
  runBudget.phase='writer_integrity';
  const integrity=writerIntegrityReport(catalog,exported.film_search_term?.rows||[],exported.film_search_sort?.rows||[]);
  writerIntegrity=integrity.report;
  runBudget.writerIntegrity=integrity.report;
  runBudget.writerIntegrityPrivate=integrity.privateWitness;
  runBudget.phase='index_rebuild';
  const rebuilt=rebuiltIndexRows(catalog);
  const fence={expectedUuid:expectedShadow.uuid,expectedName:expectedShadow.name,productionUuid:production.uuid};
  await assertShadowWritable(shadowAdapter,fence);
  await loadTable(shadowAdapter,{id:'film_search_term',load:'insert'},rebuilt.terms,runBudget,{accounting:loadAccounting,pacer});
  await assertShadowWritable(shadowAdapter,fence);
  await loadTable(shadowAdapter,{id:'film_search_sort',load:'insert'},rebuilt.sorts,runBudget,{accounting:loadAccounting,pacer});
  const recount={};
  for(const [key,sql] of Object.entries(CONSISTENCY_SQL)){
   if(key==='schema')continue;
   recount[key]=Number((await qOne(sql))?.n)||0;
  }
  recount.schema=counts.schema;
  consistencyChecks(recount);
  counts.film_search_term=recount.film_search_term;
  counts.film_search_sort=recount.film_search_sort;
  if(recount.film_search_term!==rebuilt.terms.length||recount.film_search_sort!==rebuilt.sorts.length){
   throw new R2HarnessError('rebuild_count','rebuilt index row count does not match what was inserted',{
    terms:recount.film_search_term,sorts:recount.film_search_sort,
   });
  }
  const rebuiltTerms=await qPaged('SELECT kind, term, film_id, name_id, src_mask FROM film_search_term','kind, term, film_id, name_id');
  const rebuiltSorts=await qPaged('SELECT film_id, sort_key, unnamed FROM film_search_sort','film_id');
  termRows=adoptReadback(rebuiltTerms.rows);
  sortRows=adoptReadback(rebuiltSorts.rows);
  catalogReadPages.film_search_term=rebuiltTerms.pages;
  catalogReadPages.film_search_sort=rebuiltSorts.pages;
  tableCounts.film_search_term={exported:exported.film_search_term?.rows?.length??0,loaded:rebuilt.terms.length,source:'rebuilt'};
  tableCounts.film_search_sort={exported:exported.film_search_sort?.rows?.length??0,loaded:rebuilt.sorts.length,source:'rebuilt'};
 }
 const phaseRebuild=indexMode==='rebuild'?budgetSnapshot(runBudget,{requests:shadowAdapter.requests?.length??null}):null;
 const readbackMark=process.hrtime.bigint();
 runBudget.phase='index_image';
 const imageMark=process.hrtime.bigint();
 let image;
 let imageMs=null;
 try{
  image=indexImageConsistency(catalog,termRows,sortRows);
  if(indexMode==='rebuild')assertRebuiltSrcMask(catalog,termRows);
  imageMs=msSince(imageMark);
 }catch(error){
  const d=error?.details||{};
  runBudget.indexImage={code:controlledCode(error?.code),expected:Number.isFinite(d.expected)?d.expected:null,actual:Number.isFinite(d.actual)?d.actual:null,
   expectedOnly:d.expectedOnly||null,actualOnly:d.actualOnly||null,filmsOnBothSides:Number.isFinite(d.filmsOnBothSides)?d.filmsOnBothSides:null,
   srcMaskRows:Number.isFinite(d.rows)?d.rows:null,srcMaskExpected:Number.isFinite(d.expected)?d.expected:null,srcMaskActual:Number.isFinite(d.actual)?d.actual:null};
  throw error;
 }
 const deriveCpuAt=process.cpuUsage();
 const deriveMark=process.hrtime.bigint();
 const derived=deriveClassQueries(catalog);
 const deriveCpu=process.cpuUsage(deriveCpuAt);
 const deriveDoneMark=process.hrtime.bigint();
 const session=openTraversalSession(shadowAdapter);
 runBudget.preTraversal={
  pool:session.pool,
  imageMs,
  deriveMs:Math.round(Number(deriveDoneMark-deriveMark)/1e4)/100,
  deriveCpuUserUs:deriveCpu.user,
  deriveCpuSystemUs:deriveCpu.system,
  readbackMark,
  deriveDoneMark,
  firstRequestMs:null,
  msReadbackToFirstRequest:null,
  firstRequestOrdinal:null,
 };
 const traversalDb=traversalDbFromW2Adapter(session.adapter,runBudget);
 const traversalEnv={...env,DB:traversalDb};
 const deps={
  authority:async()=>(await import('../src/film-person-authority.js')).readAuthority(traversalEnv),
  identity:async()=>({verdict:'absent',reason:'no_such_id',http:404}),
  displayTitles:(ids)=>model.displayTitles(traversalEnv,ids),
  now:()=>Date.now(),
 };

 const classResults=[];
 try{
 for(const klass of QUERY_CLASSES){
  assertNotStopped(runBudget);
  const before=budgetSnapshot(runBudget,{requests:shadowAdapter.requests?.length??null});
  runBudget.phase='traversal';runBudget.currentClass=klass.id;runBudget.currentPage=null;
  runBudget.classStartedAt=Date.now();runBudget.firstPageMs=null;
  let raw;
  try{
   raw=await runClass(traversalEnv,klass,derived,{deps,options,budget:runBudget,catalog});
  }catch(error){
   const reason=controlledCode(readerReasonOf(error));
   if(runBudget.stopContext){
    if(runBudget.stopContext.readerReason==null)runBudget.stopContext.readerReason=reason;
   }else{
    captureStopContext(runBudget,{kind:'class_failure',errorCode:error?.code,readerReason:reason});
   }
   throw error;
  }
  const after=budgetSnapshot(runBudget,{requests:shadowAdapter.requests?.length??null});
  const result={...raw,provider:budgetDelta(before,after)};
  classResults.push(result);
  (runBudget.completedClasses||=[]).push({...sanitizeClassEvidence(result),ms:Date.now()-runBudget.classStartedAt,firstPageMs:runBudget.firstPageMs});
 }
 assertNotStopped(runBudget);
 assertWithinCaps(runBudget,{label:'lifecycle'});
 const phaseDone=budgetSnapshot(runBudget,{requests:shadowAdapter.requests?.length??null});

 dropShadowGuard({
  described:{uuid:expectedShadow.uuid,name:expectedShadow.name},
  expectedUuid:expectedShadow.uuid,
  expectedName:expectedShadow.name,
  productionUuid:production.uuid,
 });
 let dropDenied=false;
 try{dropShadowGuard({described:{uuid:production.uuid,name:production.name},expectedUuid:expectedShadow.uuid,expectedName:expectedShadow.name,productionUuid:production.uuid});}
 catch(error){if(error.code==='drop_production')dropDenied=true;}
 if(!dropDenied)throw new R2HarnessError('prove_drop','production drop was not refused');

 return {
  ok:true,
  classesDigest:CLASSES_DIGEST,
  schemaPin,
  expectedShadow:{uuid:expectedShadow.uuid,name:expectedShadow.name},
  exportPages:Object.fromEntries(Object.entries(exported).map(([id,pack])=>[id,pack.pages])),
  tableCounts,
  catalogReadPages,
  loadAccounting:loadAccounting.length,
  loadPace:pacer?{...loadPace,...pacer.stats}:null,
  consistency:counts,
  indexImage:image,
  indexMode,
  writerIntegrity,
  ownerMarker:{mode:ownerAuth.mode,generation:ownerAuth.generation,writes:ownerAuth.writes},
  // Sanitized per-class evidence: parity + reader work + provider deltas (no titles/raw q/ids).
  classes:classResults.map(sanitizeClassEvidence),
  phases:{
   export:phaseExport,
   load:budgetDelta(phaseExport,phaseLoad),
   catalog:budgetDelta(phaseLoad,phaseCatalog),
   titles:phaseBeforeRebuild?budgetDelta(phaseCatalog,phaseBeforeRebuild):null,
   indexRebuild:phaseRebuild?{
    ...budgetDelta(phaseBeforeRebuild,phaseRebuild),
    loadStatements:phaseRebuild.loadStatements-phaseBeforeRebuild.loadStatements,
    loadRowsWritten:phaseRebuild.loadRowsWritten-phaseBeforeRebuild.loadRowsWritten,
    msWall:phaseRebuild.msWall-phaseBeforeRebuild.msWall,
   }:null,
   traversal:budgetDelta(phaseRebuild||phaseCatalog,phaseDone),
  },
  preTraversal:publicPreTraversal(runBudget.preTraversal),
  budget:{
   pagesTotal:runBudget.pagesTotal,
   rowsReadProvider:runBudget.rowsReadProvider,
   providerDuration:runBudget.providerDuration,
   exportRowsRead:runBudget.exportRowsRead,
   exportMs:runBudget.exportMs,
   loadStatements:runBudget.loadStatements,
   loadBytes:runBudget.loadBytes,
   loadRowsWritten:runBudget.loadRowsWritten,
   msWall:Date.now()-runBudget.startedAt,
   stop:runBudget.stop?runBudget.stop.code:null,
  },
 };
 }finally{
  await session.close();
 }
}

export async function runShadowLifecycle(args={}){
 const runBudget=args.budget||createBudget();
 try{
  return await runShadowLifecycleBody({...args,budget:runBudget});
 }catch(error){
  captureStopContext(runBudget,{kind:'phase_failure',errorCode:error?.code,readerReason:readerReasonOf(error)});
  throw error;
 }
}

// Offline sqlite schema-pin rehearsal wrapping metered adapters into runShadowLifecycle.
export async function runOfflineLifecycle({
 sourceDb,
 shadowDb,
 sourceUuid=PRODUCTION_TARGET.uuid,
 shadowUuid='11111111-2222-4333-8444-555555555555',
 pageRows=2,
 budget=null,
 ReadModel=null,
 indexMode='captured',
 wrapShadow=null,
}={}){
 if(!sourceDb||!shadowDb)throw new R2HarnessError('configuration','runOfflineLifecycle requires sourceDb and shadowDb stand-ins');
 // Keyset regression: page-2 SQL for filtered owner_review_entry must AND, not double WHERE.
 const ore=EXPORT_TABLES.find(t=>t.id==='owner_review_entry_film');
 const page2=renderKeyset(ore,['film','k1'],pageRows);
 if(/\bWHERE\b.*\bWHERE\b/i.test(page2))throw new R2HarnessError('keyset_where','owner_review_entry page-2 must not emit a second WHERE');
 if(!/\bAND\b/i.test(page2))throw new R2HarnessError('keyset_and','owner_review_entry page-2 must AND the keyset clause');

 const prod=createMeteredSqliteAdapter(sourceDb,{databaseId:sourceUuid,name:PRODUCTION_TARGET.name,readOnly:true});
 const shadow=createMeteredSqliteAdapter(shadowDb,{databaseId:shadowUuid,name:SHADOW_NAME,readOnly:false});
 return runShadowLifecycle({
  prodAdapter:prod,
  shadowAdapter:wrapShadow?wrapShadow(shadow):shadow,
  expectedShadow:{uuid:shadowUuid,name:SHADOW_NAME},
  pageRows,
  budget,
  ReadModel,
  requireMultiPage:true,
  options:DEFAULT_OPTIONS,
  indexMode,
 });
}

// Offline mocked lifecycle proof — no network. Used by `prove` CLI and tests.
export async function proveOffline({fetchImpl:fetchOverride,lifecycle=null}={}){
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
   return json({success:true,result:[{success:true,results:[{version:SCHEMA_PIN}],meta:{rows_read:1,rows_written:0,duration:2}}]});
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
 const travBudget=createBudget({...R2_CAPS,rowsReadProviderTotal:5});
 let sends=0;
 const db=createReadOnlyTraversalDb({
  budget:travBudget,
  async sendQuery(){
   sends+=1;
   // First response overruns the shared rows cap; sticky STOP must refuse the queued sibling before send.
   return {results:[{a:1},{b:2},{c:3}],meta:{rows_read:6,rows_written:0,duration:1}};
  },
 });
 const settled=await Promise.allSettled([
  db.prepare('SELECT 1').bind().all(),
  db.prepare('SELECT 2').bind().all(),
 ]);
 if(sends!==1)throw new R2HarnessError('prove_sticky_send','expected exactly one provider send under sticky STOP',{sends});
 if(!travBudget.stop)throw new R2HarnessError('prove_sticky_latch','budget.stop was not latched');
 if(!settled.every(item=>item.status==='rejected'))throw new R2HarnessError('prove_sticky_reject','both concurrent reads must reject after STOP');
 // Latched budget must refuse further work even when a collaborator would swallow errors.
 let latchedAgain=false;
 try{await db.prepare('SELECT 3').bind().all();}
 catch(error){if(error===travBudget.stop||error?.code===travBudget.stop?.code)latchedAgain=true;}
 if(!latchedAgain)throw new R2HarnessError('prove_sticky_followup','follow-up request after STOP must refuse before send');
 let writeDenied=false;
 try{createReadOnlyTraversalDb({budget:createBudget(),async sendQuery(){return {results:[],meta:{rows_read:0,rows_written:0,duration:1}};}}).prepare('DELETE FROM film');}
 catch(error){writeDenied=/read-only SELECT/.test(String(error.message));}
 if(!writeDenied)throw new R2HarnessError('prove_write','traversal write was not refused');

 const life=lifecycle||null;
 return {ok:true,calls:calls.length,classesDigest:CLASSES_DIGEST,stickyStop:{sends,code:travBudget.stop.code},lifecycle:life};
}

function json(payload,status=200){return {ok:status>=200&&status<300,status,json:async()=>payload};}

const OPEN_AUTHORITY=[
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1",
 "UPDATE film_person_baseline SET state='verified' WHERE id=1",
 "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1",
 "UPDATE film_person_authority SET mode='d1',cutover='open',generation=2 WHERE id=1",
 // Non-default owner marker (generation 7, writes held) — empty/default would silently change resolver revocation behaviour.
 "UPDATE owner_review_authority SET mode='d1',generation=7,mirror_generation=7,writes='held' WHERE id=1",
].join(';\n')+';';

// Seed a schema-pin source catalog for the offline lifecycle rehearsal (multipage export, external-id key collisions, index image).
export function seedR2LifecycleSource(execSql,{t='2026-12-12T00:00:00.000Z'}={}){
 execSql(OPEN_AUTHORITY);
 const films=[];
 for(let i=0;i<40;i+=1)films.push({id:'film:n'+String(i).padStart(2,'0'),title:`Night number ${i}`,watch:i%10===0});
 films.push({id:'film:rare',title:'Zephyrine rare'});
 films.push({id:'film:fog',title:'Fog'});
 films.push({id:'film:fogcity',title:'Fog City'});
 films.push({id:'film:prefixy',title:'Prefixy Unique'});
 for(let i=0;i<12;i+=1)films.push({id:'film:mid'+String(i).padStart(2,'0'),title:`Alpha xqzmid${i} omega`});
 films.push({id:'film:raregram',title:'Beta qzzunique gamma'});
 films.push({id:'film:short',title:'Ax By Cd'});
 films.push({id:'film:ab',title:'Onlyexact'});
 // External-id key collision on (scheme,value) across films (untrusted) — proves PK keyset includes film_id.
 let script='';
 for(const film of films){
  script+=`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('${film.id}',1,NULL,'${t}');\n`;
  script+=`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES ('${film.id}',1,2000,100,NULL,NULL,NULL,'["Drama"]',NULL,'{}',NULL,NULL,'${t}');\n`;
  if(film.watch)script+=`INSERT INTO watchlist_film (film_id,updated_at) VALUES ('${film.id}','${t}');\n`;
  script+=`INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${film.id}','tmdb','${film.title.replace(/'/g,"''")}','v1','null','req-${film.id}','${t}','${t}');\n`;
  script+=`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES ('${film.id}','localization','provisional','tmdb','v1',NULL,'${film.title.replace(/'/g,"''")}',NULL,0,'none','${t}');\n`;
  const rows=Index.buildFilmSearchRows({filmId:film.id,displayTitle:film.title,originalTitle:null,aliases:[]});
  for(const statement of Index.planFilmSearchReplace(rows)){
   let i=0;
   script+=statement.sql.replace(/\?/g,()=>{
    const value=statement.params[i++];
    if(value==null)return 'NULL';
    if(typeof value==='number')return String(value);
    return "'"+String(value).replace(/'/g,"''")+"'";
   })+';\n';
  }
 }
 script+=`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:fog','dup','same',0,0,NULL);\n`;
 script+=`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:ab','dup','same',0,0,NULL);\n`;
 // Owner entries keep the same resolved title as the index image (coherent capture); marker itself is non-default.
 script+=`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','k1','{"localization":{"status":"reviewed","value":"Fog","provenance":{"authority":"owner"},"updatedAt":"${t}"}}','film:fog','verified',7);\n`;
 script+=`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','k2','{"localization":{"status":"reviewed","value":"Ax By Cd","provenance":{"authority":"owner"},"updatedAt":"${t}"}}','film:short','verified',7);\n`;
 execSql(script);
 return films;
}

export async function proveWithLifecycle(){
 const {migrated}=await import('../tests/prediction-d1-flow-lib.mjs');
 const {sqliteSync}=await import('../tests/sqlite-session.mjs');
 const {d1Standin}=await import('../tests/d1-standin.mjs');
 const exec=(file,text)=>{
  const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
  if(r.status!==0)throw new Error(r.stderr);
 };
 const sourceFile=migrated(SCHEMA_PIN);
 seedR2LifecycleSource((text)=>exec(sourceFile,text));
 const shadowFile=migrated(SCHEMA_PIN);
 // Fresh shadow: migration-seeded singletons only; identity fencing before load.
 const sourceDb=d1Standin(sourceFile);
 const shadowDb=d1Standin(shadowFile);
 const adapterProof=await proveOffline();
 const lifecycle=await runOfflineLifecycle({sourceDb,shadowDb,pageRows:2});
 return {...adapterProof,lifecycle};
}

function main(argv){
 const [command]=argv;
 if(command==='classes'){console.log(JSON.stringify(emitClasses(),null,1));return 0;}
 if(command==='plan'){console.log(JSON.stringify(emitPlan(),null,1));return 0;}
 if(command==='run'){console.log(JSON.stringify(emitOperatorRun(),null,1));return 0;}
 if(command==='schema-dry-run'){
  return schemaDryRun().then(result=>{console.log(JSON.stringify(result,null,1));return result.ok?0:1;},error=>{console.error(error?.code||error?.message||'schema-dry-run failed');return 1;});
 }
 if(command==='prove'){
  return proveWithLifecycle().then(result=>{console.log(JSON.stringify(result,null,1));return 0;},error=>{
   console.error(error);
   return 1;
  });
 }
 console.error('usage: classes | plan | run | prove | schema-dry-run');
 return 2;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const code=main(process.argv.slice(2));
 if(code&&typeof code.then==='function')code.then(v=>{process.exitCode=v;});
 else process.exitCode=code;
}
