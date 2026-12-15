// AIR-934 Operation B: one bounded serving measurement of the live search reader.
// Offline commands never open a socket. `run` is the only production entry and it
// refuses until --confirm-go. It does not export, rebuild, shadow or replay R2.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {searchFilms} from '../src/film-search-reader.js';
import {createW2Adapter} from './film-search-w2-adapter.mjs';
import {renderSql} from './d1-adapter.mjs';
import {
 CLASSES_DIGEST,QUERY_CLASSES,R2HarnessError,classesDigest,createBudget,createReadOnlyTraversalDb,inputForClass,
} from './film-search-r2-harness.mjs';

export const PRODUCTION_DATABASE='3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';
export const SERVING_CAPS=Object.freeze({
 rowsReadProviderTotal:50000,
 sendsTotal:400,
 msWallTotal:120000,
 msCall:10000,
 rowsWritten:0,
 pagesPerClass:3,
 limit:25,
 workBound:200,
 setMax:500,
 // The shared holdpoint also checks a page counter. This measurement does not use that counter as a cap.
 pagesTotal:100000,
 exportRowsReadTotal:0,
 exportMsTotal:0,
 loadRowsWrittenTotal:0,
});
export const RANGE_SQL="SELECT term FROM film_search_term WHERE kind=? AND term>=? AND term<? ORDER BY term LIMIT 8";
export const COUNT_SQL='SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind=? AND term=? LIMIT 501)';
const ROOT=path.join(path.dirname(fileURLToPath(import.meta.url)),'..');

if(classesDigest()!==CLASSES_DIGEST)throw new Error('CLASSES_DIGEST drift');

export function shapeOf(sql){
 return String(sql).replace(/\s+/g,' ').replace(/IN\s*\((?:\?\s*,\s*)*\?\s*\)/gi,'IN (?)').trim();
}

