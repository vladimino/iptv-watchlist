// AIR-920 (ADR 0245 node P17d). Computed diagnostics for the ordinary queue readers: queue status, the footer and monitor queue slices, prediction overview / pending page / per-film queue facts, admin health and limb, and the hot-parity classification. In the Worker bundle through P17e, which wires the global. Where `PredictionComputedDiagnostics` is undefined the callers keep today's legacy reads.
//
// ONE AUTHORITY PER OPERATION. `operation({legacy, filmId})` reads the route and token, runs exactly one branch, and reads the route again. A moved, re-tokened, unreadable or invalid route throws `ComputedDiagnosticsError` (`route_moved` / `route_unreadable` / `route_branch_unavailable`) and returns nothing. The legacy branch is taken only when the pinned route IS `legacy`. The `film_id` branch never calls the legacy read and never decodes `enrichment/prediction-queue.json` or its R2 mirror.
//
// Facts come from the injected P5 planner (`diagnostics`, `inspect`, `page`) and from indexed counts over `film_prediction_retry` (ADR 0152: those diagnostics are counts over failure rows, never a second readiness predicate and never a stored queue). Exact public counts (`hotRemaining`, `coldRemaining`, `pendingCount`, `eligibleNow`) are `missing + provenRefresh` only when that lane's `unclassified` is 0; otherwise they are null and the proven part, the unclassified frontier and the age bound live on `frontier`. Cumulative counters, `refreshedAt`, `lastBatch` and `lastCheckAt` are null on the status document: nothing is persisted here. `healthOverlay` copies an injected run clock when the caller already holds one and does not invent a clock from waiting age. `prediction_hot_parity` on this route is a typed legacy-only cutover classification and reads no queue.
import {notRemoved,removalAware} from './film-removal-sql.js';
import {RETRY_BUDGET, CATEGORY_OF_TIER} from './film-prediction-selection.js';
import {sha256Hex} from './sha256-sync.js';

const ROUTE_LEGACY='legacy',ROUTE_FILM_ID='film_id';
const PAGE=100; // the planner's engineering page, not a stop and not a product cap
const HOT=['hot'],COLD=['watchlist','not_watched','watched'];
const KINDS=new Set(['parse_error','validation_error','storage_error']);

export class ComputedDiagnosticsError extends Error{
 constructor(code,detail){super(code+(detail?': '+detail:''));this.name='ComputedDiagnosticsError';this.code=code;}
}

const iso=ms=>new Date(ms).toISOString();
const keyOf=row=>[row.tier,row.k2,row.k3,row.k4,row.k5,row.k6,row.k7,row.film_id];
const sameKey=(left,right)=>JSON.stringify(left)===JSON.stringify(right);

function fold(categories,names){
 let exact=0,unclassified=0,unknownAge=0,possibly=0,oldest=null,since=null,lower=false;
 for(const name of names){
  const cell=categories[name];
  if(!cell)continue;
  exact+=cell.missing+cell.provenRefresh;
  unclassified+=cell.unclassified;
  unknownAge+=cell.unknownAge;
  possibly+=cell.possibly;
  if(cell.oldestAgeMs!=null)oldest=oldest==null?cell.oldestAgeMs:Math.max(oldest,cell.oldestAgeMs);
  if(cell.oldestReadySinceMs!=null)since=since==null?cell.oldestReadySinceMs:Math.min(since,cell.oldestReadySinceMs);
  if(cell.oldestAgeIsLowerBound)lower=true;
 }
 if(unknownAge>0)lower=true;
 return {exact,unclassified,unknownAge,possibly,oldestAgeMs:oldest,oldestReadySinceMs:since,oldestAgeIsLowerBound:oldest!=null?lower:unknownAge>0};
}

function classificationOf(kind){
 if(kind==null||kind==='')return 'not_recorded';
 if(typeof kind!=='string')return 'unknown';
 return KINDS.has(kind)?kind:'unknown';
}
function stamp(value){return typeof value==='string'&&value.endsWith('Z')?value:null;}
function suppliedRun(run){
 if(!run||typeof run!=='object'||Array.isArray(run))return {lastCheckAt:null,lastBatch:null};
 const lastCheckAt=stamp(run.lastCheckAt);
 const batch=run.lastBatch&&typeof run.lastBatch==='object'&&!Array.isArray(run.lastBatch)?run.lastBatch:null;
 const finishedAt=batch?stamp(batch.finishedAt):null;
 const startedAt=batch?stamp(batch.startedAt):null;
 const stage=batch&&typeof batch.stage==='string'&&batch.stage?batch.stage:null;
 const reason=batch&&typeof batch.reason==='string'&&batch.reason?batch.reason:null;
 const lastBatch=finishedAt||startedAt||stage||reason?{finishedAt,startedAt,stage,reason}:null;
 return {lastCheckAt,lastBatch};
}
function canon(value){
 if(value===null||typeof value==='boolean'||typeof value==='number'||typeof value==='string')return JSON.stringify(value);
 if(Array.isArray(value))return '['+value.map(canon).join(',')+']';
 const keys=Object.keys(value).sort();
 return '{'+keys.map(key=>JSON.stringify(key)+':'+canon(value[key])).join(',')+'}';
}
function runId(value){return typeof value==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(value)?value:null;}

