// A D1 binding stand-in over the Cloudflare D1 HTTP query API, for the Events staging operators (AIR-720): `env.DB.prepare(sql).bind(...).first()/all()/run()` and `env.DB.batch(statements)` with REAL bound
// parameters (never rendered literals), so the shared publisher and the reaper run unchanged against a database that is not a Worker binding. DORMANT: importing it contacts nothing.
//
// Every request is counted and budgeted BEFORE it is sent (requests, statements, bound values, request bytes, and wall time when `seconds` is finite): a request that would exceed the hard budget is refused locally with `BudgetExceeded`
// (`code` `budget_exceeded`) and nothing is sent. `seconds: Infinity` is the only wall-clock opt-out; quantity budgets stay finite. Provider accounting (`meta.rows_read`, `meta.rows_written`, index writes included by the provider) is summed from the responses and kept apart from any offline accounting.
//
// A batch is ONE HTTP request with `{batch:[{sql,params}]}`, which D1 runs as one transaction. A failed statement rejects the whole batch with its message, as the binding does (the publisher classifies by message).
// A write whose outcome is unknown (the connection failed after sending, a transient status, a success body that does not prove every statement) is NEVER retried here: it throws `write_uncertain`.
// The one opt-in exception is `rateLimitWaitsMs` (default none): HTTP 429 means the rate limit refused the request without executing it, so reads and writes are waited out and sent again.
// A statement is a read when it is SELECT, or WITH / WITH RECURSIVE whose remaining text has no INSERT/UPDATE/DELETE/REPLACE/DROP/ALTER/ATTACH/PRAGMA/CREATE (the prediction lineage key seek is this shape).
// WITH … INSERT/UPDATE and every other mutating statement stay writes and are never retried. A SQL read that is refused as transient (HTTP 429/5xx, transport/timeout, provider overloaded/busy) may be retried
// when `retries` is a positive integer. Each attempt is budgeted before it is sent. Default `retries` is 0 (Events staging: nothing is redispatched without `rateLimitWaitsMs`). Metadata is never retried. Credential refusals and ordinary SQL rejections are never retried.
export class BudgetExceeded extends Error{constructor(what,limit,used){super('events staging budget exceeded: '+what+' '+used+'/'+limit);this.name='BudgetExceeded';this.code='budget_exceeded';this.what=what;this.limit=limit;this.used=used;}}
export class WriteUncertain extends Error{constructor(message){super(message);this.name='WriteUncertain';this.code='write_uncertain';}}

const DEFAULT_BUDGET=Object.freeze({requests:200,statements:5000,boundValues:500000,requestBytes:32*1024*1024,seconds:600});
const READ_RETRY=new Set(['rate_limited','server_error','timeout','transport','sql_busy_or_timeout']);
const sleepFor=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
const retryableCategory=category=>READ_RETRY.has(category)||(typeof category==='string'&&category.startsWith('statement_failed:')&&category.endsWith('sql_busy_or_timeout'));
const headerOf=(response,name)=>{
 const headers=response?.headers;
 if(!headers)return null;
 if(typeof headers.get==='function')return headers.get(name);
 return headers[name]??headers[String(name).toLowerCase()]??null;
};
const retryAfterMs=response=>{
 const raw=headerOf(response,'Retry-After')??headerOf(response,'retry-after');
 if(raw==null||raw==='')return null;
 const seconds=Number(raw);
 if(Number.isFinite(seconds)&&seconds>=0)return Math.min(seconds*1000,30000);
 const at=Date.parse(raw);
 if(Number.isFinite(at))return Math.min(Math.max(0,at-Date.now()),30000);
 return null;
};

