// A D1 binding stand-in over the Cloudflare D1 HTTP query API, for the Events staging operators (AIR-720): `env.DB.prepare(sql).bind(...).first()/all()/run()` and `env.DB.batch(statements)` with REAL bound
// parameters (never rendered literals), so the shared publisher and the reaper run unchanged against a database that is not a Worker binding. DORMANT: importing it contacts nothing.
//
// Every request is counted and budgeted BEFORE it is sent (requests, statements, bound values, request bytes, wall time): a request that would exceed the hard budget is refused locally with `BudgetExceeded`
// and nothing is sent. Provider accounting (`meta.rows_read`, `meta.rows_written`, index writes included by the provider) is summed from the responses and kept apart from any offline accounting.
//
// A batch is ONE HTTP request with `{batch:[{sql,params}]}`, which D1 runs as one transaction. A failed statement rejects the whole batch with its message, as the binding does (the publisher classifies by message).
// A write whose outcome is unknown (the connection failed after sending, a transient status, a success body that does not prove every statement) is NEVER retried here: it throws `write_uncertain`.
export class BudgetExceeded extends Error{constructor(what,limit,used){super('events staging budget exceeded: '+what+' '+used+'/'+limit);this.name='BudgetExceeded';this.what=what;this.limit=limit;this.used=used;}}
export class WriteUncertain extends Error{constructor(message){super(message);this.name='WriteUncertain';this.code='write_uncertain';}}

const DEFAULT_BUDGET=Object.freeze({requests:200,statements:5000,boundValues:500000,requestBytes:32*1024*1024,seconds:600});

export function createHttpD1Env({endpoint,accountId,apiToken,databaseId,fetchImpl=fetch,budget={},timeoutMs=60000}){
 for(const [name,value] of Object.entries({endpoint,accountId,apiToken,databaseId}))if(!value||typeof value!=='string')throw new Error('createHttpD1Env needs '+name);
 const limit={...DEFAULT_BUDGET,...budget};
 for(const [name,value] of Object.entries(limit))if(!Number.isFinite(value)||value<1)throw new Error('budget '+name+' must be a positive number');
 const started=Date.now();
 const stats={requests:0,statements:0,boundValues:0,requestBytes:0,metadataRequests:0,maxStatementsInRequest:0,maxBoundValuesInStatement:0,maxRequestBytes:0,providerRowsRead:0,providerRowsWritten:0,providerRequests:0};
 const base=endpoint.replace(/\/$/,'')+'/accounts/'+accountId+'/d1/database/'+databaseId+'/query';
 const check=(statements,bytes)=>{
  const elapsed=(Date.now()-started)/1000;
  if(elapsed>limit.seconds)throw new BudgetExceeded('seconds',limit.seconds,Math.round(elapsed));
  if(stats.requests+1>limit.requests)throw new BudgetExceeded('requests',limit.requests,stats.requests);
  if(stats.statements+statements.length>limit.statements)throw new BudgetExceeded('statements',limit.statements,stats.statements);
  const values=statements.reduce((sum,item)=>sum+item.params.length,0);
  if(stats.boundValues+values>limit.boundValues)throw new BudgetExceeded('boundValues',limit.boundValues,stats.boundValues);
  if(stats.requestBytes+bytes>limit.requestBytes)throw new BudgetExceeded('requestBytes',limit.requestBytes,stats.requestBytes);
  return values;
 };
 async function send(statements,{write}){
  const body=JSON.stringify(statements.length===1?{sql:statements[0].sql,params:statements[0].params}:{batch:statements.map(item=>({sql:item.sql,params:item.params}))});
  const bytes=Buffer.byteLength(body);
  const values=check(statements,bytes);
  stats.requests++;stats.statements+=statements.length;stats.boundValues+=values;stats.requestBytes+=bytes;
  stats.maxStatementsInRequest=Math.max(stats.maxStatementsInRequest,statements.length);stats.maxRequestBytes=Math.max(stats.maxRequestBytes,bytes);
  for(const item of statements)stats.maxBoundValuesInStatement=Math.max(stats.maxBoundValuesInStatement,item.params.length);
  let response;
  try{response=await fetchImpl(base,{method:'POST',headers:{Authorization:'Bearer '+apiToken,'Content-Type':'application/json'},body,redirect:'error',signal:AbortSignal.timeout(Math.max(1,Math.min(timeoutMs,Math.floor((limit.seconds-(Date.now()-started)/1000)*1000))))});}
  catch{throw write?new WriteUncertain('a write request failed in transit; its outcome is unknown and it is not retried'):new Error('D1 request failed');}
  let payload=null;try{payload=await response.json();}catch{payload=null;}
  if(write&&[429,500,502,503,504].includes(response.status))throw new WriteUncertain('a write request answered HTTP '+response.status+'; its outcome is unknown and it is not retried');
  if(response.status===401||response.status===403)throw new Error('D1 credential was refused');
  const results=Array.isArray(payload?.result)?payload.result:[];
  if(!response.ok||payload?.success===false){throw new Error(String(payload?.errors?.[0]?.message||('D1 request failed with HTTP '+response.status)));}
  const failed=results.find(item=>item&&item.success===false);
  if(failed)throw new Error(String(failed.error||'a statement failed'));
  if(results.length!==statements.length){if(write)throw new WriteUncertain('a write response did not prove every statement; its outcome is unknown and it is not retried');throw new Error('D1 answered '+results.length+' results for '+statements.length+' statements');}
  stats.providerRequests++;
  for(const item of results){stats.providerRowsRead+=Number(item?.meta?.rows_read??0);stats.providerRowsWritten+=Number(item?.meta?.rows_written??0);}
  return results;
 }
 // ONE provider-metadata read (the identity pin of the scratch preflight) inside the SAME operation-wide request and deadline fence: it counts as a request (attempted calls included, refusals too), carries zero statements, values and body bytes,
 // is never retried and its timeout is capped to the remaining deadline. Only a positive provider envelope (`success===true`) with a result object is accepted.
 async function metadata(){
  check([],0);
  stats.requests++;stats.metadataRequests++;
  let response,payload=null;
  try{response=await fetchImpl(endpoint.replace(/\/$/,'')+'/accounts/'+accountId+'/d1/database/'+databaseId,{method:'GET',headers:{Authorization:'Bearer '+apiToken},redirect:'error',signal:AbortSignal.timeout(Math.max(1,Math.min(timeoutMs,Math.floor((limit.seconds-(Date.now()-started)/1000)*1000))))});payload=await response.json();}
  catch{throw new Error('the provider metadata of the database could not be read');}
  if(!response.ok||payload?.success!==true||!payload.result||typeof payload.result!=='object')throw new Error('the provider metadata of the database could not be read');
  return {uuid:payload.result.uuid??null,name:payload.result.name??null};
 }
 const isWrite=sql=>!/^\s*select\b/i.test(sql);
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
 return {env:{DB},stats,limit,metadata};
}
