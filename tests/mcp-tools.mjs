import {installViewIndexFixture} from './view-index-fixture.mjs';
import fs from 'node:fs';
import {installArchiveHeadStandin} from '../scripts/discovery-archive-head-standin.mjs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {mcpPublicationSources} from '../scripts/mcp-publication-sources.mjs';
import {webcrypto} from 'node:crypto';
import {MemoryBucket} from './memory-bucket.mjs';

// AIR-1093 (ADR 0293): the moved operators and diagnostics are served by /mcp/ops, under the owner's identity and that path's audience.
const OPS_TOOLS=new Set(['discovery_workflow_rollover','epg_workflow_rollover','person_search_index_operator','taste_profile_store_operator','prediction_queue_overview','prediction_pending','prediction_film_diagnostics','epg_status','epg_pipeline_status','ratings_sync_status','feature_flags','film_localization_diagnose']);
const mcpPath=name=>OPS_TOOLS.has(name)?'/mcp/ops':'/mcp';
const TEAM='https://probe-team.cloudflareaccess.com';
const AUD='a1'.repeat(32);
const SITE='https://iptv.example';
const signing=await webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const publicJwk={...await webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const fetches=[];
const WATCHLIST_HTML='<span class="js-watchlist-count">1</span><div data-component-class="LazyPoster" data-item-name="Heat (1995)" data-item-link="/film/heat-1995/" data-postered-identifier="{&quot;lid&quot;:&quot;film1&quot;}"></div>';
const FILM_HTML='<meta name="description" content="A crew plans a robbery."><span data-tmdb-id="1656"></span><script type="application/ld+json">{"name":"Heat","genre":"Crime","duration":"PT2H50M","director":{"name":"Michael Mann","sameAs":"https://letterboxd.com/director/michael-mann/"},"actor":[{"name":"Al Pacino","sameAs":"https://letterboxd.com/actor/al-pacino/"}]}</script>';
const FILMS_HTML='<span title="1&nbsp;films"></span><li class="griditem"><div data-postered-identifier=\'{&quot;lid&quot;:&quot;film1&quot;}\'></div></li>';
const xmltv=t=>new Date(t).toISOString().replace(/[-:T]/g,'').slice(0,14)+' +0000';
const epgXml=()=>{const start=Date.now()+10*3600000;return `<tv><channel id="c1"><display-name>Кино</display-name></channel><programme channel="c1" start="${xmltv(start)}" stop="${xmltv(start+170*60000)}"><title>Heat (1995)</title></programme></tv>`;};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,atob,encodeURIComponent,decodeURIComponent,crypto:webcrypto,console,setTimeout,ASSETS:{},
 fetch:async url=>{
  const href=String(url);fetches.push(href);
  if(href===TEAM+'/cdn-cgi/access/certs')return Response.json({keys:[publicJwk]});
  if(href==='https://letterboxd.com/fixture/watchlist/')return new Response(WATCHLIST_HTML);
  if(href==='https://letterboxd.com/film/heat-1995/')return new Response(FILM_HTML);
  if(href==='https://letterboxd.com/fixture/films/')return new Response(FILMS_HTML);
  if(href==='https://epg.test/guide.xml')return new Response(epgXml());
  if(href.startsWith('https://query.wikidata.org/sparql'))return Response.json({results:{bindings:[]}});
  throw new Error('Unexpected network access '+href);
 }});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);for(const file of ['src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/ratings-seed.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-versions.js','src/letterboxd-facts.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/prediction-diagnostics.js','src/mcp.js','src/continuation.js','src/worker.js']){
 vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
}
vm.runInContext(mcpPublicationSources(),context);
// The sync tools commit over a bucket with no Discovery D1 domain.
installArchiveHeadStandin(context);
installViewIndexFixture(context);
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
async function accessJwt(){
 const now=Math.floor(Date.now()/1000);
 const input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[AUD],exp:now+300,iat:now,iss:TEAM,email:'owner@example.test',sub:'owner-identity',type:'app'});
 const signature=await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input));
 return input+'.'+Buffer.from(signature).toString('base64url');
}
const jwt=await accessJwt();
const headers={'Content-Type':'application/json',Accept:'application/json','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt};
function env(){return {BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test'};}
const rpc=(id,method,params)=>({jsonrpc:'2.0',id,method,params});
async function tool(environment,name,args,{assertion=jwt,execution={waitUntil(){}}}={}){
 const requestHeaders={...headers};
 if(assertion)requestHeaders['Cf-Access-Jwt-Assertion']=assertion;else delete requestHeaders['Cf-Access-Jwt-Assertion'];
 const response=await context.worker.fetch(new Request(SITE+mcpPath(name),{method:'POST',headers:requestHeaders,body:JSON.stringify(rpc(1,'tools/call',{name,arguments:args}))}),environment,execution);
 const body=await response.json();
 return {response,body};
}
async function httpPost(environment,route,body,{execution={waitUntil(){}}}={}){
 const response=await context.worker.fetch(new Request(SITE+route,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify(body)}),environment,execution);
 return {status:response.status,body:await response.json()};
}
function store(){
 const records=new Map(),etags=new Map();let revision=0;
 const bucket={records,async get(key){return records.has(key)?{etag:etags.get(key),json:async()=>structuredClone(records.get(key))}:null},async put(key,value,options={}){const condition=options.onlyIf;if(condition?.etagDoesNotMatch==='*'&&records.has(key)||condition?.etagMatches&&condition.etagMatches!==etags.get(key))return null;records.set(key,JSON.parse(value));etags.set(key,String(++revision));return {etag:etags.get(key)};},async list({prefix=''}={}){return {objects:[...records.keys()].filter(key=>key.startsWith(prefix)).sort().map(key=>({key})),truncated:false};}};
 return {records,bucket};
}
async function http(environment,path,method,payload){
 const response=await context.worker.fetch(new Request(SITE+path,{method,headers:{'Content-Type':'application/json'},body:payload===undefined?undefined:JSON.stringify(payload)}),environment,{waitUntil(){}});
 return {status:response.status,body:await response.json()};
}
function domain(result){const {httpStatus,...body}=result.structuredContent;return {status:httpStatus,body};}

const readTools=[
 ['epg_status','/api/status','GET'],
 ['epg_pipeline_status','/api/enrichment/pipeline/status','GET'],
 ['enrichment_schema','/api/enrichment/schema','GET'],
 ['enrichment_profile','/api/enrichment/profile','GET'],
 ['enrichment_runner','/api/enrichment/runner','GET'],
 ['enrichment_queue','/api/enrichment/queue/status','GET'],
 ['enrichment_status','/api/enrichment/status','GET'],
];
for(const [name,path,method] of readTools){
 const environment=env();
 const viaHttp=await http(environment,path,method);
 const viaMcp=await tool(env(),name,{});
 assert.equal(viaMcp.response.status,200,name);
 assert.equal(viaMcp.body.error,undefined,name);
 assert.deepEqual(domain(viaMcp.body.result),viaHttp,name);
}
// AIR-430: the pipeline status takes `view`; both values are the HTTP body of the same path, anything else is a tool error and reads nothing.
for(const view of ['operational','detailed']){
 const viaHttp=await http(env(),'/api/enrichment/pipeline/status?view='+view,'GET'),viaMcp=await tool(env(),'epg_pipeline_status',{view});
 assert.equal(viaMcp.response.status,200,view);assert.equal(viaMcp.body.error,undefined,view);
 if(view==='operational'){assert.equal(domain(viaMcp.body.result).body.view,'operational');assert.equal(viaHttp.body.view,'operational');}
 else assert.deepEqual(domain(viaMcp.body.result),await http(env(),'/api/enrichment/pipeline/status','GET'),'detailed is the default body');
}
for(const bad of [{view:'everything'},{view:1},{path:'/api/enrichment/pipeline/status'}])assert.equal((await tool(env(),'epg_pipeline_status',bad)).body.result.isError,true,JSON.stringify(bad));
assert.equal((await tool(env(),'enrichment_profile',{})).body.result.structuredContent.httpStatus,404);
assert.equal((await tool(env(),'enrichment_profile',{})).body.result.isError,true);

const forbidden=[
 ['epg_status',{key:'programme.json'}],
 ['prediction_queue_overview',{key:'enrichment/prediction-queue.json'}],
 ['prediction_film_diagnostics',{filmId:'../secret'}],
 ['prediction_film_diagnostics',{filmId:'film-zz-1',path:'enrichment/films'}],
 ['prediction_film_diagnostics',{filmId:'film-zz-1',queueMembership:'yes'}],
 ['prediction_pending',{limit:100}],
 ['prediction_pending',{limit:1,cursor:'not-a-cursor'}],
 ['prediction_pending',{limit:1,prefix:'enrichment/'}],
 ['film_localization_diagnose',{limit:5}],
 ['film_localization_diagnose',{after:'person:x'}],
 ['film_localization_diagnose',{after:'film:'+'x'.repeat(200)}],
 ['film_localization_diagnose',{after:7}],
];
for(const [name,args] of forbidden){
 fetches.length=0;
 const environment=env();
 const outcome=await tool(environment,name,args);
 assert.equal(outcome.body.result.isError,true,name);
 assert.equal(environment.BUCKET.objects.size,0,name);
 assert.deepEqual(fetches.filter(url=>url!==TEAM+'/cdn-cgi/access/certs'),[],name);
}
// AIR-452 (ADR 0167): the retired one-film v5 tools are unknown tools. A call is a JSON-RPC error, not a tool result, and reads or writes nothing, with or without arguments.
const RETIRED_TOOLS=[['prediction_start',{trigger:'scheduled'}],['prediction_next',{runId:'run-1'}],['prediction_submit',{runId:'run-1',items:[{filmId:'film-1',failure:{kind:'parse_error'}}]}],['prediction_validate',{prediction:{}}],
 // AIR-971: tools removed from the registry are unknown too, rejected before any handler.
 ['probe_echo',{text:'x'}],['film_localization_repair',{mode:'preflight'}],['epg_sync_start',{}],['epg_sync_step',{runId:'run-1'}],['film_search_backfill',{mode:'status'}],['letterboxd_claim_backfill',{mode:'dry_run'}],['prediction_hot_parity',{}],
 // AIR-1235 (ADR 0318): the MCP surface of the Scheduled Task runner.
 ['prediction_batch_start',{trigger:'scheduled',taskId:'task00'}],['prediction_batch_manifest',{runId:'run-1'}],['prediction_batch_validate',{items:[{filmId:'f',prediction:{}}]}],['prediction_batch_hold',{runId:'run-1',epoch:1,items:[{filmId:'f'}]}],['prediction_batch_submit',{runId:'run-1',epoch:1,items:[{filmId:'f'}]}],['prediction_heartbeat',{runId:'run-1'}],['prediction_complete',{runId:'run-1'}]];
for(const [name,args] of RETIRED_TOOLS){
 const touched=[],environment={BUCKET:{async get(key){touched.push('get '+key);return null;},async put(key){touched.push('put '+key);return {etag:'1'};},async head(key){touched.push('head '+key);return null;},async list(){touched.push('list');return {objects:[],truncated:false};},async delete(key){touched.push('delete '+key);}},MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test'};
 for(const given of [args,{}]){
  fetches.length=0;
  const outcome=await tool(environment,name,given);
  assert.equal(outcome.response.status,200,name);assert.equal(outcome.body.result,undefined,name);
  assert.deepEqual(outcome.body.error,{code:-32602,message:'Unknown tool'},name);
  assert.deepEqual(fetches.filter(url=>url!==TEAM+'/cdn-cgi/access/certs'),[],name);
 }
 assert.deepEqual(touched,[],name+' touches no storage');
 assert.equal((await tool(environment,name,args,{assertion:null})).response.status,403,name+' is still behind the Access JWT');
}
// The retired HTTP routes are gone: 404, and nothing is read or written.
for(const route of ['start','next','submit']){
 const touched=[],environment={BUCKET:{async get(key){touched.push('get '+key);return null;},async put(key){touched.push('put '+key);return {etag:'1'};},async head(key){touched.push('head '+key);return null;},async list(){touched.push('list');return {objects:[],truncated:false};},async delete(key){touched.push('delete '+key);}}};
 const body=route==='start'?{scope:'watchlist_all',mode:'queued',trigger:'scheduled'}:route==='next'?{runId:'run-1',batchSize:1}:{runId:'run-1',items:[{filmId:'film-1',failure:{kind:'parse_error'}}]};
 const answer=await http(environment,'/api/enrichment/'+route,'POST',body);
 assert.deepEqual(answer,{status:404,body:{error:'Not found'}},route);
 assert.deepEqual(touched,[],route+' touches no storage');
}

const mismatch=await httpPost(env(),'/api/sync/epg',{runId:'missing-run'});
assert.deepEqual(mismatch,{status:409,body:{error:'Run id mismatch'}});
const anonymous=await tool(env(),'enrichment_status',{},{assertion:null});
assert.equal(anonymous.response.status,403);
assert.equal(anonymous.body.error.code,-32001);

const listed=await context.worker.fetch(new Request(SITE+'/mcp',{method:'POST',headers,body:JSON.stringify(rpc(2,'tools/list',{}))}),env());
const runnerTools=(await listed.json()).result.tools;
assert.deepEqual(runnerTools.map(item=>item.name).sort(),['probe_read','enrichment_runner','enrichment_status','enrichment_queue','enrichment_schema','enrichment_profile'].sort());
const opsTools=(await (await context.worker.fetch(new Request(SITE+'/mcp/ops',{method:'POST',headers,body:JSON.stringify(rpc(2,'tools/list',{}))}),env())).json()).result.tools;
assert.deepEqual(opsTools.map(item=>item.name).sort(),['probe_read',...OPS_TOOLS].sort());
const tools=[...runnerTools,...opsTools.filter(item=>item.name!=='probe_read')];
for(const tool of tools){
 assert.equal(tool.inputSchema.additionalProperties,false,tool.name);
 const properties=JSON.stringify(tool.inputSchema.properties||{});
 assert.doesNotMatch(properties,/"url"|"key"|"path"|"prefix"|"bucket"/,tool.name);
}
assert.equal(tools.find(item=>item.name==='enrichment_status').annotations.readOnlyHint,true);
// AIR-452: the retired v5 tools are not listed; every batch v2 tool and the shared heartbeat and completion stay.
const toolNames=tools.map(item=>item.name);
for(const name of ['prediction_start','prediction_next','prediction_submit','prediction_validate'])assert.ok(!toolNames.includes(name),name+' is retired');
for(const name of ['enrichment_schema','enrichment_runner','enrichment_status','prediction_queue_overview','prediction_film_diagnostics','prediction_pending'])assert.ok(toolNames.includes(name),name+' stays');
assert.ok(!toolNames.some(name=>/^prediction_(batch_|heartbeat|complete)/.test(name)),'no runner tool is published');
assert.equal(new Set(toolNames).size,toolNames.length,'each tool is listed once');
for(const name of ['prediction_queue_overview','prediction_film_diagnostics','prediction_pending']){
 assert.equal(tools.find(item=>item.name===name).annotations.readOnlyHint,true,name);
 assert.equal(tools.find(item=>item.name===name).annotations.destructiveHint,false,name);
 assert.equal(tools.find(item=>item.name===name).annotations.openWorldHint,false,name);
}
for(const name of ['discovery_workflow_rollover','epg_workflow_rollover']){
 assert.equal(tools.find(item=>item.name===name).annotations.readOnlyHint,false,name);
}
// AIR-537: the owner-only Film/Person prepared-to-open operator is retired; neither the listing nor the instructions may name it.
assert.equal(tools.some(item=>item.name==='film_person_open_handoff'),false,'film_person_open_handoff is not listed');

const background=[];
const execution={waitUntil(work){background.push(Promise.resolve(work));},exports:{DiscoveryContinuation:{async fetch(){return Response.json({ok:true});}}}};
const sync=store();
const syncEnv={BUCKET:sync.bucket,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test',LETTERBOXD_USERNAME:'fixture',EPG_XML_URL:'https://epg.test/guide.xml',METADATA_CACHE_DB_OPTIONAL:'standin'}; // ADR 0162: no D1 binding here, so the explicit local metadata-cache stand-in
const syncStart=await httpPost(syncEnv,'/api/sync/start',{},{execution});
assert.equal(syncStart.status,200);
assert.equal(syncStart.body.stage,'epg','AIR-820: the metadata stage is retired');
assert.equal(syncStart.body.remaining,0);
const syncRunId=syncStart.body.runId;
assert.equal((await httpPost(syncEnv,'/api/sync/start',{},{execution})).body.runId,syncRunId);
// AIR-558: this world has no D1 ratings domain, and a Letterboxd projection into the view index now refuses unless RatingsD1 owns it; stand in a domain that owns nothing else and accepts the projection.
vm.runInContext("globalThis.RatingsD1={ratingsMutableKey:()=>false,ratingsReady:async()=>false,readOwned:async()=>({owned:false}),casOwned:async()=>({owned:false}),projectView:async()=>({owned:true,changed:0}),putOwned:async()=>({owned:false}),routeRead:async()=>({handled:false}),ratingsGate:async()=>({ok:true}),readRatingsAuthority:async()=>({ready:false,mode:'r2'})}",context);
const committed=await httpPost(syncEnv,'/api/sync/epg',{runId:syncRunId},{execution});
assert.equal(committed.status,200,JSON.stringify(committed.body));
assert.equal(committed.body.stage,'complete');
assert.equal(committed.body.discovery.state,'paused');
assert.equal(committed.body.discovery.reason,'delegated');
assert.equal(committed.body.discovery.remainingChunks,12);
assert.equal(committed.body.discovery.nextAction,'wait');
assert.equal(background.length,0,'the EPG commit does not dispatch a discovery hop');
// AIR-151: the commit step leaves a diagnostics entry with the epg_commit branch and the queued contract.
const commitEntry=sync.records.get('epg/resolver-continuation-diagnostics.json').recent[0];
assert.equal(commitEntry.caller,'http');
assert.equal(commitEntry.route,'/api/sync/epg');
assert.equal(commitEntry.branch,'epg_commit');
assert.equal(commitEntry.runStage,'epg');
assert.equal(commitEntry.phase,'completed');
assert.equal(commitEntry.discovery.reason,'delegated');
assert.equal(commitEntry.discovery.remainingChunks,12);
assert.equal(commitEntry.discovery.nextAction,'wait');
const programme=sync.records.get('programme.json');
assert.equal(programme.watchlistCount,1);
assert.equal(programme.films[0].shows.length,1);
assert.ok([...sync.records.keys()].some(key=>key.startsWith('events/items/')));
const letterboxdCalls=fetches.filter(href=>href.includes('letterboxd.com')).length;
const follow=await httpPost(syncEnv,'/api/sync/epg',{runId:syncRunId},{execution});
assert.equal(follow.status,200,JSON.stringify(follow.body));
assert.equal(follow.body.stage,'complete');
assert.equal(follow.body.discovery.nextAction,'wait');
assert.equal(follow.body.discovery.reason,'delegated');
assert.equal(follow.body.delegated,true);
assert.equal(fetches.filter(href=>href.includes('letterboxd.com')).length,letterboxdCalls,'discovery does not retry Letterboxd');
assert.equal(background.length,0);
vm.runInContext('delete globalThis.RatingsD1',context);

const predictionFields=Object.fromEntries(Object.entries(vm.runInContext('EXECUTION',context)).map(([key,values])=>[key,values.includes('unknown')?'unknown':values[0]]));
const fingerprint={fingerprintSchemaVersion:2,plotMechanics:['investigation'],execution:predictionFields,moodLabels:['мрачный','напряжённый'],strengths:['A causal puzzle'],risks:['Mixed payoff'],confidence:'medium',sourceBasis:'model_knowledge',sourceRefs:['model_knowledge']};
const prediction={predictedRating:3.5,probability4Plus:.45,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
// AIR-152: a schema rejection names the field through the MCP result; the contract is published by enrichment_schema.
const schemaTool=await tool(env(),'enrichment_schema',{});
assert.equal(schemaTool.body.result.structuredContent.contract.version,1);
assert.deepEqual(schemaTool.body.result.structuredContent.contract.fingerprint.rules.execution.fields.payoff,['weak','mixed','strong','unknown']);
assert.ok(schemaTool.body.result.structuredContent.contract.issueCodes.includes('invalid_enum'));
assert.doesNotMatch(JSON.stringify(schemaTool.body.result.structuredContent),/prediction_validate|prediction_submit\b|prediction_next|prediction_start\b/,'the schema names no retired tool');
// The runner contract names batch v2 only.
const runnerTool=domain((await tool(env(),'enrichment_runner',{})).body.result).body;
assert.equal(runnerTool.protocol,'batch_v2');assert.deepEqual(runnerTool.retiredProtocols,['v5']);assert.equal(runnerTool.batchRunner.start,'/api/enrichment/batch/start');
assert.doesNotMatch(JSON.stringify(runnerTool),/enrichment\/(?:start|next|submit)\b|next\/submit|maxBatchFilms|modelBatching/,'no retired route or v5 field');
const diagnosticNow=Date.now();
const diagnosticIds=['film-zz-1','film-zz-2','film-zz-3','film-zz-4','film-zz-5'];
const diagnosticRetries=Object.fromEntries(diagnosticIds.map(id=>[id,{kind:id==='film-zz-2'?'Error: Bearer CANARY-TOKEN stack':'validation_error',scope:'item',attempts:2,failedAt:diagnosticNow-1000,retryAt:diagnosticNow+3600000,lastRunId:'run-zz-retry'}]));
diagnosticRetries['film-zz-3'].validation={stage:'fingerprint_schema',reportedBy:'worker',issues:[{path:'fingerprint.execution.hero_vulnerability',code:'invalid_enum'},{path:'fingerprint.strengths CANARY-TEXT',code:'too_long'},{path:'prediction.mainRisk',code:'CANARY-CODE'}]};
const diagnosticRecords=new Map(Object.entries({
 'enrichment/prediction-queue.json':{schemaVersion:3,profileVersion:3,profileHash:'hash-zz',programmeRunId:'run-zz',refreshedAt:'2026-10-24T08:00:00.000Z',hotPending:diagnosticIds,coldPending:[],pending:diagnosticIds,priorityCount:5,retries:diagnosticRetries},
 'enrichment/profile/current.json':{version:3,profileHash:'hash-zz',updatedAt:'2026-10-24T07:00:00.000Z',profile:'CANARY-PROFILE-TEXT'},
 'enrichment/view-index.json':{},
 'programme.json':{runId:'run-zz',films:[]},
 'epg/discovered-films.json':{},
 'epg/published-generation.json':{programmeRunId:'run-zz',phase:'published'},
 'enrichment/films/film-zz-1/fingerprint.json':{fingerprintSchemaVersion:2,fingerprintHash:'fp-zz',plotMechanics:['CANARY-PLOT'.repeat(2000)]},
 'enrichment/films/film-zz-1/predictions.json':{current:{tasteProfileVersion:2,tasteProfileHash:'old-hash',fingerprintHash:'fp-zz',fingerprintSchemaVersion:2,predictionPromptVersion:1,mainRisk:'CANARY-RISK'}},
}));
const diagnosticGets=[],diagnosticPuts=[],diagnosticLists=[];
const diagnosticBucket={async get(key){diagnosticGets.push(key);const value=diagnosticRecords.get(key);return value?{json:async()=>structuredClone(value)}:null;},async put(key){diagnosticPuts.push(key);},async list(options){diagnosticLists.push(options||{});return {objects:[],truncated:false};}};
const diagnosticEnv={BUCKET:diagnosticBucket,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test'};
const denied=[];
const sealedBucket={async get(){denied.push('get');},async put(){denied.push('put');},async list(){denied.push('list');}};
const anonymousDiagnostic=await tool({BUCKET:sealedBucket,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test'},'prediction_queue_overview',{},{assertion:null});
assert.equal(anonymousDiagnostic.response.status,403);
assert.deepEqual(denied,[]);
// AIR-683: the Film localization diagnosis is owner-only like its siblings and needs D1 only: no R2 read or write, and a missing or unproven Film/Person authority is a tool error, never a report.
const anonymousDiagnose=await tool({BUCKET:sealedBucket,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test'},'film_localization_diagnose',{},{assertion:null});
assert.equal(anonymousDiagnose.response.status,403);assert.deepEqual(denied,[]);
const diagnoseNoDb=await tool({BUCKET:sealedBucket,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test'},'film_localization_diagnose',{});
assert.equal(diagnoseNoDb.body.result.isError,true);assert.match(diagnoseNoDb.body.result.content[0].text,/Film localization diagnosis/);assert.deepEqual(denied,[],'the diagnosis never touches R2');
const diagnosticOverview=await tool(diagnosticEnv,'prediction_queue_overview',{});
assert.equal(diagnosticOverview.body.result.isError,undefined);
// AIR-892: without the computed reader no queue fact exists. The stored queue document of the retired runner (five deferred films, retry records) is never read,
// so nothing of it is reported; the record facts (profile, prediction) still are.
assert.equal(diagnosticOverview.body.result.structuredContent.state,'unavailable');
assert.equal(diagnosticOverview.body.result.structuredContent.cause,'queue_not_recorded');
assert.deepEqual(diagnosticOverview.body.result.structuredContent.pending,{total:null,hot:null,cold:null,eligibleNow:null,deferredByRetry:null,retryExhausted:null,nextRetryAt:null});
assert.equal(diagnosticOverview.body.result.structuredContent.atomic,false);
assert.ok(diagnosticGets.length>0&&diagnosticGets.length<=12,diagnosticGets.join(','));
assert.ok(diagnosticGets.every(key=>!key.includes('/films/')&&!key.includes('prediction-queue')),diagnosticGets.join(','));
diagnosticGets.length=0;
const diagnosticFilm=await tool(diagnosticEnv,'prediction_film_diagnostics',{filmId:'film-zz-1'});
assert.equal(diagnosticFilm.body.result.structuredContent.lane,'unknown');
assert.equal(diagnosticFilm.body.result.structuredContent.eligibleNow,null);
assert.equal(diagnosticFilm.body.result.structuredContent.cause,'no_queue_document');
assert.equal(diagnosticFilm.body.result.structuredContent.prediction.cause,'profile_changed');
assert.equal(diagnosticFilm.body.result.structuredContent.prediction.stale,true);
assert.deepEqual(diagnosticFilm.body.result.structuredContent.retry,{classification:'unknown',scope:null,attempts:null,failedAt:null,retryAt:null,lastRunId:null,validation:null});
assert.ok(diagnosticGets.every(key=>!key.includes('prediction-queue')),diagnosticGets.join(','));
const diagnosticPage=await tool(diagnosticEnv,'prediction_pending',{filter:'eligible',limit:20});
assert.deepEqual(diagnosticPage.body.result.structuredContent.items,[]);
// AIR-892: the pending page never reads the queue document, so this stored one (with five deferred films) yields no rows. The computed page is covered by tests/film-prediction-computed-diagnostics.mjs.
diagnosticGets.length=0;
const diagnosticDeferred=await tool(diagnosticEnv,'prediction_pending',{filter:'deferred',limit:2});
assert.equal(diagnosticDeferred.body.result.isError,undefined);
assert.deepEqual(diagnosticDeferred.body.result.structuredContent.items,[]);
assert.equal(diagnosticDeferred.body.result.structuredContent.status,'unavailable');
assert.equal(diagnosticDeferred.body.result.structuredContent.cause,'queue_not_recorded');
assert.deepEqual(diagnosticGets,[],'the pending page reads no object');
const diagnosticReport=JSON.stringify([diagnosticOverview.body.result.structuredContent,diagnosticFilm.body.result.structuredContent,diagnosticDeferred.body.result.structuredContent]);
assert.doesNotMatch(diagnosticReport,/CANARY|Bearer|plotMechanics|mainRisk|enrichment\/|\.json/);
assert.ok(diagnosticReport.length<8000);
assert.equal(diagnosticPuts.length,0);
assert.equal(diagnosticLists.length,0);
assert.ok(diagnosticGets.length<=70,diagnosticGets.join(','));
assert.ok(diagnosticGets.every(key=>/^(enrichment\/prediction-queue\.json|enrichment\/profile\/current\.json|enrichment\/view-index\.json|programme\.json|epg\/discovered-films\.json|epg\/published-generation\.json|epg\/generations\/run-zz\/(?:programme|discovered-films)\.json|enrichment\/films\/film-zz-[1-5]\/(?:fingerprint|predictions)\.json)$/.test(key)),diagnosticGets.join(','));

console.log('MCP tools: read tools match the HTTP contracts, rejected arguments do not write or fetch, the retired v5 tools and routes are unknown and touch nothing, write tools stay behind the Access JWT, the removed runner tools are unknown, and the local EPG lifecycle passes');