function laneOf(row){
 if(!row)return 'unknown';
 return row.category==='hot'?'hot':'cold';
}
// Proven outstanding work, a frontier the verdict has not classified, or a retry row that keeps the Film out of the ready set.
function outstandingOf(row){
 if(!row)return null;
 if(row.workUnknown)return null;
 if(row.exhausted||row.inBackoff)return true;
 if(row.work==='missing'||row.work==='refresh')return true;
 if(row.recoveryDenied)return true;
 return false;
}

export function createComputedDiagnostics({db,facade,planner,context,resolveFilmId=null}={}){
 if(!db||typeof db.prepare!=='function')throw new ComputedDiagnosticsError('db_required');
 if(!facade||typeof facade.route!=='function')throw new ComputedDiagnosticsError('facade_required');
 if(!planner||typeof planner.diagnostics!=='function'||typeof planner.inspect!=='function'||typeof planner.page!=='function')throw new ComputedDiagnosticsError('planner_required');
 if(typeof context!=='function')throw new ComputedDiagnosticsError('context_required');

 async function pinned(branches){
  const first=await facade.route();
  if(!first||first.problem)throw new ComputedDiagnosticsError('route_unreadable',first?.problem||'route_unreadable');
  const branch=branches[first.route];
  if(typeof branch!=='function')throw new ComputedDiagnosticsError('route_branch_unavailable',first.route);
  const value=await branch(first);
  const second=await facade.route();
  if(!second||second.problem||second.route!==first.route||second.token!==first.token)throw new ComputedDiagnosticsError('route_moved');
  return value;
 }
 async function operation({legacy,filmId}){
  return pinned({
   [ROUTE_LEGACY]:pin=>legacy(pin),
   [ROUTE_FILM_ID]:pin=>filmId(pin),
  });
 }
 async function run(text,binds){
  const result=await removalAware(sql=>db.prepare(sql(text)).bind(...binds).all());
  if(!result||result.success===false||!Array.isArray(result.results))throw new ComputedDiagnosticsError('read_incomplete');
  return result.results;
 }
 async function active(){
  const ctx=await context();
  if(!ctx||typeof ctx!=='object')throw new ComputedDiagnosticsError('context_required');
  return ctx;
 }
 async function retryAggregate(nowMs){
  const nowIso=iso(nowMs);
  const rows=await run(`SELECT
    SUM(CASE WHEN attempts>=? THEN 1 ELSE 0 END) AS exhausted,
    SUM(CASE WHEN attempts<? AND retry_at IS NOT NULL AND retry_at>? THEN 1 ELSE 0 END) AS deferred,
    MIN(CASE WHEN attempts<? AND retry_at IS NOT NULL AND retry_at>? THEN retry_at END) AS next_retry_at
   FROM film_prediction_retry WHERE ${notRemoved('film_prediction_retry.film_id')}`,[RETRY_BUDGET,RETRY_BUDGET,nowIso,RETRY_BUDGET,nowIso]);
  const row=rows[0]||{};
  return {exhausted:Number(row.exhausted)||0,deferred:Number(row.deferred)||0,nextRetryAt:stamp(row.next_retry_at)};
 }
 async function heldCount(){
  const rows=await run("SELECT COUNT(*) AS n FROM prediction_batch_stage WHERE film_id LIKE 'film:%' AND "+notRemoved('prediction_batch_stage.film_id'),[]);
  return Number(rows[0]?.n)||0;
 }
 async function picture(caller){
  const ctx=await active();
  const diag=await planner.diagnostics(ctx,{caller});
  const hot=fold(diag.categories,HOT),cold=fold(diag.categories,COLD);
  const retry=await retryAggregate(ctx.now);
  const held=await heldCount();
  const unclassified=hot.unclassified+cold.unclassified;
  const proven=hot.exact+cold.exact;
  const eligible=unclassified===0?proven:null;
  const open=lane=>lane.unclassified===0?lane.exact:null;
  return {ctx,diag,hot,cold,retry,held,unclassified,proven,eligible,hotRemaining:open(hot),coldRemaining:open(cold),recoveryWaiting:diag.recoveryWaiting||0};
 }
 function frontierOf(pic){
  const side=lane=>({exact:lane.exact,unclassified:lane.unclassified,unknownAge:lane.unknownAge,possibly:lane.possibly,oldestReadySinceMs:lane.oldestReadySinceMs??null,oldestAgeMs:lane.oldestAgeMs,oldestAgeIsLowerBound:lane.oldestAgeIsLowerBound});
  return {hot:side(pic.hot),cold:side(pic.cold),recoveryWaiting:pic.recoveryWaiting};
 }
 function slicesOf(pic){
  const outstanding=pic.eligible===null?null:pic.eligible+pic.retry.deferred;
  return {hotPending:pic.hotRemaining,coldPending:pic.coldRemaining,outstanding,eligibleNow:pic.eligible,deferredByRetry:pic.retry.deferred,retryExhausted:pic.retry.exhausted,nextRetryAt:pic.retry.nextRetryAt};
 }
 async function status(){return statusFrom(await picture('status'));}
 async function footerFacts(){
  const pic=await picture('footerFacts');
  return {status:statusFrom(pic),slices:slicesOf(pic)};
 }
 function statusFrom(pic){
  return {
   computed:true,schemaVersion:null,hotCount:null,coldCount:null,coldWithoutPrediction:null,hotPredicted:null,
   profileVersion:pic.ctx.profileVersion??null,programmeRunId:pic.ctx.programmeRunId??null,refreshedAt:null,
   pendingCount:pic.eligible,priorityCount:pic.hotRemaining,hotRemaining:pic.hotRemaining,coldRemaining:pic.coldRemaining,
   urgentCount:null,adaptiveBatch:null,compatibility:null,fingerprintCompatibility:null,
   fingerprintSchemaVersion:pic.ctx.fingerprintSchemaVersion??null,fingerprintPromptVersion:pic.ctx.fingerprintPromptVersion??null,predictionPromptVersion:pic.ctx.predictionPromptVersion??null,
   discovery:null,metrics:null,lastBatch:null,lastCheckAt:null,observedAt:iso(pic.ctx.now),
   frontier:frontierOf(pic),recoveryWaiting:pic.recoveryWaiting,retryExhausted:pic.retry.exhausted,deferredByRetry:pic.retry.deferred,nextRetryAt:pic.retry.nextRetryAt,stagedCount:pic.held,
  };
 }
 async function counts(){
  const pic=await picture('counts');
  return {hotRemaining:pic.hotRemaining,coldRemaining:pic.coldRemaining,pendingCount:pic.eligible,eligibleNow:pic.eligible,deferredByRetry:pic.retry.deferred,retryExhausted:pic.retry.exhausted,nextRetryAt:pic.retry.nextRetryAt,recoveryWaiting:pic.recoveryWaiting,stagedCount:pic.held,frontier:frontierOf(pic),provenEligible:pic.proven,unclassified:pic.unclassified,profileVersion:pic.ctx.profileVersion??null,programmeRunId:pic.ctx.programmeRunId??null,observedAt:iso(pic.ctx.now)};
 }
 async function monitorInputs(){return monitorOf(await picture('monitorInputs'));}
 function monitorOf(pic){return {slices:slicesOf(pic),pendingCount:pic.eligible,frontier:frontierOf(pic)};}
 // ADR 0315: the ONE census of the hourly tick. `inputs` are what the Monitor judges from, `counts` the stored `queue` group of the same result.
 async function census(){
  const pic=await picture('summary');
  const lane=side=>({exact:side.exact,unclassified:side.unclassified,unknownAge:side.unknownAge,possibly:side.possibly,oldestReadySinceMs:side.oldestReadySinceMs});
  return {inputs:monitorOf(pic),computedAt:iso(pic.ctx.now),profileVersion:pic.ctx.profileVersion??null,
   counts:{hot:lane(pic.hot),cold:lane(pic.cold),deferred:pic.retry.deferred,exhausted:pic.retry.exhausted,held:pic.held,recoveryWaiting:pic.recoveryWaiting,nextRetryAt:pic.retry.nextRetryAt}};
 }
 // ADR 0315: the answers of the status readers from the stored row. No census and no selection context is read. A row that may not be served (unreadable, and for a status answer stale or of another
 // profile) keeps every count null beside its `computedAt`, never zero.
 function storedPicture(view){
  const c=view.counts,now=Date.now();
  const lane=side=>{const since=side.oldestReadySinceMs;return {...side,oldestReadySinceMs:since,oldestAgeMs:since==null?null:now-since,oldestAgeIsLowerBound:side.unknownAge>0};};
  const hot=lane(c.hot),cold=lane(c.cold),unclassified=hot.unclassified+cold.unclassified,proven=hot.exact+cold.exact,open=side=>side.unclassified===0?side.exact:null;
  return {ctx:{now:Date.parse(view.computedAt),profileVersion:view.profileVersion,programmeRunId:null},hot,cold,unclassified,proven,eligible:unclassified===0?proven:null,hotRemaining:open(hot),coldRemaining:open(cold),
   retry:{deferred:c.deferred,exhausted:c.exhausted,nextRetryAt:c.nextRetryAt},held:c.held,recoveryWaiting:c.recoveryWaiting};
 }
 const unknownSlices=()=>({hotPending:null,coldPending:null,outstanding:null,eligibleNow:null,deferredByRetry:null,retryExhausted:null,nextRetryAt:null});
 function marksOf(view){return {computedAt:view.computedAt??null,approximate:true,summary:{computedAt:view.computedAt??null,stale:view.stale??null,profileVersion:view.profileVersion??null,previousProfile:view.previousProfile??null}};}
 function summaryStatus(view,{serve}){
  const pic=serve?storedPicture(view):null;
  const base=pic?statusFrom(pic):{...statusFrom({ctx:{now:0},hot:{},cold:{},retry:{deferred:null,exhausted:null,nextRetryAt:null},eligible:null,hotRemaining:null,coldRemaining:null,held:null,recoveryWaiting:null}),frontier:null,observedAt:null};
  return {...base,profileVersion:view.profileVersion??null,observedAt:view.computedAt??null,provenEligible:pic?pic.proven:null,unclassified:pic?pic.unclassified:null,...marksOf(view)};
 }
 function summaryCounts(view,{serve}){
  const status=summaryStatus(view,{serve});
  return {hotRemaining:status.hotRemaining,coldRemaining:status.coldRemaining,pendingCount:status.pendingCount,eligibleNow:status.pendingCount,deferredByRetry:status.deferredByRetry,retryExhausted:status.retryExhausted,nextRetryAt:status.nextRetryAt,
   recoveryWaiting:status.recoveryWaiting,stagedCount:status.stagedCount,frontier:status.frontier,provenEligible:status.provenEligible,unclassified:status.unclassified,profileVersion:status.profileVersion,programmeRunId:null,observedAt:status.observedAt,...marksOf(view)};
 }
 function summarySlices(view,{serve}){return serve?slicesOf(storedPicture(view)):unknownSlices();}

 async function retryByIds(ids){
  const out=new Map();
  if(!ids.length)return out;
  const rows=await run(`SELECT film_id,attempts,retry_at,failed_at,kind,last_run_id FROM film_prediction_retry WHERE film_id IN (SELECT value FROM json_each(?))`,[JSON.stringify(ids)]);
  for(const row of rows)out.set(row.film_id,row);
  return out;
 }
 function retryPublic(row){
  if(!row)return {classification:'not_recorded',scope:null,attempts:null,failedAt:null,retryAt:null,lastRunId:null,validation:null};
  return {classification:classificationOf(row.kind),scope:null,attempts:Number.isInteger(row.attempts)?row.attempts:null,failedAt:stamp(row.failed_at),retryAt:stamp(row.retry_at),lastRunId:runId(row.last_run_id),validation:null};
 }
 function factsOf(row,retry){
  if(!row)return {found:false,lane:'unknown',eligibleNow:null,cause:'frontier_unknown',outstanding:null,work:null,workUnknown:true,category:null,retry:retryPublic(retry)};
  const lane=laneOf(row);
  if(row.exhausted||(retry&&Number.isInteger(retry.attempts)&&retry.attempts>=RETRY_BUDGET))return {found:true,lane,eligibleNow:false,cause:'prediction_retry_exhausted',outstanding:true,work:row.work,workUnknown:false,category:row.category,retry:retryPublic(retry)};
  if(row.inBackoff)return {found:true,lane,eligibleNow:false,cause:'retry_backoff',outstanding:true,work:row.work,workUnknown:false,category:row.category,retry:retryPublic(retry)};
  if(row.workUnknown)return {found:true,lane,eligibleNow:null,cause:'frontier_unknown',outstanding:null,work:row.work,workUnknown:true,category:row.category,unknownReason:row.unknownReason??null,retry:retryPublic(retry)};
  if((row.work==='missing'||row.work==='refresh')&&row.ready)return {found:true,lane,eligibleNow:true,cause:'ready',outstanding:true,work:row.work,workUnknown:false,category:row.category,retry:retryPublic(retry)};
  if(row.work==='missing'||row.work==='refresh')return {found:true,lane,eligibleNow:false,cause:row.staged?'staged':'not_ready',outstanding:true,work:row.work,workUnknown:false,category:row.category,retry:retryPublic(retry)};
  if(row.recoveryDenied)return {found:true,lane,eligibleNow:false,cause:'recovery_denied',outstanding:true,work:row.work,workUnknown:false,category:row.category,retry:retryPublic(retry)};
  return {found:true,lane:'none',eligibleNow:false,cause:'not_in_queue',outstanding:false,work:null,workUnknown:false,category:row.category,retry:retryPublic(retry)};
 }
 async function filmFacts(filmId){
  const ctx=await active();
  const rows=await planner.inspect([filmId],ctx);
  const row=rows.find(item=>item.filmId===filmId)||null;
  const retry=(await retryByIds([filmId])).get(filmId)||null;
  return {filmId,...factsOf(row,retry)};
 }

 function contextToken(ctx){
  return [ctx.profileHash??'',ctx.profileVersion??'',ctx.fingerprintSchemaVersion??'',ctx.fingerprintPromptVersion??'',ctx.predictionPromptVersion??'',ctx.programmeRunId??''].join('|');
 }
 function tupleOk(tuple){
  if(tuple==null)return true;
  if(!Array.isArray(tuple)||tuple.length!==8)return false;
  for(let i=0;i<7;i++)if(typeof tuple[i]!=='number'||!Number.isFinite(tuple[i]))return false;
  return typeof tuple[7]==='string'&&tuple[7].length>0&&tuple[7].length<=200;
 }
 function authorityBind(pin){
  if(!pin)return sha256Hex('unpinned');
  if((pin.route!==ROUTE_FILM_ID&&pin.route!==ROUTE_LEGACY)||typeof pin.token!=='string'||pin.token.length<1||pin.token.length>200)return null;
  return sha256Hex(pin.route+'\n'+pin.token);
 }
 function encodeCursor(value){return 'pd2.'+encodeURIComponent(JSON.stringify({v:3,stream:value.stream,tuple:value.tuple??null,filmId:value.filmId??null,filter:value.filter,ctx:value.ctx,auth:value.auth}));}
 function decodeCursor(cursor){
  if(typeof cursor!=='string'||!cursor.startsWith('pd2.'))return null;
  try{
   const value=JSON.parse(decodeURIComponent(cursor.slice(4)));
   if(!value||typeof value!=='object'||Array.isArray(value))return null;
   if(value.v!==3)return null;
   if(!['eligible','deferred','exhausted'].includes(value.stream))return null;
   if(!['all','eligible','deferred','exhausted'].includes(value.filter))return null;
   if(typeof value.ctx!=='string'||!value.ctx)return null;
   if(typeof value.auth!=='string'||!/^[0-9a-f]{64}$/.test(value.auth))return null;
   if(!tupleOk(value.tuple??null))return null;
   if(value.filmId!=null&&(typeof value.filmId!=='string'||value.filmId.length>200))return null;
   if(value.tuple&&value.filmId&&value.tuple[7]!==value.filmId)return null;
   return {stream:value.stream,tuple:value.tuple??null,filmId:value.filmId??null,filter:value.filter,ctx:value.ctx,auth:value.auth};
  }catch{return null;}
 }
 function itemOf(filmId,facts){
  return {filmId,lane:facts.lane,eligibleNow:facts.eligibleNow,cause:facts.cause,retryAt:facts.retry.retryAt,classification:facts.retry.classification,attempts:facts.retry.attempts,lastRunId:facts.retry.lastRunId};
 }
 async function pending(query,nowMs,pin){
  const filter=query.filter||'all';
  const limit=query.limit;
  if(query.cursor&&typeof query.cursor==='string'&&query.cursor.startsWith('pd1.'))return {atomic:false,status:'snapshot_changed',cause:'snapshot_changed',filter,items:[],nextCursor:null};
  const order=filter==='all'?['eligible','deferred','exhausted']:[filter];
  const decoded=query.cursor?decodeCursor(query.cursor):{stream:order[0],tuple:null,filmId:null,filter,ctx:null,auth:null};
  if(query.cursor&&!decoded)return {error:'"cursor" does not match this queue page.'};
  const auth=authorityBind(pin);
  // The keyset itself is a live traversal. The authority token is the pin of this operation, compared before any planner or retry read.
  if(query.cursor&&(auth==null||decoded.auth!==auth||decoded.filter!==filter))return {atomic:false,status:'snapshot_changed',cause:'snapshot_changed',filter,items:[],nextCursor:null};
  const ctx=await active();
  const token=contextToken(ctx);
  if(query.cursor&&decoded.ctx!==token)return {atomic:false,status:'snapshot_changed',cause:'snapshot_changed',filter,items:[],nextCursor:null};
  if(!order.includes(decoded.stream))return {atomic:false,status:'snapshot_changed',cause:'snapshot_changed',filter,items:[],nextCursor:null};
  const items=[];
  let stream=decoded.stream,tuple=decoded.tuple,filmAfter=decoded.filmId;
  const nextStream=()=>order[order.indexOf(stream)+1]||null;
  while(items.length<limit&&stream){
   if(stream==='eligible'){
    const rows=await planner.page(ctx,'ordinary',tuple,PAGE);
    if(!rows.length){stream=nextStream();tuple=null;filmAfter=null;continue;}
    const ids=rows.map(row=>row.film_id);
    const inspected=new Map((await planner.inspect(ids,ctx)).map(row=>[row.filmId,row]));
    const retries=await retryByIds(ids);
    let resume=tuple;
    for(const row of rows){
     const key=keyOf(row);
     const info=inspected.get(row.film_id);
     const facts=factsOf(info,retries.get(row.film_id)||null);
     const include=filter==='eligible'?facts.eligibleNow===true:(facts.eligibleNow===true||facts.cause==='frontier_unknown');
     if(!include){resume=key;continue;}
     if(items.length>=limit)return {atomic:false,status:'recorded',filter,items,nextCursor:encodeCursor({stream,tuple:resume,filter,ctx:token,auth})};
     items.push(itemOf(row.film_id,facts));
     resume=key;
    }
    if(sameKey(resume,tuple))throw new ComputedDiagnosticsError('read_incomplete','eligible page did not advance');
    tuple=resume;
     if(items.length>=limit){
     if(rows.length<PAGE){const following=nextStream();return {atomic:false,status:'recorded',filter,items,nextCursor:following?encodeCursor({stream:following,tuple:null,filmId:null,filter,ctx:token,auth}):null};}
     return {atomic:false,status:'recorded',filter,items,nextCursor:encodeCursor({stream,tuple,filter,ctx:token,auth})};
    }
    if(rows.length<PAGE){stream=nextStream();tuple=null;filmAfter=null;}
    continue;
   }
   const nowIso=iso(ctx.now??nowMs);
   const where=stream==='exhausted'?'attempts>=?':'attempts<? AND retry_at IS NOT NULL AND retry_at>?';
   const binds=stream==='exhausted'?[RETRY_BUDGET]:[RETRY_BUDGET,nowIso];
   const rows=await run(`SELECT film_id,attempts,retry_at,failed_at,kind,last_run_id FROM film_prediction_retry WHERE ${where} AND ${notRemoved('film_prediction_retry.film_id')} AND (? IS NULL OR film_id>?) ORDER BY film_id LIMIT ?`,[...binds,filmAfter,filmAfter,PAGE]);
   if(!rows.length){stream=nextStream();tuple=null;filmAfter=null;continue;}
   const inspected=new Map((await planner.inspect(rows.map(row=>row.film_id),ctx)).map(row=>[row.filmId,row]));
   let resumeId=filmAfter;
   for(const row of rows){
    const info=inspected.get(row.film_id)||null;
    const base=factsOf(info,row);
    const facts=stream==='exhausted'?{...base,lane:info?laneOf(info):'unknown',eligibleNow:false,cause:'prediction_retry_exhausted',outstanding:true}:{...base,lane:info?laneOf(info):'unknown',eligibleNow:false,cause:'retry_backoff',outstanding:true};
    if(items.length>=limit)return {atomic:false,status:'recorded',filter,items,nextCursor:encodeCursor({stream,filmId:resumeId,filter,ctx:token,auth})};
    items.push(itemOf(row.film_id,facts));
    resumeId=row.film_id;
   }
   if(resumeId===filmAfter)throw new ComputedDiagnosticsError('read_incomplete','retry page did not advance');
   filmAfter=resumeId;
   if(items.length>=limit){
    if(rows.length<PAGE){const following=nextStream();return {atomic:false,status:'recorded',filter,items,nextCursor:following?encodeCursor({stream:following,tuple:null,filmId:null,filter,ctx:token,auth}):null};}
    return {atomic:false,status:'recorded',filter,items,nextCursor:encodeCursor({stream,filmId:filmAfter,filter,ctx:token,auth})};
   }
   if(rows.length<PAGE){stream=nextStream();tuple=null;filmAfter=null;}
  }
  return {atomic:false,status:'recorded',filter,items,nextCursor:null};
 }

 const filmIdOf=answer=>{
  if(typeof answer==='string')return answer.startsWith('film:')?answer:null;
  if(answer&&answer.state==='ok'&&typeof answer.filmId==='string'&&answer.filmId.startsWith('film:'))return answer.filmId;
  return null;
 };
 async function identityOf(storedId){
  if(typeof resolveFilmId==='function')return filmIdOf(await resolveFilmId(storedId));
  return typeof storedId==='string'&&storedId.startsWith('film:')?storedId:null;
 }
 // The records of one overlay resolved together when the resolver offers its set form (`resolveFilmId.many`): the same answer per stored id, one identity batch instead of one per record.
 async function resolveRecords(list){
  if(typeof resolveFilmId==='function'&&typeof resolveFilmId.many==='function'){
   const answers=await resolveFilmId.many(list.map(record=>record.storedId).filter(id=>typeof id==='string'));
   return list.map(record=>({recordId:record.recordId,storedId:record.storedId,filmId:typeof record.storedId==='string'?filmIdOf(answers.get(record.storedId)):null}));
  }
  const resolved=[];
  for(const record of list)resolved.push({recordId:record.recordId,storedId:record.storedId,filmId:await identityOf(record.storedId)});
  return resolved;
 }
 async function inspectMap(ids,ctx){
  const out=new Map();
  for(let i=0;i<ids.length;i+=PAGE){
   const page=await planner.inspect(ids.slice(i,i+PAGE),ctx);
   for(const row of page)out.set(row.filmId,row);
  }
  return out;
 }
 async function sampleIds(ctx,kind,limit){
  const nowIso=iso(ctx.now);
  const where=kind==='exhausted'?'attempts>=?':'attempts<? AND retry_at IS NOT NULL AND retry_at>?';
  const binds=kind==='exhausted'?[RETRY_BUDGET]:[RETRY_BUDGET,nowIso];
  const rows=await run(`SELECT film_id FROM film_prediction_retry WHERE ${where} AND ${notRemoved('film_prediction_retry.film_id')} ORDER BY film_id LIMIT ?`,[...binds,limit]);
  return rows.map(row=>row.film_id);
 }
 // The two Admin page overlays (health, limbo) never run the whole-catalogue census (`picture`/`planner.diagnostics`) and never walk the catalogue: a page load
 // reads the named programme Films by key and the retry table. Catalogue counts are therefore null (`census:'not_read'`), never zero.
 async function overlayBase(){
  const ctx=await active();
  const retry=await retryAggregate(ctx.now);
  return {ctx,retry,counts:{census:'not_read',provenEligible:null,eligible:null,unclassified:null,deferred:retry.deferred,exhausted:retry.exhausted,recoveryWaiting:null,staged:null,nextRetryAt:retry.nextRetryAt}};
 }
 async function healthOverlay(records,run){
  const {ctx,counts}=await overlayBase();
  const list=Array.isArray(records)?records:[];
  const resolved=await resolveRecords(list);
  const ids=resolved.map(record=>record.filmId).filter(Boolean);
  const inspected=await inspectMap(ids,ctx);
  const retries=await retryByIds(ids);
  const membership={},retryMap={},sample=[],sampleFrontier=[];
  for(const record of resolved){
   if(!record.filmId||!inspected.has(record.filmId)){membership[record.recordId]=null;continue;}
   const row=inspected.get(record.filmId);
   const facts=factsOf(row,retries.get(record.filmId)||null);
   membership[record.recordId]=facts.outstanding;
   if(facts.eligibleNow===true&&sample.length<10)sample.push(record.filmId);
   if(facts.cause==='frontier_unknown'&&sampleFrontier.length<10)sampleFrontier.push(record.filmId);
   const retry=retries.get(record.filmId);
   if(retry)retryMap[record.recordId]={attempts:retry.attempts,retryAt:stamp(retry.retry_at),failedAt:stamp(retry.failed_at),kind:retry.kind,lastRunId:runId(retry.last_run_id)};
  }
  const clock=suppliedRun(run);
  return {computed:true,census:'not_read',membership,retries:retryMap,counts,sample,sampleFrontier,sampleDeferred:await sampleIds(ctx,'deferred',10),sampleExhausted:await sampleIds(ctx,'exhausted',10),hotPending:[],coldPending:[],pending:[],programmeRunId:null,observedAt:iso(ctx.now),lastCheckAt:clock.lastCheckAt,lastBatch:clock.lastBatch,refreshedAt:null,frontier:null};
 }
 function retryDetail(row){
  if(!row)return {attempts:null,kind:null,retryAt:null,failedAt:null,lastRunId:null};
  return {attempts:Number.isInteger(row.attempts)?row.attempts:null,kind:typeof row.kind==='string'?row.kind:null,retryAt:stamp(row.retry_at),failedAt:stamp(row.failed_at),lastRunId:runId(row.last_run_id)};
 }
 function projectionVersion(ctx,counts,byStoredId,extras){
  const film=fact=>({outstanding:fact.outstanding??null,lane:fact.lane??null,status:fact.status??null,attempts:fact.attempts??null,kind:fact.kind??null,retryAt:fact.retryAt??null,failedAt:fact.failedAt??null,lastRunId:fact.lastRunId??null});
  const known=Object.keys(byStoredId).sort().map(id=>({id,...film(byStoredId[id])}));
  const extra=extras.map(item=>({id:item.filmId,...film(item)})).sort((left,right)=>left.id<right.id?-1:left.id>right.id?1:0);
  const witness={
   known,extras:extra,
   context:{profileHash:ctx.profileHash??null,profileVersion:ctx.profileVersion??null,programmeRunId:ctx.programmeRunId??null,fingerprintSchemaVersion:ctx.fingerprintSchemaVersion??null,fingerprintPromptVersion:ctx.fingerprintPromptVersion??null,predictionPromptVersion:ctx.predictionPromptVersion??null},
   counts,
  };
  return 'c1.'+sha256Hex(canon(witness));
 }
 async function limboOverlay(records){
  const {ctx,counts}=await overlayBase();
  const list=Array.isArray(records)?records:[];
  const resolved=await resolveRecords(list);
  const known=new Set(resolved.map(record=>record.filmId).filter(Boolean));
  const inspected=await inspectMap([...known],ctx);
  const retries=await retryByIds([...known]);
  const byStoredId={};
  for(const record of resolved){
   const row=record.filmId?inspected.get(record.filmId):null;
   const retry=record.filmId?retries.get(record.filmId):null;
   if(!row){byStoredId[record.storedId]={outstanding:null,lane:'unknown',status:null,...retryDetail(retry)};continue;}
   const facts=factsOf(row,retry||null);
   byStoredId[record.storedId]={outstanding:facts.outstanding,lane:facts.lane,status:facts.work==='missing'?'missing':facts.work==='refresh'?'stale':null,...retryDetail(retry)};
  }
  const extras=[];
  const seen=new Set(known);
  const addRetry=async kind=>{
   let filmAfter=null;
   for(;;){
    const nowIso=iso(ctx.now);
    const where=kind==='exhausted'?'attempts>=?':'attempts<? AND retry_at IS NOT NULL AND retry_at>?';
    const binds=kind==='exhausted'?[RETRY_BUDGET]:[RETRY_BUDGET,nowIso];
    const rows=await run(`SELECT film_id,attempts,retry_at,failed_at,kind,last_run_id FROM film_prediction_retry WHERE ${where} AND ${notRemoved('film_prediction_retry.film_id')} AND (? IS NULL OR film_id>?) ORDER BY film_id LIMIT ?`,[...binds,filmAfter,filmAfter,PAGE]);
    if(!rows.length)break;
    const pageInspect=await inspectMap(rows.map(row=>row.film_id),ctx);
    for(const row of rows){
     if(seen.has(row.film_id))continue;
     seen.add(row.film_id);
     const info=pageInspect.get(row.film_id);
     extras.push({filmId:row.film_id,status:info?.work==='refresh'?'stale':'missing',lane:info?laneOf(info):'unknown',...retryDetail(row)});
    }
    const last=rows[rows.length-1].film_id;
    if(last===filmAfter)throw new ComputedDiagnosticsError('read_incomplete','limbo retry page did not advance');
    filmAfter=last;
    if(rows.length<PAGE)break;
   }
  };
  await addRetry('deferred');
  await addRetry('exhausted');
  const version=projectionVersion(ctx,counts,byStoredId,extras);
  return {computed:true,census:'not_read',byStoredId,extras,version,counts,sample:[],sampleFrontier:[],frontier:null};
 }

 return {operation,status,footerFacts,counts,monitorInputs,census,summaryStatus,summaryCounts,summarySlices,filmFacts,pending,healthOverlay,limboOverlay,categoryOfTier:CATEGORY_OF_TIER};
}
