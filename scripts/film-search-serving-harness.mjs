// AIR-934 Operation B: one bounded serving measurement of the live search reader.
// Offline commands never open a socket. `run` refuses until --confirm-go.
// It does not export, rebuild, shadow or replay R2.
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {searchFilms} from '../src/film-search-reader.js';
import {createW2Adapter} from './film-search-w2-adapter.mjs';
import {renderSql} from './d1-adapter.mjs';
import {
 CLASSES_DIGEST,QUERY_CLASSES,R2HarnessError,classesDigest,createBudget,createReadOnlyTraversalDb,inputForClass,latchStop,
} from './film-search-r2-harness.mjs';

export const PRODUCTION_DATABASE='3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';
export const SERVING_CAPS=Object.freeze({
 rowsReadProviderTotal:50000,
 sendsTotal:400,
 msWallTotal:120000,
 msCall:10000,
 pagesPerClass:3,
 limit:25,
 workBound:200,
 setMax:500,
 pagesTotal:100000,
 exportRowsReadTotal:0,
 exportMsTotal:0,
 loadRowsWrittenTotal:0,
});
export const RANGE_SQL="SELECT term FROM film_search_term WHERE kind=? AND term>=? AND term<? ORDER BY term LIMIT 8";
export const COUNT_SQL='SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind=? AND term=? LIMIT 501)';

if(classesDigest()!==CLASSES_DIGEST)throw new Error('CLASSES_DIGEST drift');

export function shapeOf(sql){
 return String(sql).replace(/\s+/g,' ').replace(/IN\s*\((?:\?\s*,\s*)*\?\s*\)/gi,'IN (?)').trim();
}

