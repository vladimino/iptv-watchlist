// MCP endpoint (Streamable HTTP, JSON responses, stateless).
// Cloudflare Access application "IPTV MCP" (Managed OAuth) authenticates every
// request before it reaches the Worker. This module re-verifies the signed Access
// JWT. probe_read and feature_flags do not touch storage. The prediction diagnostic
// tools only read the existing queue and one requested film. The other tools call
// the existing Worker functions; they do not accept a URL, an R2 key, or an API path.
const MCP_PROTOCOL_VERSIONS=['2025-11-25','2025-06-18'];
const MCP_SERVER_INFO={name:'iptv-watchlist-probe',title:'IPTV Watchlist MCP',version:'0.4.0'};
const MCP_INSTRUCTIONS='IPTV Watchlist MCP: read-only prediction state. probe_read only tests the connection and does not touch stored data. enrichment_schema, enrichment_profile, enrichment_runner, enrichment_queue and enrichment_status read the prediction contract, Taste Profile, queue and run state and write nothing. Predictions are computed by the Worker (ADR 0318); the external prediction runner tools are removed. Operators and detailed diagnostics are on /mcp/ops and the site, status and admin tools on /mcp/site; neither is served here.';
const MCP_ALLOWED_ORIGINS=['https://chatgpt.com'];
const MCP_MAX_BODY_BYTES=64*1024;
const MCP_MAX_JWT_LENGTH=8192;
const MCP_CLOCK_SKEW_SECONDS=60;
const MCP_JWKS_TTL_MS=60*60*1000;
const MCP_JWKS_RETRY_MS=30*1000;
const mcpJwksCache=new Map();
const MCP_READ={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false};
const MCP_WRITE={readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false};
const MCP_WRITE_WORLD={readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true};
const MCP_TOOLS=[
 {name:'probe_read',title:'Probe: read',description:'Use this to check that the IPTV Watchlist MCP connection and Cloudflare Access authorization work. Returns a fixed diagnostic report. It does not read watchlist, programme or any stored data. AIR-58.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:MCP_READ},
 {name:'feature_flags',title:'Feature flags',description:'Read the registered Worker feature flags from the deployed environment in one call: for each flag whether it is set or absent, its literal value when it is made of known tokens (otherwise only its shape), whether the value is valid, the effective mode the code uses, and unmet requirements on other flags. Only the registered flags are read; no other binding, secret or token is returned. It does not read storage, change a flag or start anything. AIR-233.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:MCP_READ},
 {name:'epg_status',title:'EPG sync status',description:'Read the current EPG/watchlist sync stage, runId and remaining count. Same body as GET /api/status. It does not start sync. AIR-58; the following write steps depend on AIR-60, and AIR-62 enables the schedule.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:MCP_READ},
 {name:'epg_pipeline_status',title:'EPG pipeline status',description:'Read normalized EPG candidate, resolver and hot/cold queue counts. Same body as GET /api/enrichment/pipeline/status. It does not scan, resolve or write. view "operational" reads only the small Discovery records (authority, continuation, workflow, lease, last checkpoint) and stays readable while Discovery commits; the default "detailed" view reads the whole ledger under a snapshot fence and can answer discovery_fence during commits, which is not a failure of Discovery. AIR-58, AIR-60 and AIR-430.',inputSchema:{type:'object',properties:{view:{type:'string',enum:['operational','detailed'],description:'operational: bounded light status. detailed (default): full ledger statistics.'}},additionalProperties:false},annotations:MCP_READ},
 {name:'enrichment_schema',title:'Prediction schema',description:'Read the taste-profile and fingerprint schema the model must follow, including contract: the exact rules the batch submit validates with (required fields, enum values, list sizes, lengths) and the issue codes it reports. Same body as GET /api/enrichment/schema. Nothing is stored. AIR-58, AIR-152.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:MCP_READ},
 {name:'enrichment_profile',title:'Taste profile',description:'Read the published taste profile. Same body as GET /api/enrichment/profile. A missing profile means stop; this tool does not publish one. AIR-58.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:MCP_READ},
 {name:'enrichment_runner',title:'Prediction runner contract',description:'Read the current prediction runner contract. Same body as GET /api/enrichment/runner. AIR-58.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:MCP_READ},
 {name:'enrichment_queue',title:'Prediction queue',description:'Read prediction queue counts and the last batch. Same body as GET /api/enrichment/queue/status. It does not reconcile or start a run. AIR-58.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:MCP_READ},
 {name:'enrichment_status',title:'Prediction status',description:'Read prediction runner state. Same body as GET /api/enrichment/status. An expired lease is projected as interrupted; the next batch start persists it. It does not start a run or deliver events. AIR-58.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:MCP_READ},
 {name:'prediction_queue_overview',title:'Prediction queue overview',description:'Read the existing prediction queue: pending, eligible, deferred and retry-exhausted counts, the next retry time in UTC, coverage, and whether the queue, profile and published generation agree. A drained queue is distinct from one that is only waiting on retry. retryExhausted films are excluded from automatic selection and are not counted as predicted. This does not refresh, retry or start a run. AIR-98.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:MCP_READ},
 {name:'prediction_film_diagnostics',title:'Film prediction diagnostics',description:'Read one film already in storage: fingerprint and prediction presence, whether the prediction matches the current profile, queue lane, retry summary, and index agreement. The requested id (a Letterboxd id or tmdb_<n>) is resolved to its canonical Film and authorized storage ids, and `identity` says present, none, partial, conflict or unavailable. With queueMembership true the response also carries `membership`, always not_comparable: there is no queue document to compare with. Missing facts stay unknown or not_recorded. This does not create a fingerprint or a prediction. AIR-98, AIR-657.',inputSchema:{type:'object',properties:{filmId:{type:'string',minLength:1,maxLength:80,pattern:'^[A-Za-z0-9_-]{1,80}$',description:'Film id, 1–80 letters, digits, "_" or "-".'},queueMembership:{type:'boolean',description:'Also answer the queue membership block. Default false.'}},required:['filmId'],additionalProperties:false},annotations:MCP_READ},
 {name:'prediction_pending',title:'Prediction pending page',description:'Read one page of outstanding prediction film ids from the existing queue. filter is all, eligible, deferred or exhausted. exhausted lists films whose stored retry attempts reached 10; they are not eligible or deferred. limit is 1–20. Pass the returned cursor for the next page of the same snapshot. This does not list storage or start a run. AIR-98.',inputSchema:{type:'object',properties:{filter:{type:'string',enum:['all','eligible','deferred','exhausted']},limit:{type:'integer',minimum:1,maximum:20},cursor:{type:'string',minLength:1,maxLength:500,description:'Page token returned by the previous pending page.'}},required:['limit'],additionalProperties:false},annotations:MCP_READ},
 {name:'film_localization_diagnose',title:'Film localization cohort diagnosis',description:'Read-only census of the canonical D1 Film localization rows: for the range of Films it examined, how many are current (noop), stale (what the existing AIR-663 reconciler would repair), held (counts by reason), absent (redirect or missing) or unavailable (counts by error code). Each Film is classified by the existing resolver and planner (owner precedence and merged-ancestor owner entries included), never by an SQL guess. One call walks the Film table after the optional cursor Film by Film and returns aggregates only: counts, reasons, error codes, at most 200 Film ids per list, the Film/Person marker pin and the owner-review pin at the start and the end (pinsStable), the D1 queries it used and a cursor. It COUNTS its own D1 queries and stops before the next Film when the next one could pass the 1,000 queries per invocation that D1 allows on Paid (a batch counts once), or when its soft 20 s wall-time budget is spent: stopped is then d1_query_budget or budget, a normal continuation to resume at cursor; failure names a real failure. The gate requires the Film/Person marker open and the owner-review domain d1 with writes open or held, even for an empty table. complete is true only for a call that started at the first Film and reached the end of the table; a resumed call, or a clean range after the last stale Film, is never complete and never zeroEligible. To conclude zero eligible Films the caller must add contiguous ranges from the first Film to a reachedEnd range, every one rangeClean (no stale, no unavailable, no failure, stable pins) with identical pins. A census of observations at the time each Film was read, not a global snapshot. It writes nothing, opens no receipt, repairs nothing and calls no external service. AIR-683.',inputSchema:{type:'object',properties:{after:{type:'string',maxLength:200,description:'Continuation cursor (a Film id from a previous answer, starting with "film:"). Omit to start at the first Film.'}},additionalProperties:false},annotations:MCP_READ},
 {name:'ratings_sync_status',title:'Letterboxd ratings status',description:'Read the permanent separate Letterboxd ratings pipeline in one call: switch is always separate (the retired RATINGS_PIPELINE binding is ignored; feature_flags reports it), the effective pipeline (blocked, idle, running, isolated), the storage schema guard as `storage` ({supported, authority: open|held|unavailable, queueV2, cursorV2}; the pipeline is blocked unless the Ratings D1 authority is open or absent and both stored objects are in the version 2 form), the run record with its lease and staleness, the Diary cursor and the removal queue counts. diary.enabled is the permanent Diary capability and does not prove a fetch or that the retired LETTERBOXD_DIARY_HISTORY binding is absent. removal.lookupEnabled is the permanent per-film lookup capability and does not prove a fetch or that the retired REMOVAL_RATING_LOOKUP binding is absent. Same body as GET /api/letterboxd/ratings/status. It writes nothing: it never closes a stale run, takes a lease or requests Letterboxd.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:MCP_READ},
 {name:'discovery_workflow_rollover',title:'Discovery Workflow rollover',description:'Owner-only controlled rollover of the Discovery Workflow onto the deployed Worker version (AIR-524, ADR 0164). mode dry_run reads and writes nothing: it returns decision eligible, already_current, unsafe or unknown, the blockers, and the expect pins. apply requires confirmGo true, a requestId and the exact expectedProgrammeRunId, expectedInstanceId and expectedSeries from a dry_run; it swaps the executor record to the deterministic successor (series + 1) of the same generation by compare-and-swap only while the owner is asleep, creates it and reads it back. A repeat of the same requestId never swaps twice. Any mismatch or unsafe state refuses with zero writes. A merge or this tool listing is not a production GO; call apply only with a separate owner approval. No URL, R2 key or database id argument.',inputSchema:{type:'object',properties:{mode:{type:'string',enum:['dry_run','apply']},confirmGo:{type:'boolean'},requestId:{type:'string',minLength:8,maxLength:64,pattern:'^[A-Za-z0-9_-]{8,64}$'},expectedProgrammeRunId:{type:'string',minLength:1,maxLength:80},expectedInstanceId:{type:'string',minLength:1,maxLength:80,pattern:'^discovery_[0-9A-Za-z]{1,32}_[0-9]{1,6}$'},expectedSeries:{type:'integer',minimum:0}},required:['mode'],additionalProperties:false},annotations:MCP_WRITE},
 {name:'epg_workflow_rollover',title:'EPG Workflow rollover',description:'Owner-only controlled rollover of the running EPG Workflow onto the deployed Worker version (ADR 0176). mode dry_run reads and writes nothing: it returns decision eligible, already_current, unsafe or unknown, the blockers or unknowns, the deployed and the instance version and the expect pins. apply requires confirmGo true, a requestId and the exact expectedRunKey, expectedEpoch, expectedSeries, expectedInstanceId, expectedRunId and expectedControlRevision from a dry_run; it swaps the control record to the deterministic successor (series + 1) of the same run by one compare-and-set only while the owner is provably asleep outside a step, creates it and reads it back. It never resets a lease, budget, cooldown or quarantine, never publishes and never terminates an instance. A repeat of the same requestId never swaps twice. Any mismatch or unsafe state refuses with zero writes. A merge or this tool listing is not a production GO; call apply only with a separate owner approval. No URL, R2 key or database id argument.',inputSchema:{type:'object',properties:{mode:{type:'string',enum:['dry_run','apply']},confirmGo:{type:'boolean'},requestId:{type:'string',minLength:8,maxLength:64,pattern:'^[A-Za-z0-9_-]{8,64}$'},expectedRunKey:{type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$'},expectedEpoch:{type:'integer',minimum:0},expectedSeries:{type:'integer',minimum:0},expectedInstanceId:{type:'string',minLength:1,maxLength:80,pattern:'^epg_\\d{8}_\\d{1,6}$'},expectedRunId:{type:['string','null'],maxLength:100},expectedControlRevision:{type:'integer',minimum:1}},required:['mode'],additionalProperties:false},annotations:MCP_WRITE},
 {name:'person_search_index_operator',title:'Person search index operator',description:'Owner-only operator of the derived Person search index (ADR 0270, AIR-982): backfill, parity pass and readiness marker. Inert without an owner call; answers carry counts and a cursor (an encoded Person id), never a name or a term. mode status (the default) and dry_run read only; dry_run plans at most pages (1..20) pages of at most limit (1..50) Persons after the cursor `after` (the `next` of the previous answer). apply (confirmGo true, requestId, expectedAuthorityGeneration and expectedSchemaVersion from expect) runs each planned batch as one fenced D1 batch and plans the page again as the readback. parity walks every Person in id ranges held in a private R2 checkpoint; pass only the passId it returned until complete is true. Writers may run: only moved ranges are walked again; only a hard pin (authority, Film/Person gate, the schema the verdicts depend on, builder version, marker) ends the pass; a migration that touches none of it does not. open_marker (confirmGo true, requestId, the expect pins, the passId of a complete clean pass under 60 minutes old with unchanged pins) opens the readiness marker. start (confirmGo true, requestId, the expect pins, optionally the passId to adopt) lets the existing two-minute cron continue the parity pass by itself, one portion at a time, outside 15:30-17:30 UTC; it writes nothing to the index and never applies or opens; it stops on completion, any defect, moved pins, an unknown error or three overloaded portions in a row; status shows the progress; stop ends it. Absent index tables answer index_schema_absent. A merge or this listing is not a production GO: every production read or write needs a separate owner GO.',inputSchema:{type:'object',properties:{mode:{type:'string',enum:['status','dry_run','apply','parity','open_marker','start','stop']},after:{type:'string',maxLength:800,pattern:'^[A-Za-z0-9_-]*$'},limit:{type:'integer',minimum:1,maximum:50},pages:{type:'integer',minimum:1,maximum:20},passId:{type:'string',minLength:36,maxLength:36},confirmGo:{type:'boolean'},requestId:{type:'string',minLength:8,maxLength:64,pattern:'^[A-Za-z0-9_-]{8,64}$'},expectedAuthorityGeneration:{type:'integer',minimum:0},expectedSchemaVersion:{type:'integer',minimum:1},acceptOverReference:{type:'boolean'}},additionalProperties:false},annotations:MCP_WRITE},
 {name:'taste_profile_store_operator',title:'Taste profile store operator',description:'Owner-only switch of the taste-profile authority to the D1 profile tables (AIR-1192). Inert without an owner call. mode status (the default) reads the switch state and the parity of both heads; dry_run reads the versions, verifies their bodies and returns what apply would import and the expect pins; both write nothing. apply (confirmGo true and the three expect pins of dry_run) imports the versions and activates the current one in one fenced D1 batch. rollback (confirmGo true and the current pins) returns to the legacy rows, only while nothing was published after the switch. No R2 object is written or deleted. A merge or this listing is not a production GO: apply and rollback each need a separate owner GO.',inputSchema:{type:'object',properties:{mode:{type:'string',enum:['status','dry_run','apply','rollback']},confirmGo:{type:'boolean'},expectedProfileGeneration:{type:'integer',minimum:0},expectedVersion:{type:'integer',minimum:1},expectedProfileHash:{type:'string',minLength:64,maxLength:64}},additionalProperties:false},annotations:MCP_WRITE},
];
const mcpJson=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers}});
const mcpError=(id,code,message,status=200,headers)=>mcpJson({jsonrpc:'2.0',id,error:{code,message}},status,headers);
const mcpIsObject=value=>!!value&&typeof value==='object'&&!Array.isArray(value);

function mcpBase64UrlBytes(value){
 if(typeof value!=='string'||!/^[A-Za-z0-9_-]*$/.test(value))throw new Error('Invalid base64url');
 const binary=atob(value.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((value.length+3)%4));
 const bytes=new Uint8Array(binary.length);for(let index=0;index<binary.length;index++)bytes[index]=binary.charCodeAt(index);return bytes;
}
const mcpBase64UrlJson=value=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(mcpBase64UrlBytes(value)));
function mcpTeamDomain(value){
 if(typeof value!=='string')return null;
 const domain=value.trim().replace(/\/+$/,'');
 return /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(domain)?domain:null;
}
async function mcpFetchAccessKeys(teamDomain){
 const response=await fetch(teamDomain+'/cdn-cgi/access/certs',{headers:{Accept:'application/json'},redirect:'manual',signal:AbortSignal.timeout(5000)});
 if(!response.ok)throw new Error('Access certs HTTP '+response.status);
 const body=await response.json();if(!mcpIsObject(body)||!Array.isArray(body.keys))throw new Error('Invalid Access certs');
 const keys=new Map();
 for(const jwk of body.keys){
  if(!mcpIsObject(jwk)||jwk.kty!=='RSA'||typeof jwk.kid!=='string'||typeof jwk.n!=='string'||typeof jwk.e!=='string')continue;
  if((jwk.alg!==undefined&&jwk.alg!=='RS256')||(jwk.use!==undefined&&jwk.use!=='sig'))continue;
  try{keys.set(jwk.kid,await crypto.subtle.importKey('jwk',{kty:'RSA',n:jwk.n,e:jwk.e,alg:'RS256',ext:true},{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']));}catch{}
 }
 if(!keys.size)throw new Error('No usable Access signing keys');
 return {keys,fetchedAt:Date.now()};
}
async function mcpAccessKey(teamDomain,kid){
 const cached=mcpJwksCache.get(teamDomain),age=cached?Date.now()-cached.fetchedAt:Infinity;
 if(age<MCP_JWKS_TTL_MS&&cached.keys.has(kid))return cached.keys.get(kid);
 // An unknown kid triggers at most one refresh per retry window (key rotation).
 if(age<MCP_JWKS_RETRY_MS)return null;
 const fresh=await mcpFetchAccessKeys(teamDomain);mcpJwksCache.set(teamDomain,fresh);return fresh.keys.get(kid)||null;
}
// Trust only the signed Cf-Access-Jwt-Assertion header. Identity headers, the
// CF_Authorization cookie and the client's opaque OAuth bearer token are ignored.
// AIR-599: `audience` lets another owner-only route verify the same signed assertion against its own Access application (the `All Workers` AUD); the default is `IPTV MCP`.
async function mcpVerifyAccess(request,env,{audience:audienceOf=null}={}){
 const forbidden={ok:false,status:403,message:'Forbidden'};
 const audienceRaw=audienceOf===null?env.MCP_ACCESS_AUD:audienceOf;
 const teamDomain=mcpTeamDomain(env.MCP_ACCESS_TEAM_DOMAIN),audience=typeof audienceRaw==='string'?audienceRaw.trim():'';
 if(!teamDomain||!/^[A-Za-z0-9_-]{16,256}$/.test(audience))return {ok:false,status:503,message:'MCP authorization is not configured'};
 const token=request.headers.get('Cf-Access-Jwt-Assertion');
 if(!token||token.length>MCP_MAX_JWT_LENGTH)return forbidden;
 const parts=token.split('.');if(parts.length!==3)return forbidden;
 let header,signature;
 try{header=mcpBase64UrlJson(parts[0]);signature=mcpBase64UrlBytes(parts[2]);}catch{return forbidden;}
 if(!mcpIsObject(header)||header.alg!=='RS256'||typeof header.kid!=='string'||!header.kid||header.kid.length>256||!signature.length)return forbidden;
 let key;
 try{key=await mcpAccessKey(teamDomain,header.kid);}catch{return {ok:false,status:503,message:'Access signing keys are unavailable'};}
 if(!key)return forbidden;
 if(!await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,signature,new TextEncoder().encode(parts[0]+'.'+parts[1])))return forbidden;
 let claims;try{claims=mcpBase64UrlJson(parts[1]);}catch{return forbidden;}
 if(!mcpIsObject(claims)||claims.iss!==teamDomain)return forbidden;
 if(!(Array.isArray(claims.aud)?claims.aud:[claims.aud]).includes(audience))return forbidden;
 const now=Math.floor(Date.now()/1000);
 if(typeof claims.exp!=='number'||now-MCP_CLOCK_SKEW_SECONDS>=claims.exp)return forbidden;
 if(claims.nbf!==undefined&&(typeof claims.nbf!=='number'||claims.nbf>now+MCP_CLOCK_SKEW_SECONDS))return forbidden;
 if(claims.iat!==undefined&&(typeof claims.iat!=='number'||claims.iat>now+MCP_CLOCK_SKEW_SECONDS))return forbidden;
 // Managed OAuth forwards a user identity. Service-token assertions have an empty sub.
 if(typeof claims.sub!=='string'||!claims.sub)return forbidden;
 return {ok:true,subject:claims.sub,email:typeof claims.email==='string'?claims.email:null};
}

function mcpMediaType(value){return typeof value==='string'?value.split(';')[0].trim().toLowerCase():'';}
function mcpAcceptsJson(value){
 if(!value)return true;
 return value.split(',').map(mcpMediaType).some(type=>['application/json','application/*','*/*'].includes(type));
}
async function mcpReadBody(request){
 const declared=Number(request.headers.get('Content-Length'));
 if(Number.isFinite(declared)&&declared>MCP_MAX_BODY_BYTES)return null;
 if(!request.body)return new Uint8Array();
 const reader=request.body.getReader(),chunks=[];let size=0;
 for(;;){
  const {done,value}=await reader.read();if(done)break;
  size+=value.byteLength;if(size>MCP_MAX_BODY_BYTES){try{await reader.cancel();}catch{}return null;}
  chunks.push(value);
 }
 const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}return bytes;
}
const mcpToolError=message=>({content:[{type:'text',text:message}],isError:true});
function mcpPayload(httpStatus,body){
 const payload=mcpIsObject(body)?{httpStatus,...body}:{httpStatus,result:body};
 const failed=httpStatus>=500||httpStatus===400||httpStatus===404||httpStatus===409||httpStatus===503;
 return {result:{content:[{type:'text',text:JSON.stringify(payload)}],structuredContent:payload,...(failed?{isError:true}:{})}};
}
async function mcpFromResponse(response){
 let body;try{body=await response.json();}catch{body={error:'Unreadable response'};}
 return mcpPayload(response.status,body);
}
async function mcpDomain(work){
 try{return await mcpFromResponse(await work());}catch(e){return {result:mcpToolError(String(e.message).slice(0,160))};}
}
function mcpEnrichment(env,execution,method,path,body){
 const url=new URL('https://iptv.internal'+path),init={method};
 if(body!==undefined){init.body=JSON.stringify(body);init.headers={'Content-Type':'application/json'};}
 return enrichmentRoute(new Request(url,init),env,url,execution);
}
function mcpRejectFields(name,args,allowed){
 if(Object.keys(args).some(key=>!allowed.includes(key)))return {result:mcpToolError(name+' accepts only'+(allowed.length?' '+allowed.join(', '):' no arguments')+'.')};
 return null;
}
function mcpProbeRead(serverInfo,protocolVersion){
 const report={status:'ok',server:serverInfo.name,version:serverInfo.version,transport:'streamable-http',protocolVersion,authorization:'cloudflare-access-jwt-verified',storage:'not_accessed',sideEffects:'none',time:new Date().toISOString()};
 return {result:{content:[{type:'text',text:JSON.stringify(report)}],structuredContent:report}};
}
async function mcpCallTool(params,protocolVersion,env,execution){
 const args=params.arguments===undefined?{}:params.arguments;
 if(!mcpIsObject(args))return {error:'Invalid params: arguments must be an object'};
 if(params.name==='probe_read'){
  if(Object.keys(args).length)return {result:mcpToolError('probe_read takes no arguments.')};
  return mcpProbeRead(MCP_SERVER_INFO,protocolVersion);
 }
 if(!MCP_TOOLS.some(tool=>tool.name===params.name))return {error:'Unknown tool'};
 if(params.name==='feature_flags'){
  // AIR-233: the allowlisted env bindings only, read by name; no storage, so it answers without a bucket binding.
  const rejected=mcpRejectFields(params.name,args,[]);if(rejected)return rejected;
  const report=featureFlagReport(env);
  return {result:{content:[{type:'text',text:JSON.stringify(report)}],structuredContent:report}};
 }
 if(params.name==='discovery_workflow_rollover'){
  const rejected=mcpRejectFields(params.name,args,['mode','confirmGo','requestId','expectedProgrammeRunId','expectedInstanceId','expectedSeries']);if(rejected)return rejected;
  if(typeof handleDiscoveryRolloverTool!=='function')return {result:mcpToolError('Discovery Workflow rollover operator is unavailable.')};
  try{const replied=await handleDiscoveryRolloverTool(env,args);return mcpPayload(replied.status,replied.body);}
  catch{return {result:mcpToolError('Discovery Workflow rollover unavailable')};}
 }
 if(params.name==='epg_workflow_rollover'){
  const rejected=mcpRejectFields(params.name,args,['mode','confirmGo','requestId','expectedRunKey','expectedEpoch','expectedSeries','expectedInstanceId','expectedRunId','expectedControlRevision']);if(rejected)return rejected;
  if(typeof handleEpgRolloverTool!=='function')return {result:mcpToolError('EPG Workflow rollover operator is unavailable.')};
  try{const replied=await handleEpgRolloverTool(env,args);return mcpPayload(replied.status,replied.body);}
  catch{return {result:mcpToolError('EPG Workflow rollover unavailable')};}
 }
 if(params.name==='taste_profile_store_operator'){
  const rejected=mcpRejectFields(params.name,args,['mode','confirmGo','expectedProfileGeneration','expectedVersion','expectedProfileHash']);if(rejected)return rejected;
  if(typeof handleTasteProfileStoreOperatorTool!=='function')return {result:mcpToolError('Taste profile store operator is unavailable.')};
  try{const replied=await handleTasteProfileStoreOperatorTool(env,args);return mcpPayload(replied.status,replied.body);}
  catch{return {result:mcpToolError('Taste profile store operator unavailable')};}
 }
 if(params.name==='person_search_index_operator'){
  const rejected=mcpRejectFields(params.name,args,['mode','after','limit','pages','passId','confirmGo','requestId','expectedAuthorityGeneration','expectedSchemaVersion','acceptOverReference']);if(rejected)return rejected;
  if(typeof handlePersonSearchIndexOperatorTool!=='function')return {result:mcpToolError('Person search index operator is unavailable.')};
  try{const replied=await handlePersonSearchIndexOperatorTool(env,args);return mcpPayload(replied.status,replied.body);}
  catch{return {result:mcpToolError('Person search index operator unavailable')};}
 }
 if(params.name==='film_localization_diagnose'){
  const rejected=mcpRejectFields(params.name,args,['after']);if(rejected)return rejected;
  if(args.after!==undefined&&(typeof args.after!=='string'||args.after.length>200||!args.after.startsWith('film:')))return {result:mcpToolError('"after" must be a Film id starting with "film:" (at most 200 characters).')};
  if(typeof FilmLocalizationReconciler==='undefined')return {result:mcpToolError('Film localization diagnosis is unavailable.')};
  try{return mcpPayload(200,await FilmLocalizationReconciler.diagnoseLocalizationCohort(env,{after:args.after}));}
  catch(error){return {result:mcpToolError('Film localization diagnosis unavailable'+(error?.code?' ('+error.code+')':''))};}
 }
 if(!env.BUCKET)return {result:mcpToolError('Storage unavailable')};
 const fields={epg_status:[],epg_pipeline_status:['view'],enrichment_schema:[],enrichment_profile:[],enrichment_runner:[],enrichment_queue:[],enrichment_status:[],prediction_queue_overview:[],prediction_film_diagnostics:['filmId','queueMembership'],prediction_pending:['filter','limit','cursor'],ratings_sync_status:[]};
 const rejected=mcpRejectFields(params.name,args,fields[params.name]);if(rejected)return rejected;
 if(params.name==='prediction_queue_overview'||params.name==='prediction_film_diagnostics'||params.name==='prediction_pending'){
  try{
   const now=Date.now();
   if(params.name==='prediction_film_diagnostics'){
    if(typeof args.filmId!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(args.filmId))return {result:mcpToolError('"filmId" must be 1–80 letters, digits, "_" or "-".')};
    if(args.queueMembership!==undefined&&typeof args.queueMembership!=='boolean')return {result:mcpToolError('"queueMembership" must be a boolean.')};
    return mcpPayload(200,predictionFilmDiagnostic(await loadPredictionDiagnosticSnapshot(env,args.filmId,args.queueMembership?{filmMembership:true,now}:null),args.filmId,now));
   }
   if(params.name==='prediction_pending'){
    const query=predictionPendingQuery(args);
    if(query.error)return {result:mcpToolError(query.error)};
    const page=await Promise.resolve(predictionPendingPage(await loadPredictionQueueSnapshot(env),args,now));
    if(page.error)return {result:mcpToolError(page.error)};
    return mcpPayload(200,page);
   }
   return mcpPayload(200,predictionQueueOverview(await loadPredictionDiagnosticSnapshot(env),now));
  }catch{return {result:mcpToolError('Prediction diagnostics unavailable')};}
 }
 if(params.name==='epg_status')return mcpPayload(200,await syncStatus(env));
 if(params.name==='epg_pipeline_status'){
  if(args.view!==undefined&&!['operational','detailed'].includes(args.view))return {result:mcpToolError('"view" must be "operational" or "detailed".')};
  return mcpDomain(()=>mcpEnrichment(env,execution,'GET','/api/enrichment/pipeline/status'+(args.view?'?view='+args.view:'')));
 }
 if(params.name==='enrichment_schema')return mcpDomain(()=>mcpEnrichment(env,execution,'GET','/api/enrichment/schema'));
 if(params.name==='enrichment_profile')return mcpDomain(()=>mcpEnrichment(env,execution,'GET','/api/enrichment/profile'));
 if(params.name==='enrichment_runner')return mcpDomain(()=>mcpEnrichment(env,execution,'GET','/api/enrichment/runner'));
 if(params.name==='enrichment_queue')return mcpDomain(()=>mcpEnrichment(env,execution,'GET','/api/enrichment/queue/status'));
 if(params.name==='enrichment_status')return mcpDomain(()=>mcpEnrichment(env,execution,'GET','/api/enrichment/status'));
 if(params.name==='ratings_sync_status')return mcpPayload(200,await LetterboxdRatings.status(env));
 return {error:'Unknown tool'};
}
// AIR-579. One structured log line per authorized `tools/call`, so a later read of the Worker logs can attribute D1 and R2 load to MCP tools (the request log names only `POST /mcp`).
// The line carries the tool NAME, the outcome and the elapsed time, and nothing else: never an argument, a result, an identity or a header. A name that is not a registered tool is logged as
// `unregistered`, never as the caller's string. It runs after Access verification (an unauthenticated call logs nothing), it never throws into the call and it changes no response.
function mcpLogToolCall(name,outcome,started,publication){
 try{
  const registered=publication.tools.some(tool=>tool.name===name);
  const kind=outcome===null?'failed':outcome.error?'rejected':outcome.result?.isError===true?'tool_error':'ok';
  console.log(JSON.stringify({event:'mcp_tool_call',tool:registered?name:'unregistered',outcome:kind,ms:Math.max(0,Date.now()-started),...(publication.key?{publication:publication.key}:{})}));
 }catch{/* a log line is never part of the call */}
}
// AIR-1093 (ADR 0293), AIR-1235 (ADR 0318): `/mcp` publishes the prediction reads only; the runner tools are retired. MCP_TOOLS stays the registry of the definitions and mcpCallTool branches that /mcp/ops and /mcp/site reuse; the publication refuses
// every other name before mcpCallTool runs.
const MCP_RUNNER_NAMES=new Set(['probe_read','enrichment_runner','enrichment_status','enrichment_queue','enrichment_schema','enrichment_profile']);
// AIR-1083 (ADR 0293): the publication of the exact path `/mcp`. `/mcp/site` and `/mcp/ops` are built by src/mcp-publications.js; the transport below serves all three.
const MCP_RUNNER={key:null,info:MCP_SERVER_INFO,instructions:MCP_INSTRUCTIONS,tools:MCP_TOOLS.filter(tool=>MCP_RUNNER_NAMES.has(tool.name)),authorize:(request,env)=>mcpVerifyAccess(request,env),call:async(params,protocolVersion,env,execution)=>MCP_RUNNER_NAMES.has(params.name)?mcpCallTool(params,protocolVersion,env,execution):{error:'Unknown tool'}};
async function mcpDispatch(message,protocolVersion,env,execution,publication=MCP_RUNNER,access=null){
 const {id,method}=message,params=message.params===undefined?{}:message.params;
 const ok=result=>({jsonrpc:'2.0',id,result}),fail=(code,text)=>({jsonrpc:'2.0',id,error:{code,message:text}});
 if(!mcpIsObject(params))return fail(-32602,'Invalid params');
 if(method==='initialize'){
  if(typeof params.protocolVersion!=='string')return fail(-32602,'Invalid params: protocolVersion is required');
  const negotiated=MCP_PROTOCOL_VERSIONS.includes(params.protocolVersion)?params.protocolVersion:MCP_PROTOCOL_VERSIONS[0];
  return ok({protocolVersion:negotiated,capabilities:{tools:{listChanged:true}},serverInfo:publication.info,instructions:publication.instructions});
 }
 if(method==='ping')return ok({});
 if(method==='tools/list')return ok({tools:publication.tools});
 if(method==='tools/call'){
  if(typeof params.name!=='string'||!params.name)return fail(-32602,'Invalid params: tool name is required');
  const started=Date.now();
  let outcome;
  try{outcome=await publication.call(params,protocolVersion,env,execution,access);}
  catch(error){mcpLogToolCall(params.name,null,started,publication);throw error;}
  mcpLogToolCall(params.name,outcome,started,publication);
  return outcome.error?fail(-32602,outcome.error):ok(outcome.result);
 }
 return fail(-32601,'Method not found');
}
async function mcpRoute(request,env,execution,publication=MCP_RUNNER){
 try{
  // Authorization runs first so that unauthenticated callers learn nothing else.
  const access=await publication.authorize(request,env);
  if(!access.ok)return mcpError(null,access.status===403?-32001:-32603,access.message,access.status);
  if(request.method!=='POST')return mcpError(null,-32000,'Method not allowed',405,{Allow:'POST'});
  const origin=request.headers.get('Origin');
  if(origin&&origin!==new URL(request.url).origin&&!MCP_ALLOWED_ORIGINS.includes(origin))return mcpError(null,-32000,'Origin not allowed',403);
  if(mcpMediaType(request.headers.get('Content-Type'))!=='application/json')return mcpError(null,-32000,'Content-Type must be application/json',415);
  if(!mcpAcceptsJson(request.headers.get('Accept')))return mcpError(null,-32000,'Accept must allow application/json',406);
  const bytes=await mcpReadBody(request);
  if(bytes===null)return mcpError(null,-32000,'Request body too large',413);
  let message;
  try{message=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{return mcpError(null,-32700,'Parse error',400);}
  if(Array.isArray(message))return mcpError(null,-32600,'Batch requests are not supported',400);
  if(!mcpIsObject(message)||message.jsonrpc!=='2.0')return mcpError(null,-32600,'Invalid Request',400);
  if(!('method' in message))return mcpError(null,-32600,('result' in message||'error' in message)?'Unexpected JSON-RPC response':'Invalid Request',400);
  const notification=!('id' in message);
  if(typeof message.method!=='string'||!message.method||(!notification&&!(typeof message.id==='string'||(typeof message.id==='number'&&Number.isFinite(message.id)))))return mcpError(null,-32600,'Invalid Request',400);
  // Without sessions the header is the only record of the negotiated version. A missing
  // header means 2025-03-26 under the 2025-11-25 transport rules, which is unsupported.
  // A plain -32600 (not the 2026-07-28 code -32022) lets dual-era clients fall back to initialize.
  const protocolVersion=request.headers.get('MCP-Protocol-Version');
  if(message.method!=='initialize'&&!MCP_PROTOCOL_VERSIONS.includes(protocolVersion))return mcpError(notification?null:message.id,-32600,(protocolVersion===null?'Missing':'Unsupported')+' MCP-Protocol-Version header. Supported: '+MCP_PROTOCOL_VERSIONS.join(', '),400);
  if(notification)return new Response(null,{status:202,headers:{'Cache-Control':'no-store'}});
  return mcpJson(await mcpDispatch(message,protocolVersion,env,execution,publication,access));
 }catch{return mcpError(null,-32603,'Internal error',500);}
}