// One text, one bucket. A shared watchlist membership text is probe: counting it again as hydration would double the logical total.
const RULES=[
 [/sqlite_master|schema_contract|film_person_authority|film_person_cas|film_person_baseline/i,'control'],
 [/SELECT COUNT\(\*\) AS n FROM \(SELECT 1 FROM (film_search_term|watchlist_film)/i,'selectivity'],
 [/SELECT term FROM film_search_term WHERE kind=\?/i,'selectivity'],
 [/SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term=\?/i,'driver-returned'],
 [/SELECT term,film_id,name_id FROM film_search_term WHERE kind='name' AND term>\?/i,'driver-returned'],
 [/SELECT film_id,name_id FROM film_search_term WHERE kind='gram'/i,'driver-returned'],
 [/SELECT term,film_id,name_id FROM film_search_term WHERE kind='token'/i,'driver-returned'],
 [/SELECT sort_key,film_id FROM film_search_sort/i,'driver-returned'],
 [/SELECT film_id FROM film_search_sort WHERE unnamed=1/i,'driver-returned'],
 [/SELECT film_id FROM film_search_term WHERE kind='(gram|token)'/i,'driver-returned'],
 [/SELECT film_id FROM watchlist_film LIMIT/i,'driver-returned'],
 [/film_search_term INDEXED BY film_search_term_by_film|film_search_sort WHERE film_id IN|watchlist_film WHERE film_id IN|film_metadata WHERE film_id IN \(\?\)|letterboxd_slug/i,'probe'],
 [/FROM film WHERE id IN|FROM film_alias|year,poster FROM film_metadata|FROM film_redirect WHERE from_id IN|owner_review_|film_dimension|film_localization|canonical_revision/i,'title-hydration'],
];

export function classifySql(sql){
 const shape=shapeOf(sql);
 const hits=RULES.filter(([pattern])=>pattern.test(shape));
 if(hits.length!==1){
  const error=new R2HarnessError('unknown_sql','statement matches no single bucket',{shape,buckets:hits.map(hit=>hit[1])});
  throw error;
 }
 return {shape,bucket:hits[0][1]};
}

export function reconcile(entries,work){
 const buckets={control:0,selectivity:0,probe:0,'driver-returned':0,'title-hydration':0};
 let logical=0;
 for(const entry of entries){
  if(!buckets.hasOwnProperty(entry.bucket))throw new R2HarnessError('unknown_sql','unbucketed statement');
  buckets[entry.bucket]+=1;
  logical+=entry.rows;
 }
 const inside=entries.filter(entry=>entry.insideReader);
 const insideRows=inside.reduce((sum,entry)=>sum+entry.rows,0);
 if(insideRows!==work.rowsRead){
  throw new R2HarnessError('reconcile','logical rows do not match work.rowsRead',{insideRows,rowsRead:work.rowsRead,buckets});
 }
 return {buckets,statements:entries.length,logical,provider:entries.reduce((sum,entry)=>sum+entry.meta.rows_read,0),driverRows:work.driverRows};
}

export function openServingDb({send,budget}){
 const readerEntries=[];
 let inside=false;
 const db=createReadOnlyTraversalDb({
  budget,
  accounting:null,
  async sendQuery(sql,params){
   if(budget.sends>=SERVING_CAPS.sendsTotal)throw new R2HarnessError('cap_sends','send budget exhausted before the next statement',{sends:budget.sends});
   if(budget.callOverrun)throw new R2HarnessError('cap_call','previous provider call exceeded 10s');
   const found=classifySql(sql);
   const started=Date.now();
   const answer=await send(sql,params);
   if(Date.now()-started>SERVING_CAPS.msCall)budget.callOverrun=true;
   if(!answer?.meta)throw new R2HarnessError('provider_meta_invalid','missing provider meta');
   budget.sends+=1;
   const entry={...found,params,rows:answer.results.length,meta:answer.meta,insideReader:inside};
   readerEntries.push(entry);
   return {results:answer.results,meta:answer.meta};
  },
 });
 return {db,entries:readerEntries,mark(next){inside=next;}};
}

export function deriveInputs(samples){
 const names=(samples.name||[]).map(row=>({term:row.term,count:Number(row.count)||0}));
 const grams=(samples.gram||[]).map(row=>({term:row.term,count:Number(row.count)||0}));
 const tokens=(samples.token||[]).map(row=>({term:row.term,count:Number(row.count)||0}));
 const exact=names.find(row=>row.count>=1&&row.count<=500)?.term||null;
 const rare=[...grams].filter(row=>row.count>=1&&row.count<=500).sort((a,b)=>a.count-b.count)[0]?.term||null;
 const dense=grams.find(row=>row.count>=501)?.term||null;
 const short=tokens.find(row=>row.term.length<3)?.term||null;
 return {
  exact_name:exact,
  prefix_name:exact?exact.slice(0,2):null,
  alphabetical_text:exact?exact.slice(0,2):null,
  substring_rare:rare,
  substring_dense:dense,
  short_tokens:short,
  browse:null,
  watchlist_filter:null,
 };
}

const PLAN={
 exact_name:body=>body.work?.plan==='relevance',
 prefix_name:body=>body.work?.plan==='relevance',
 alphabetical_text:body=>body.work?.plan==='walk'||String(body.work?.plan||'').startsWith('set:'),
 substring_rare:body=>body.work?.plan==='relevance',
 substring_dense:body=>body.work?.plan==='relevance',
 short_tokens:body=>body.work?.plan==='relevance',
 browse:body=>body.work?.plan==='walk',
 watchlist_filter:body=>body.work?.plan==='walk'||body.work?.plan==='set:watchlist',
};

export async function runMeasurement({send,samples=null}){
 const budget=createBudget(SERVING_CAPS);
 budget.sends=0;
 const opened=openServingDb({send,budget});
 const queries=deriveInputs(samples||await collectSamples(opened.db));
 const env=opened.db;
 const classes=[];
 for(const klass of QUERY_CLASSES){
  const q=queries[klass.id];
  if(klass.needsQ&&!q){classes.push({classId:klass.id,incomplete:true,pages:[]});continue;}
  const input=inputForClass(klass,q);
  const pages=[];
  let cursor=null;
  for(let page=0;page<SERVING_CAPS.pagesPerClass;page+=1){
   if(page>0&&!cursor)break;
   if(klass.id!=='browse'&&page===2&&pages[1]?.items)break;
   const before=opened.entries.length;
   opened.mark(true);
   let response;
   try{response=await searchFilms(env,{...input,cursor},{db:opened.db,options:{workBound:SERVING_CAPS.workBound,setMax:SERVING_CAPS.setMax}});}
   finally{opened.mark(false);}
   if(response.http!==200)throw new R2HarnessError('page_http','page refused',{http:response.http,code:response.body?.error?.code||null});
   if(page===0&&!PLAN[klass.id](response.body))throw new R2HarnessError('plan','first page plan does not match the class',{classId:klass.id,plan:response.body.work?.plan||null});
   const pageEntries=opened.entries.slice(before);
   const account=reconcile(pageEntries,response.body.work);
   pages.push({plan:response.body.work.plan,items:(response.body.items||[]).length,next:Boolean(response.body.next),account});
   cursor=response.body.next??null;
  }
  classes.push({classId:klass.id,query:q,incomplete:false,pages});
 }
 const sends=opened.entries.length;
 if(sends!==budget.sends)throw new R2HarnessError('reconcile','bucket statements do not equal sends',{sends,budget:budget.sends});
 return {classes,sends,rowsReadProvider:budget.rowsReadProvider,rowsWritten:0,stopped:budget.stop?.code||null};
}

export async function collectSamples(db){
 const out={};
 for(const kind of ['name','gram','token']){
  const terms=await db.prepare(RANGE_SQL).bind(kind,'a','b').all();
  const rows=[];
  for(const term of terms.results||[]){
   const count=await db.prepare(COUNT_SQL).bind(kind,term.term).all();
   rows.push({term:term.term,count:Number(count.results?.[0]?.n)||0});
  }
  out[kind]=rows;
 }
 return out;
}

export function explainShapes(file){
 const shapes=[RANGE_SQL,COUNT_SQL,
  "SELECT name FROM sqlite_master WHERE name IN (?)",
  "SELECT version FROM schema_contract WHERE id=1",
  "SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term=? ORDER BY film_id,name_id LIMIT ?",
  "SELECT term,film_id,name_id FROM film_search_term WHERE kind='name' AND term>? AND term<? ORDER BY term,film_id,name_id LIMIT ?",
  "SELECT film_id,name_id FROM film_search_term WHERE kind='gram' AND term=? ORDER BY film_id,name_id LIMIT ?",
  "SELECT term,film_id,name_id FROM film_search_term WHERE kind='token' AND term>=? AND term<? ORDER BY term,film_id,name_id LIMIT ?",
  "SELECT sort_key,film_id FROM film_search_sort WHERE unnamed=0 ORDER BY sort_key,film_id LIMIT ?",
  "SELECT film_id FROM film_search_sort WHERE unnamed=1 AND sort_key='' ORDER BY film_id LIMIT ?",
  "SELECT film_id FROM film_search_term WHERE kind='gram' AND term=? LIMIT ?",
  "SELECT film_id FROM watchlist_film LIMIT ?",
  "SELECT film_id,name_id,term,src_mask FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id IN (?) AND kind='name'",
  "SELECT id,original_title FROM film WHERE id IN (?)",
 ];
 return shapes.map(sql=>{
  const bucket=classifySql(sql).bucket;
  const rendered=renderSql(sql,sql.includes('IN (?)')?['film:tmdb:1']:Array.from({length:(sql.match(/\?/g)||[]).length},(_,i)=>i===0?'name':'a'));
  const result=spawnSync('sqlite3',[file],{input:'EXPLAIN QUERY PLAN '+rendered+';',encoding:'utf8'});
  if(result.status!==0)throw new Error(result.stderr||'explain failed');
  return {bucket,shape:shapeOf(sql),plan:result.stdout.trim()};
 });
}

export function planText(){
 return {
  notAGo:true,
  digest:CLASSES_DIGEST,
  classes:QUERY_CLASSES.map(item=>item.id),
  database:{name:'iptv',uuid:PRODUCTION_DATABASE},
  caps:SERVING_CAPS,
  command:'node scripts/film-search-serving-harness.mjs run --confirm-go',
  refuses:['runShadowLifecycle','exportAll','runClass','drainSearch','traversalDbFromW2Adapter'],
 };
}

async function productionSend(){
 const accountId=process.env.D1_BACKFILL_ACCOUNT_ID||'';
 const apiToken=process.env.D1_BACKFILL_API_TOKEN||'';
 const databaseId=process.env.D1_BACKFILL_DATABASE_ID||PRODUCTION_DATABASE;
 if(databaseId!==PRODUCTION_DATABASE)throw new R2HarnessError('configuration','database is not the production iptv uuid');
 const adapter=createW2Adapter({readOnly:true,databaseId,timeoutMs:SERVING_CAPS.msCall,target:{accountId,apiToken}});
 const identity=await adapter.describe();
 if(identity.uuid!==PRODUCTION_DATABASE||identity.name!=='iptv')throw new R2HarnessError('identity','provider identity is not production iptv');
 return async(sql,params)=>{
  const rendered=renderSql(sql,params);
  const answer=await adapter.exportRead(rendered);
  return {results:answer.rows,meta:answer.meta};
 };
}

const command=process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)?process.argv[2]:null;
if(command==='plan')console.log(JSON.stringify(planText()));
else if(command==='prove')console.log(JSON.stringify({offline:true,digest:CLASSES_DIGEST,caps:SERVING_CAPS}));
else if(command==='run'){
 if(!process.argv.includes('--confirm-go')){
  console.error('refused: Operation B run needs --confirm-go and sends nothing without it');
  process.exit(2);
 }
 const report=await runMeasurement({send:await productionSend()});
 console.log(JSON.stringify({...report,identity:'iptv',rowsWritten:0}));
}
else if(command){
 console.error('usage: plan | prove | run --confirm-go');
 process.exit(2);
}