// Exact shapes. `reader` rows are the ones searchFilms adds to work.rowsRead. Collaborators
// (authority, display titles) are accounted beside that total, not inside it.
const EXACT=new Map([
 ["SELECT name FROM sqlite_master WHERE name IN (?)",{bucket:'control',role:'reader'}],
 ["SELECT name FROM sqlite_master WHERE type='table' AND name IN ('film_person_authority','film_person_cas','film_person_baseline','canonical_revision')",{bucket:'control',role:'collaborator'}],
 ['SELECT version FROM schema_contract WHERE id=1',{bucket:'control',role:'collaborator'}],
 ["SELECT (SELECT COUNT(*) FROM film_person_authority WHERE id=1) AS marker_rows,(SELECT mode FROM film_person_authority WHERE id=1) AS mode,(SELECT cutover FROM film_person_authority WHERE id=1) AS cutover,(SELECT generation FROM film_person_authority WHERE id=1) AS generation,(SELECT COUNT(*) FROM film_person_cas WHERE id=1) AS fence_rows,(SELECT ok FROM film_person_cas WHERE id=1) AS fence_ok,(SELECT COUNT(*) FROM film_person_baseline WHERE id=1) AS baseline_rows,(SELECT state FROM film_person_baseline WHERE id=1) AS baseline_state,(SELECT reference FROM film_person_baseline WHERE id=1) AS baseline_reference",{bucket:'control',role:'collaborator'}],
 [RANGE_SQL,{bucket:'selectivity',role:'input'}],
 [COUNT_SQL,{bucket:'selectivity',role:'input'}],
 ["SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind='gram' AND term=? LIMIT ?)",{bucket:'selectivity',role:'reader'}],
 ["SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind='token' AND term>=? AND term<? LIMIT ?)",{bucket:'selectivity',role:'reader'}],
 ['SELECT COUNT(*) AS n FROM (SELECT 1 FROM watchlist_film LIMIT ?)',{bucket:'selectivity',role:'reader'}],
 ["SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term=? ORDER BY film_id,name_id LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'exact'}],
 ["SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term=? AND (film_id,name_id)>(?,?) ORDER BY film_id,name_id LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'exact'}],
 ["SELECT term,film_id,name_id FROM film_search_term WHERE kind='name' AND term>? AND term<? ORDER BY term,film_id,name_id LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'prefix'}],
 ["SELECT term,film_id,name_id FROM film_search_term WHERE kind='name' AND term>? AND term<? AND (term,film_id,name_id)>(?,?,?) ORDER BY term,film_id,name_id LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'prefix'}],
 ["SELECT film_id,name_id FROM film_search_term WHERE kind='gram' AND term=? ORDER BY film_id,name_id LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'gram'}],
 ["SELECT film_id,name_id FROM film_search_term WHERE kind='gram' AND term=? AND (film_id,name_id)>(?,?) ORDER BY film_id,name_id LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'gram'}],
 ["SELECT term,film_id,name_id FROM film_search_term WHERE kind='token' AND term>=? AND term<? ORDER BY term,film_id,name_id LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'token'}],
 ["SELECT term,film_id,name_id FROM film_search_term WHERE kind='token' AND term>=? AND term<? AND (term,film_id,name_id)>(?,?,?) ORDER BY term,film_id,name_id LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'token'}],
 ['SELECT sort_key,film_id FROM film_search_sort WHERE unnamed=0 ORDER BY sort_key,film_id LIMIT ?',{bucket:'driver-returned',role:'reader',witness:'walk'}],
 ['SELECT sort_key,film_id FROM film_search_sort WHERE unnamed=0 AND (sort_key,film_id)>(?,?) ORDER BY sort_key,film_id LIMIT ?',{bucket:'driver-returned',role:'reader',witness:'walk'}],
 ["SELECT film_id FROM film_search_sort WHERE unnamed=1 AND sort_key='' ORDER BY film_id LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'walk'}],
 ["SELECT film_id FROM film_search_term WHERE kind='gram' AND term=? LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'set'}],
 ["SELECT film_id FROM film_search_term WHERE kind='token' AND term>=? AND term<? LIMIT ?",{bucket:'driver-returned',role:'reader',witness:'set'}],
 ['SELECT film_id FROM watchlist_film LIMIT ?',{bucket:'driver-returned',role:'reader',witness:'set'}],
 ["SELECT film_id,name_id,term,src_mask FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id IN (?) AND kind='name' ORDER BY film_id,name_id",{bucket:'probe',role:'reader'}],
 ['SELECT film_id,sort_key,unnamed FROM film_search_sort WHERE film_id IN (?)',{bucket:'probe',role:'reader'}],
 ['SELECT film_id,year,runtime,genres_json FROM film_metadata WHERE film_id IN (?)',{bucket:'probe',role:'reader'}],
 ["SELECT DISTINCT film_id FROM film_external_id WHERE scheme='letterboxd_slug' AND value=? AND film_id>? ORDER BY film_id LIMIT ?",{bucket:'probe',role:'reader'}],
 ['SELECT id,original_title FROM film WHERE id IN (?)',{bucket:'title-hydration',role:'reader'}],
 ['SELECT film_id,value FROM film_alias WHERE film_id IN (?)',{bucket:'title-hydration',role:'reader'}],
 ['SELECT film_id,year,poster FROM film_metadata WHERE film_id IN (?)',{bucket:'title-hydration',role:'reader'}],
 ['SELECT from_id FROM film_redirect WHERE from_id IN (?)',{bucket:'title-hydration',role:'reader'}],
 ['SELECT mode,generation,writes FROM owner_review_authority WHERE id=1',{bucket:'title-hydration',role:'collaborator'}],
 ["SELECT kind,source_key,identity_link,identity_state,payload_json,generation FROM owner_review_entry WHERE kind=? AND identity_state='verified' AND identity_link IN (?) ORDER BY source_key",{bucket:'title-hydration',role:'collaborator'}],
 ['SELECT from_id,to_film_id FROM film_redirect WHERE to_film_id IN (?) ORDER BY from_id LIMIT ?',{bucket:'title-hydration',role:'collaborator'}],
 ["SELECT film_id id,status,source,source_version,provenance_json,value,authority,updated_at FROM film_dimension WHERE dimension='localization' AND film_id IN (?)",{bucket:'title-hydration',role:'collaborator'}],
 ['SELECT film_id id,source,value,source_version,provenance_json,observed_at FROM film_localization_source WHERE film_id IN (?)',{bucket:'title-hydration',role:'collaborator'}],
]);
const WATCHLIST_IN='SELECT film_id FROM watchlist_film WHERE film_id IN (?)';

export function classifySql(sql,siblings=null){
 const shape=shapeOf(sql);
 if(shape===WATCHLIST_IN){
  const around=(siblings||[]).map(shapeOf);
  const hydration=around.some(item=>item.startsWith('SELECT id,original_title FROM film'));
  const probe=around.some(item=>item.includes('film_search_term_by_film')||item.startsWith('SELECT film_id,sort_key,unnamed'));
  if(hydration===probe)throw new R2HarnessError('unknown_sql','watchlist membership has no single call site',{shape});
  return {shape,bucket:hydration?'title-hydration':'probe',role:'reader'};
 }
 const found=EXACT.get(shape);
 if(!found)throw new R2HarnessError('unknown_sql','statement matches no single bucket',{shape});
 return {shape,...found};
}

export const SQL_SHAPES=[...EXACT.keys(),WATCHLIST_IN];

function bucketTotals(entries){
 const buckets={};
 for(const entry of entries){
  const row=buckets[entry.bucket]||{statements:0,rows:0,providerRows:0};
  row.statements+=1;
  row.rows+=entry.rows;
  row.providerRows+=entry.meta?.rows_read||0;
  buckets[entry.bucket]=row;
 }
 return buckets;
}

export function reconcile(entries,work){
 const reader=entries.filter(entry=>entry.role==='reader');
 const rows=reader.reduce((sum,entry)=>sum+entry.rows,0);
 if(rows!==work.rowsRead)throw new R2HarnessError('reconcile','reader rows do not match work.rowsRead',{rows,rowsRead:work.rowsRead});
 return {
  buckets:bucketTotals(entries),
  readerRows:rows,
  collaboratorRows:entries.filter(entry=>entry.role==='collaborator').reduce((sum,entry)=>sum+entry.rows,0),
  providerRows:entries.reduce((sum,entry)=>sum+(entry.meta?.rows_read||0),0),
  driverRows:work.driverRows,
  selectivityStatements:work.selectivityStatements,
  probeStatements:work.probeStatements,
  hydrationStatements:work.hydrationStatements,
  empty:work.empty===true,
  workBound:work.workBound===true,
  indexLag:work.indexLag,
 };
}

function metaOk(meta){
 const rows=meta?.rows_read,written=meta?.rows_written,duration=meta?.duration;
 return typeof rows==='number'&&typeof written==='number'&&typeof duration==='number'&&rows>=0&&written>=0&&duration>=0;
}

export function openServingDb({send,budget}){
 const entries=[];
 let siblings=null;
 const db=createReadOnlyTraversalDb({
  budget,
  async sendQuery(sql,params){
   if((budget.sends||0)>=SERVING_CAPS.sendsTotal)throw latchStop(budget,new R2HarnessError('cap_sends','send budget exhausted before the next statement'));
   if(budget.callOverrun)throw latchStop(budget,new R2HarnessError('cap_call','previous provider call exceeded 10s'));
   const found=classifySql(sql,siblings);
   budget.sends=(budget.sends||0)+1;
   budget.attempted=(budget.attempted||0)+1;
   const started=Date.now();
   let answer;
   try{answer=await send(sql,params);}
   catch(error){
    budget.rowsWritten=null;
    throw latchStop(budget,error instanceof R2HarnessError?error:new R2HarnessError('provider_dispatch',String(error?.code||error?.message||'dispatch_failed')));
   }
   const elapsed=Date.now()-started;
   if(!metaOk(answer?.meta)){
    budget.rowsWritten=null;
    throw latchStop(budget,new R2HarnessError('provider_meta_invalid','missing or invalid provider meta'));
   }
   budget.rowsWritten=(budget.rowsWritten||0)+answer.meta.rows_written;
   if(elapsed>(budget.caps.msCall??SERVING_CAPS.msCall))budget.callOverrun=true;
   entries.push({...found,rows:answer.results.length,meta:answer.meta,ms:elapsed});
   return {results:answer.results,meta:answer.meta};
  },
 });
 function after(answer){
  if(budget.callOverrun)throw latchStop(budget,new R2HarnessError('cap_call','provider call exceeded 10s'));
  return answer;
 }
 const wrapped={
  prepare(sql){
   const prepared=db.prepare(sql);
   return {bind(...params){
    const bound=prepared.bind(...params);
    return {sql:bound.sql,text:bound.text,params:bound.params,all:()=>bound.all().then(after),first:()=>bound.first().then(after),run:()=>bound.run()};
   },all(){return this.bind().all();},first(){return this.bind().first();},run(){return this.bind().run();}};
  },
  async batch(statements){
   siblings=(statements||[]).map(item=>item?.sql??item?.text??'');
   try{return after(await db.batch(statements));}
   finally{siblings=null;}
  },
 };
 return {db:wrapped,entries};
}

const WITNESS={
 exact_name:'exact',
 prefix_name:'prefix',
 substring_rare:'gram',
 substring_dense:'gram',
 short_tokens:'token',
 alphabetical_text:'text',
 browse:'walk',
 watchlist_filter:'watch',
};

function witnessed(klass,entries,body){
 const names=new Set(entries.map(entry=>entry.witness).filter(Boolean));
 const plan=body.work?.plan||null;
 if(klass.id==='browse')return plan==='walk'&&names.has('walk');
 if(klass.id==='watchlist_filter')return plan==='set:watchlist'||(plan==='walk'&&names.has('walk'));
 if(klass.id==='alphabetical_text')return plan==='walk'||String(plan||'').startsWith('set:');
 return names.has(WITNESS[klass.id]);
}

export function deriveInputs(samples){
 const names=(samples.name||[]).map(row=>({term:row.term,count:Number(row.count)||0}));
 const grams=(samples.gram||[]).map(row=>({term:row.term,count:Number(row.count)||0}));
 const tokens=(samples.token||[]).map(row=>({term:row.term,count:Number(row.count)||0}));
 const exact=names.find(row=>row.count>=1&&row.count<=500)?.term||null;
 const rare=[...grams].filter(row=>row.count>=1&&row.count<=500).sort((a,b)=>a.count-b.count)[0]?.term||null;
 const dense=grams.find(row=>row.count>=501)?.term||null;
 const short=tokens.find(row=>row.term.length<3)?.term||null;
 return {exact_name:exact,prefix_name:exact?exact.slice(0,2):null,alphabetical_text:exact?exact.slice(0,2):null,substring_rare:rare,substring_dense:dense,short_tokens:short,browse:null,watchlist_filter:null};
}

function receipt(budget,extra){
 return {
  status:extra.status,
  stop:budget.stop?{code:budget.stop.code,shape:budget.stop.details?.shape||null}:extra.stop||null,
  wallMs:Date.now()-(budget.startedAt||Date.now()),
  attempted:budget.attempted||0,
  sends:budget.sends||0,
  metadataGets:budget.metadataGets||0,
  rowsReadProvider:budget.rowsReadProvider||0,
  rowsWritten:budget.rowsWritten??null,
  classes:extra.classes||[],
  current:extra.current||null,
  buckets:bucketTotals(extra.entries||[]),
  input:bucketTotals((extra.entries||[]).filter(entry=>entry.role==='input')),
 };
}

export async function runMeasurement({send,samples=null,budget=null}){
 const active=budget||createBudget(SERVING_CAPS);
 active.sends=active.sends||0;
 active.attempted=active.attempted||0;
 if(active.rowsWritten===undefined)active.rowsWritten=0;
 const opened=openServingDb({send,budget:active});
 const classes=[];
 let current=null;
 try{
  const queries=deriveInputs(samples||await collectSamples(opened.db));
  const env=opened.db;
  for(const klass of QUERY_CLASSES){
   const q=queries[klass.id];
   if(klass.needsQ&&!q){classes.push({classId:klass.id,incomplete:true,reason:'no_sample',pages:[]});continue;}
   const input=inputForClass(klass,q);
   const pages=[];
   let cursor=null;
   for(let page=0;page<SERVING_CAPS.pagesPerClass;page+=1){
    if(page>0&&!cursor)break;
    if(klass.id!=='browse'&&page===2&&pages[1]&&pages[1].items>0)break;
    current={classId:klass.id,page};
    const before=opened.entries.length;
    const started=Date.now();
    const response=await searchFilms(env,{...input,cursor},{db:opened.db,options:{workBound:SERVING_CAPS.workBound,setMax:SERVING_CAPS.setMax}});
    const latencyMs=Date.now()-started;
    if(active.callOverrun)throw latchStop(active,new R2HarnessError('cap_call','provider call exceeded 10s'));
    if(response.http!==200)throw latchStop(active,new R2HarnessError('page_http','page refused',{http:response.http}));
    const pageEntries=opened.entries.slice(before);
    const account=reconcile(pageEntries,response.body.work);
    const observed=page===0&&witnessed(klass,pageEntries,response.body);
    pages.push({plan:response.body.work.plan,items:(response.body.items||[]).length,next:Boolean(response.body.next),latencyMs,observed,witnesses:[...new Set(pageEntries.map(entry=>entry.witness).filter(Boolean))],account});
    cursor=response.body.next??null;
   }
   const observed=pages.some(item=>item.observed);
   classes.push({classId:klass.id,incomplete:!observed,pages});
   current=null;
  }
  const incomplete=classes.some(item=>item.incomplete);
  return receipt(active,{status:incomplete?'INCOMPLETE':'PASS',classes,entries:opened.entries});
 }catch(error){
  latchStop(active,error instanceof R2HarnessError?error:new R2HarnessError(error?.code||'stop',String(error?.message||error)));
  return receipt(active,{status:'STOP',classes,current,entries:opened.entries,stop:{code:active.stop.code}});
 }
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

const EXPECTED_PLAN={
 [RANGE_SQL]:'film_search_term',
 [COUNT_SQL]:'film_search_term',
 ["SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term=? ORDER BY film_id,name_id LIMIT ?"]:'film_search_term',
 ["SELECT film_id,name_id FROM film_search_term WHERE kind='gram' AND term=? ORDER BY film_id,name_id LIMIT ?"]:'film_search_term',
 ["SELECT term,film_id,name_id FROM film_search_term WHERE kind='token' AND term>=? AND term<? ORDER BY term,film_id,name_id LIMIT ?"]:'film_search_term',
 ['SELECT sort_key,film_id FROM film_search_sort WHERE unnamed=0 ORDER BY sort_key,film_id LIMIT ?']:'film_search_sort',
 ["SELECT film_id,name_id,term,src_mask FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id IN (?) AND kind='name' ORDER BY film_id,name_id"]:'film_search_term_by_film',
 ['SELECT from_id,to_film_id FROM film_redirect WHERE to_film_id IN (?) ORDER BY from_id LIMIT ?']:'film_redirect',
};

export function explainShapes(file){
 return SQL_SHAPES.map(sql=>{
  const found=classifySql(sql,sql===WATCHLIST_IN?[sql,'SELECT id,original_title FROM film WHERE id IN (?)']:null);
  const binds=Array.from({length:(sql.match(/\?/g)||[]).length},(_,index)=>index%2===0?'name':'a');
  const rendered=renderSql(sql,binds);
  const result=spawnSync('sqlite3',[file],{input:'EXPLAIN QUERY PLAN '+rendered+';',encoding:'utf8'});
  if(result.status!==0)throw new Error(result.stderr||'explain failed');
  const plan=result.stdout.trim();
  const expect=EXPECTED_PLAN[sql];
  if(expect&&!plan.includes(expect))throw new Error('plan missing '+expect+' for '+found.shape);
  return {bucket:found.bucket,role:found.role,shape:found.shape,plan,expect:expect||null};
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

async function productionRun(){
 const started=Date.now();
 const budget=createBudget(SERVING_CAPS);
 budget.startedAt=started;
 budget.sends=0;
 budget.attempted=0;
 budget.rowsWritten=0;
 budget.metadataGets=0;
 const accountId=process.env.D1_BACKFILL_ACCOUNT_ID||'';
 const apiToken=process.env.D1_BACKFILL_API_TOKEN||'';
 const databaseId=process.env.D1_BACKFILL_DATABASE_ID||PRODUCTION_DATABASE;
 try{
  if(databaseId!==PRODUCTION_DATABASE)throw new R2HarnessError('configuration','database is not the production iptv uuid');
  const adapter=createW2Adapter({readOnly:true,databaseId,timeoutMs:SERVING_CAPS.msCall,target:{accountId,apiToken}});
  budget.metadataGets=1;
  const identity=await adapter.describe();
  if(identity.uuid!==PRODUCTION_DATABASE||identity.name!=='iptv')throw new R2HarnessError('identity','provider identity is not production iptv');
  const send=async(sql,params)=>{
   const answer=await adapter.exportRead(renderSql(sql,params));
   return {results:answer.rows,meta:answer.meta};
  };
  const report=await runMeasurement({send,budget});
  return {...report,identity:'iptv'};
 }catch(error){
  latchStop(budget,error instanceof R2HarnessError?error:new R2HarnessError('stop',String(error?.message||error)));
  return {...receipt(budget,{status:'STOP',entries:[]}),identity:null};
 }
}

const command=process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)?process.argv[2]:null;
if(command==='plan')console.log(JSON.stringify(planText()));
else if(command==='prove')console.log(JSON.stringify({offline:true,digest:CLASSES_DIGEST,caps:SERVING_CAPS}));
else if(command==='run'){
 if(!process.argv.includes('--confirm-go')){
  console.error('refused: Operation B run needs --confirm-go and sends nothing without it');
  process.exit(2);
 }
 const report=await productionRun();
 console.log(JSON.stringify(report));
 if(report.status==='STOP')process.exit(1);
}
else if(command){
 console.error('usage: plan | prove | run --confirm-go');
 process.exit(2);
}