export function createHttpD1Env({endpoint,accountId,apiToken,databaseId,fetchImpl=fetch,budget={},timeoutMs=60000,retries=0,sleep=sleepFor,minIntervalMs=0,rateLimitWaitsMs=[]}){
 for(const [name,value] of Object.entries({endpoint,accountId,apiToken,databaseId}))if(!value||typeof value!=='string')throw new Error('createHttpD1Env needs '+name);
 if(!Number.isInteger(retries)||retries<0)throw new Error('retries must be a non-negative integer');
 if(typeof sleep!=='function')throw new Error('sleep must be a function');
 const limit={...DEFAULT_BUDGET,...budget};
 for(const [name,value] of Object.entries(limit)){
  if(name==='seconds'&&value===Infinity)continue;
  if(!Number.isFinite(value)||value<1)throw new Error('budget '+name+' must be a positive number');
 }
 const started=Date.now();
 // Optional pacing: request starts are spaced by at least `minIntervalMs` (the Cloudflare REST API allows 1200 requests per five minutes).
 let nextStart=0;
 const pace=async()=>{if(!minIntervalMs)return;const now=Date.now(),at=Math.max(now,nextStart);nextStart=at+minIntervalMs;if(at>now)await sleep(at-now);};
 const stats={requests:0,statements:0,boundValues:0,requestBytes:0,metadataRequests:0,maxStatementsInRequest:0,maxBoundValuesInStatement:0,maxRequestBytes:0,providerRowsRead:0,providerRowsWritten:0,providerRequests:0,retries:0};
 const base=endpoint.replace(/\/$/,'')+'/accounts/'+accountId+'/d1/database/'+databaseId+'/query';
 const remainingMs=()=>Number.isFinite(limit.seconds)?Math.max(0,Math.floor((limit.seconds-(Date.now()-started)/1000)*1000)):Infinity;
 const requestTimeoutMs=()=>Math.max(1,Math.min(timeoutMs,remainingMs()));
 const check=(statements,bytes)=>{
  const elapsed=(Date.now()-started)/1000;
  if(Number.isFinite(limit.seconds)&&elapsed>limit.seconds)throw new BudgetExceeded('seconds',limit.seconds,Math.round(elapsed));
  if(stats.requests+1>limit.requests)throw new BudgetExceeded('requests',limit.requests,stats.requests);
  if(stats.statements+statements.length>limit.statements)throw new BudgetExceeded('statements',limit.statements,stats.statements);
  const values=statements.reduce((sum,item)=>sum+item.params.length,0);
  if(stats.boundValues+values>limit.boundValues)throw new BudgetExceeded('boundValues',limit.boundValues,stats.boundValues);
  if(stats.requestBytes+bytes>limit.requestBytes)throw new BudgetExceeded('requestBytes',limit.requestBytes,stats.requestBytes);
  return values;
 };
 // AIR-720 failed-dispatch diagnostics (sanitized, bounded, never permanent product instrumentation): the shared Store normalizes every unrecognized provider error to `event_record_unavailable`, so the boundary keeps its own record.
 // A record holds ONLY numbers and tokens from fixed allow-lists: never an error message or body, SQL, bound values, identifiers, URL or credential. `stats.max*` are ATTEMPTED maxima (updated before sending); `acknowledged` is updated
 // only from a response that proved every statement. The provider accounting of a failed attempt is UNKNOWN (never summed as zero): `unknownAccountingAttempts` counts them.
 const thrownBy=new WeakMap();
 const zeroAck=()=>({requests:0,statements:0,maxStatementsInRequest:0,maxBoundValuesInStatement:0,maxRequestBytes:0,failedDispatches:0,unconfirmedAccountingItems:0});
 const diagnostics={context:null,failureCount:0,failures:[],last:null,unknownAccountingAttempts:0,confirmedAccountingItems:0,unconfirmedAccountingItems:0,acknowledged:zeroAck(),window:zeroAck(),base:0,
  // A step (a measured case, a setup step, a preflight step) starts here: `window` holds the acknowledged maxima of THIS step's dispatches only (not a difference of cumulative maxima).
  begin(context){this.context=context?{...context}:null;this.base=this.failureCount;this.window=zeroAck();},
  // The dispatch a terminal failure is attributed to: only a failure recorded inside the current step AND the very last request sent. Anything else is reported as not correlated (earlier records stay in `failures`).
  // PROVEN only when the very error object a dispatch threw reaches the caller (a WeakMap of thrown error to its dispatch record). A failed dispatch that is merely the last one of the current step is a CANDIDATE, not a cause: the Store may have
  // normalized the causal identity away, or the failure may have been recovered and a separate local error followed before any new request.
  attribute(error){
   if(error&&typeof error==='object'&&thrownBy.has(error))return {correlation:'proven',dispatch:thrownBy.get(error)};
   if(this.last&&this.failureCount>this.base&&this.last.ordinal===stats.requests)return {correlation:'candidate',dispatch:this.last};
   return {correlation:'none',dispatch:null};
  },
  snapshot(){return {...this.window};},
  summary(){return {attemptedMaxima:{statementsInRequest:stats.maxStatementsInRequest,boundValuesInStatement:stats.maxBoundValuesInStatement,requestBytes:stats.maxRequestBytes},acknowledgedMaxima:{statementsInRequest:this.acknowledged.maxStatementsInRequest,boundValuesInStatement:this.acknowledged.maxBoundValuesInStatement,requestBytes:this.acknowledged.maxRequestBytes},acknowledgedRequests:this.acknowledged.requests,failedDispatches:this.failureCount,unknownAccountingAttempts:this.unknownAccountingAttempts,confirmedAccountingItems:this.confirmedAccountingItems,unconfirmedAccountingItems:this.unconfirmedAccountingItems,history:this.failures.map(item=>({...item}))};}};
 const SQL_CATEGORIES=[[/immutab|guard|raise|abort/i,'sql_guard_abort'],[/unique|primary key/i,'sql_unique_constraint'],[/foreign key/i,'sql_foreign_key'],[/not null/i,'sql_not_null'],[/check constraint|constraint/i,'sql_constraint'],[/too many terms in compound select|compound select/i,'sql_compound_limit'],[/too many sql variables|too many (columns|parameters)|variable number/i,'sql_variable_limit'],[/too big|too large|exceed|limit/i,'sql_size_limit'],[/no such (table|column)/i,'sql_missing_object'],[/syntax error/i,'sql_syntax'],[/timeout|timed out|overloaded|busy|locked/i,'sql_busy_or_timeout']];
 const sqlCategory=message=>{const text=String(message??'');for(const [pattern,name] of SQL_CATEGORIES)if(pattern.test(text))return name;return 'sql_other';};
 const UNDICI=new Set(['UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET','UND_ERR_ABORTED','UND_ERR_CLOSED','UND_ERR_DESTROYED','UND_ERR_RESPONSE_STATUS_CODE','UND_ERR_INVALID_ARG','UND_ERR_REQ_CONTENT_LENGTH_MISMATCH','UND_ERR_INFO']);
 const TRANSPORT=error=>{const name=String(error?.name??'');if(name==='TimeoutError')return 'timeout';if(name==='AbortError')return 'abort';const code=String(error?.cause?.code??error?.code??'');return /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)$/.test(code)||UNDICI.has(code)?code:'network';};
 const record=(shape,info)=>{
  diagnostics.failureCount++;diagnostics.unknownAccountingAttempts++;diagnostics.window.failedDispatches++;
  const entry={ordinal:stats.requests,kind:shape.kind,context:diagnostics.context?{...diagnostics.context}:null,access:shape.write?'write':'read',statements:shape.statements,boundValues:shape.values,requestBytes:shape.bytes,httpStatus:info.httpStatus??null,providerCode:Number.isInteger(info.providerCode)?info.providerCode:null,category:info.category,transport:info.transport??null,outcome:info.outcome,providerAccounting:'unknown'};
  if(diagnostics.failures.length<20)diagnostics.failures.push(entry);
  diagnostics.last=entry;
 };
 const attach=(error,info,write)=>{
  if(error&&typeof error==='object'){
   error.retryable=!write&&retryableCategory(info.category);
   error.category=info.category;
   if(info.httpStatus!=null)error.httpStatus=info.httpStatus;
   if(info.retryAfterMs!=null)error.retryAfterMs=info.retryAfterMs;
  }
  return error;
 };
 const fail=(error,shape,info,write)=>{record(shape,info);throw attach(error,info,write);};
 const waitMs=(attempt,error)=>{
  const remaining=remainingMs();
  const heavy=error.category==='rate_limited'||error.category==='server_error'||String(error.category||'').includes('sql_busy_or_timeout');
  const fallback=heavy?2000*(2**attempt):100*(2**attempt);
  const wait=Math.min(Number.isFinite(error.retryAfterMs)?error.retryAfterMs:fallback,30000,remaining);
  return Math.max(0,wait);
 };
 async function send(statements,options){
  let dispatched=false;
  try{return await sendRetrying(statements,options,()=>{dispatched=true;});}
  catch(error){if(dispatched&&error&&typeof error==='object'&&diagnostics.last)thrownBy.set(error,diagnostics.last);throw error;}
 }
 async function sendRetrying(statements,{write},mark){
  for(let attempt=0,limited=0;;){
   try{return await sendOnce(statements,{write},mark);}
   catch(error){
    // Opt-in: HTTP 429 means the request was refused by the rate limit and not executed, so it is waited out and sent again (writes included). Nothing else about a write is ever retried.
    if(error?.httpStatus===429&&limited<rateLimitWaitsMs.length){
     stats.retries++;
     await sleep(Math.max(rateLimitWaitsMs[limited++],error.retryAfterMs??0));
     continue;
    }
    if(write||!error||error.retryable!==true||attempt>=retries)throw error;
    stats.retries++;
    await sleep(waitMs(attempt++,error));
   }
  }
 }
 async function sendOnce(statements,{write},mark){
  const body=JSON.stringify(statements.length===1?{sql:statements[0].sql,params:statements[0].params}:{batch:statements.map(item=>({sql:item.sql,params:item.params}))});
  const bytes=Buffer.byteLength(body);
  await pace();
  const values=check(statements,bytes);
  stats.requests++;mark();stats.statements+=statements.length;stats.boundValues+=values;stats.requestBytes+=bytes;
  stats.maxStatementsInRequest=Math.max(stats.maxStatementsInRequest,statements.length);stats.maxRequestBytes=Math.max(stats.maxRequestBytes,bytes);
  for(const item of statements)stats.maxBoundValuesInStatement=Math.max(stats.maxBoundValuesInStatement,item.params.length);
  const shape={kind:'sql',write,statements:statements.length,values,bytes};
  const unknownOrNone=write?'unknown':'read_no_effect';
  let response;
  try{response=await fetchImpl(base,{method:'POST',headers:{Authorization:'Bearer '+apiToken,'Content-Type':'application/json'},body,redirect:'error',signal:AbortSignal.timeout(requestTimeoutMs())});}
  catch(error){const transport=TRANSPORT(error);fail(write?new WriteUncertain('a write request failed in transit; its outcome is unknown and it is not retried'):new Error('D1 request failed'),shape,{category:transport==='timeout'||transport==='abort'?'timeout':'transport',transport,outcome:unknownOrNone},write);}
  let payload=null;try{payload=await response.json();}catch{payload=null;}
  const providerCode=payload?.errors?.[0]?.code;
  const after=retryAfterMs(response);
  if(write&&(response.status===429||response.status>=500))fail(new WriteUncertain('a write request answered HTTP '+response.status+'; its outcome is unknown and it is not retried'),shape,{httpStatus:response.status,providerCode,category:response.status===429?'rate_limited':'server_error',outcome:'unknown',retryAfterMs:after},true);
  if(response.status===401||response.status===403)fail(new Error('D1 credential was refused'),shape,{httpStatus:response.status,providerCode,category:'credential_refused',outcome:write?'rejected':'read_no_effect'},write);
  const results=Array.isArray(payload?.result)?payload.result:[];
  if(!response.ok||payload?.success===false){
   // An EXPLICIT provider rejection (a parsed envelope with success:false and at least one error, HTTP below 500, not 408) is evidence that the statement did not commit. Anything else on a write (408, an unparseable or non-explicit
   // envelope) does not establish that the transaction did not commit: it is a typed uncertainty, never redispatched.
   const explicit=payload?.success===false&&Array.isArray(payload.errors)&&payload.errors.length>0&&response.status<500&&response.status!==408;
   const category=response.status===429?'rate_limited':response.status>=500?'server_error':response.status===408?'timeout':payload===null?'malformed_envelope':explicit?sqlCategory(payload?.errors?.[0]?.message):'ambiguous_response';
   if(write&&!explicit)fail(new WriteUncertain('a write request answered HTTP '+response.status+' without an explicit provider rejection; its outcome is unknown and it is not retried'),shape,{httpStatus:response.status,providerCode,category,outcome:'unknown'},true);
   fail(new Error(String(payload?.errors?.[0]?.message||('D1 request failed with HTTP '+response.status))),shape,{httpStatus:response.status,providerCode,category,outcome:write?'rejected':'read_no_effect',retryAfterMs:after},write);
  }
  const failed=results.find(item=>item&&item.success===false);
  if(failed)fail(new Error(String(failed.error||'a statement failed')),shape,{httpStatus:response.status,category:'statement_failed:'+sqlCategory(failed.error),outcome:write?'rejected':'read_no_effect'},write);
  const proven=payload?.success===true&&results.length===statements.length&&results.every(item=>item&&typeof item==='object'&&item.success===true);
  if(!failed&&results.length===statements.length&&!proven){if(write)fail(new WriteUncertain('a write response did not positively acknowledge every statement; its outcome is unknown and it is not retried'),shape,{httpStatus:response.status,category:'malformed_envelope',outcome:unknownOrNone},true);fail(new Error('D1 response did not positively acknowledge every statement'),shape,{httpStatus:response.status,category:'malformed_envelope',outcome:unknownOrNone},write);}
  if(results.length!==statements.length){
   const category=payload===null||!Array.isArray(payload?.result)?'malformed_envelope':'partial_envelope';
   if(write)fail(new WriteUncertain('a write response did not prove every statement; its outcome is unknown and it is not retried'),shape,{httpStatus:response.status,category,outcome:unknownOrNone},true);
   fail(new Error('D1 answered '+results.length+' results for '+statements.length+' statements'),shape,{httpStatus:response.status,category,outcome:unknownOrNone},write);
  }
  stats.providerRequests++;
  for(const target of [diagnostics.acknowledged,diagnostics.window]){
   target.requests++;target.statements+=statements.length;
   target.maxStatementsInRequest=Math.max(target.maxStatementsInRequest,statements.length);target.maxRequestBytes=Math.max(target.maxRequestBytes,bytes);
   for(const item of statements)target.maxBoundValuesInStatement=Math.max(target.maxBoundValuesInStatement,item.params.length);
  }
  // Statement acceptance (above) is separate from billing-accounting completeness: a missing, non-numeric or negative meta value is counted as UNCONFIRMED and never silently summed as zero.
  for(const item of results){
   const read=item?.meta?.rows_read,written=item?.meta?.rows_written;
   if(typeof read==='number'&&Number.isFinite(read)&&read>=0&&typeof written==='number'&&Number.isFinite(written)&&written>=0){stats.providerRowsRead+=read;stats.providerRowsWritten+=written;diagnostics.confirmedAccountingItems++;}
   else{diagnostics.unconfirmedAccountingItems++;diagnostics.window.unconfirmedAccountingItems++;}
  }
  return results;
 }
 // ONE provider-metadata read (the identity pin of the scratch preflight) inside the SAME operation-wide request and deadline fence: it counts as a request (attempted calls included, refusals too), carries zero statements, values and body bytes,
 // is never retried and its timeout is capped to the remaining deadline. Only a positive provider envelope (`success===true`) with a result object is accepted.
 async function metadata(){
  let dispatched=false;
  try{return await metadataOnce(()=>{dispatched=true;});}
  catch(error){if(dispatched&&error&&typeof error==='object'&&diagnostics.last)thrownBy.set(error,diagnostics.last);throw error;}
 }
 async function metadataOnce(mark){
  check([],0);
  stats.requests++;mark();stats.metadataRequests++;
  let response,payload=null;
  try{response=await fetchImpl(endpoint.replace(/\/$/,'')+'/accounts/'+accountId+'/d1/database/'+databaseId,{method:'GET',headers:{Authorization:'Bearer '+apiToken},redirect:'error',signal:AbortSignal.timeout(requestTimeoutMs())});payload=await response.json();}
  catch(error){record({kind:'metadata',write:false,statements:0,values:0,bytes:0},{category:'transport',transport:TRANSPORT(error),outcome:'read_no_effect'});throw new Error('the provider metadata of the database could not be read');}
  if(!response.ok||payload?.success!==true||!payload.result||typeof payload.result!=='object'){record({kind:'metadata',write:false,statements:0,values:0,bytes:0},{httpStatus:response.status,providerCode:payload?.errors?.[0]?.code,category:response.status===429?'rate_limited':response.status>=500?'server_error':'provider_refused',outcome:'read_no_effect'});throw new Error('the provider metadata of the database could not be read');}
  return {uuid:payload.result.uuid??null,name:payload.result.name??null};
 }
 const WRITE_VERBS=/\b(insert|update|delete|replace|drop|alter|attach|pragma|create)\b/i;
 const isWrite=sql=>{
  const text=String(sql||'');
  if(/^\s*select\b/i.test(text))return false;
  if(/^\s*with\b/i.test(text)&&!WRITE_VERBS.test(text))return false;
  return true;
 };
 const statementOf=(sql,params)=>({sql,params,
  async first(){const [result]=await send([{sql,params}],{write:isWrite(sql)});return (result.results??[])[0]??null;},
  async all(){const [result]=await send([{sql,params}],{write:isWrite(sql)});return {results:result.results??[],meta:result.meta};},
  async run(){const [result]=await send([{sql,params}],{write:isWrite(sql)});return {success:true,meta:result.meta};}});
 const DB={
  prepare(sql){return {bind:(...params)=>statementOf(sql,params),first:()=>statementOf(sql,[]).first(),all:()=>statementOf(sql,[]).all(),run:()=>statementOf(sql,[]).run()};},
  async batch(statements){
   if(!Array.isArray(statements)||!statements.length)throw new Error('empty batch');
   const items=statements.map(item=>({sql:item.sql,params:item.params??[]}));
   const write=items.some(item=>isWrite(item.sql));
   const results=await send(items,{write});
   return results.map(item=>({success:true,results:item.results??[],meta:item.meta}));
  }};
 return {env:{DB},stats,limit,metadata,diagnostics};
}
