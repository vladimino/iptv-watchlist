// AIR-1084 (ADR 0293): /mcp/ops publishes the operators and diagnostics of /mcp under the same names, schemas, handlers and guards. The module is loaded alone, so another module changes nothing here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {mcpPublicationSources} from '../scripts/mcp-publication-sources.mjs';

const TEAM='https://ops-team.cloudflareaccess.com';
const RUNNER_AUD='a1'.repeat(32),SITE_AUD='b2'.repeat(32),OPS_AUD='c3'.repeat(32),OWNER='owner@example.test';
const signing=await webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const publicJwk={...await webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const fetch=async url=>{assert.equal(String(url),TEAM+'/cdn-cgi/access/certs','only the signing keys are fetched');return Response.json({keys:[publicJwk]});};
const context=vm.createContext({Response,Request,Headers,URL,Date,Map,Set,JSON,TextEncoder,TextDecoder,AbortSignal,atob,crypto:webcrypto,fetch,console:{...console,log:()=>{}},ASSETS:{}});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/prediction-diagnostics.js','src/mcp.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);
const modules=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-ops-'));
fs.copyFileSync('src/mcp-tools/ops.js',path.join(modules,'ops.js'));
vm.runInContext(mcpPublicationSources(modules),context);
fs.rmSync(modules,{recursive:true,force:true});
vm.runInContext(fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),context);

const bucketAccess=[];
const BUCKET=new Proxy({},{get(_,property){bucketAccess.push(String(property));throw new Error('these calls must not touch R2');}});
const env={BUCKET,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:RUNNER_AUD,MCP_SITE_ACCESS_AUD:SITE_AUD,MCP_OPS_ACCESS_AUD:OPS_AUD,ADMIN_OWNER_EMAIL:OWNER};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
async function jwt(claims){
 const now=Math.floor(Date.now()/1000);
 const input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({email:OWNER,exp:now+300,iat:now,nbf:now,iss:TEAM,sub:'owner-identity',type:'app',...claims});
 return input+'.'+Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input))).toString('base64url');
}
const tokens={'/mcp':await jwt({aud:[RUNNER_AUD]}),'/mcp/site':await jwt({aud:[SITE_AUD]}),'/mcp/ops':await jwt({aud:[OPS_AUD]})};
const post=(at,method,params,{token=tokens[at],environment=env}={})=>context.worker.fetch(new Request('https://iptv.example'+at,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','MCP-Protocol-Version':'2025-11-25',...(token?{'Cf-Access-Jwt-Assertion':token}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),environment);
const call=async(at,name,args,options)=>(await post(at,'tools/call',{name,arguments:args},options)).json();
const list=async at=>(await (await post(at,'tools/list')).json()).result.tools;

const DIAGNOSTICS=['prediction_queue_overview','prediction_pending','prediction_film_diagnostics','epg_status','epg_pipeline_status','ratings_sync_status','feature_flags','film_localization_diagnose'];
// [tool, the domain operator its mcpCallTool branch calls, a read call, a write call]
const OPERATORS=[
 ['discovery_workflow_rollover','handleDiscoveryRolloverTool',{mode:'dry_run'},{mode:'apply',confirmGo:true,requestId:'request-1',expectedProgrammeRunId:'run',expectedInstanceId:'discovery_run_0',expectedSeries:0}],
 ['epg_workflow_rollover','handleEpgRolloverTool',{mode:'dry_run'},{mode:'apply',confirmGo:true,requestId:'request-1',expectedRunKey:'2026-11-19',expectedEpoch:1,expectedSeries:2,expectedInstanceId:'epg_20261119_2',expectedRunId:'run',expectedControlRevision:1}],
 ['person_search_index_operator','handlePersonSearchIndexOperatorTool',{mode:'status'},{mode:'apply',confirmGo:true,requestId:'request-1',expectedAuthorityGeneration:1,expectedSchemaVersion:1}],
 ['taste_profile_store_operator','handleTasteProfileStoreOperatorTool',{mode:'status'},{mode:'apply',confirmGo:true,expectedProfileGeneration:1,expectedVersion:1,expectedProfileHash:'a'.repeat(64)}],
];
const NAMES=[...DIAGNOSTICS,...OPERATORS.map(([name])=>name)];

// Exactly these, plus probe_read, with the registry definition (name, description, schema, annotations).
const ops=await list('/mcp/ops'),registry=JSON.parse(vm.runInContext('JSON.stringify(MCP_TOOLS)',context));
// The call `/mcp` made before the cut: the same branch of mcpCallTool.
const direct=async(name,args,environment=env)=>{context.__call={name,args,environment};
 try{const outcome=await vm.runInContext('mcpCallTool({name:__call.name,arguments:__call.args},"2025-11-25",__call.environment,undefined)',context);return JSON.parse(JSON.stringify({jsonrpc:'2.0',id:1,result:outcome.result}));}
 catch{return {jsonrpc:'2.0',id:null,error:{code:-32603,message:'Internal error'}};}// what the transport answers when a branch throws
};
assert.deepEqual(ops.map(tool=>tool.name).sort(),['probe_read',...NAMES].sort());
for(const tool of ops.filter(tool=>tool.name!=='probe_read'))assert.deepEqual(tool,registry.find(item=>item.name===tool.name),tool.name);
// `/mcp/site` does not publish them.
for(const name of NAMES)for(const at of ['/mcp/site']){
 assert.ok(!(await list(at)).some(tool=>tool.name===name),name+' is not listed on '+at);
 assert.deepEqual((await call(at,name,{})).error,{code:-32602,message:'Unknown tool'},name+' on '+at);
}
// AIR-1235: the removed runner tools are on no publication, and the sources hold none of their names as a tool.
for(const name of ['prediction_batch_start','prediction_batch_manifest','prediction_batch_validate','prediction_batch_hold','prediction_batch_submit','prediction_heartbeat','prediction_complete']){
 for(const at of ['/mcp/ops','/mcp/site'])assert.deepEqual((await call(at,name,{})).error,{code:-32602,message:'Unknown tool'},name+' on '+at);
 assert.ok(!registry.some(item=>item.name===name),name+' is not in the registry');
}
assert.ok(!registry.some(item=>item.name.startsWith('enrichment_')),'the enrichment reads are no longer tools');
assert.equal((await post('/mcp','tools/list')).status,404,'/mcp is gone');
assert.doesNotMatch(fs.readFileSync('src/mcp.js','utf8')+fs.readFileSync('src/enrichment.js','utf8'),/ownedBatchManifest|filmManifestPart|mcpBatchCandidate|mcpSubmitItem/);
// Same handler: the answer of the mcpCallTool branch without storage (feature_flags needs none).
const bare={...env,BUCKET:undefined};
for(const name of NAMES){
 assert.deepEqual(await call('/mcp/ops',name,{},{environment:bare}),await direct(name,{},bare),name);
 // The publication refuses a foreign argument before the tool's own checks.
 assert.equal((await call('/mcp/ops',name,{notAnArgument:1},{environment:bare})).result.isError,true,name+' arguments are closed');
}

// Operators: nobody but the owner with the ops audience reaches one, a foreign argument is refused first, and a valid call hands the domain operator the same env and arguments as the branch itself.
const denied=[['no token',null],['Runner audience',tokens['/mcp']],['site audience',tokens['/mcp/site']],['not the owner',await jwt({aud:[OPS_AUD],email:'intruder@example.test'})],['service token',await jwt({aud:[OPS_AUD],sub:''})]];
for(const [name,operator,read,write] of OPERATORS){
 const calls=[];context[operator]=async(received,args)=>{calls.push([received,args]);return {status:409,body:{error:'refused_by_operator'}};};
 for(const [label,token] of denied)for(const args of [read,write]){
  assert.equal((await post('/mcp/ops','tools/call',{name,arguments:args},{token})).status,403,name+' '+label);
 }
 assert.equal((await post('/mcp/ops','tools/call',{name,arguments:write},{environment:{...env,MCP_OPS_ACCESS_AUD:undefined}})).status,503,name+' unconfigured');
 for(const foreign of [{sql:'select 1'},{url:'https://example.com'}])assert.equal((await call('/mcp/ops',name,{...write,...foreign})).result.isError,true);
 assert.equal(calls.length,0,name+': no refused call reaches the operator');
 for(const args of [read,write]){
  const [before,after]=[await direct(name,args),await call('/mcp/ops',name,args)];
  assert.deepEqual(after,before,name);assert.equal(after.result.isError,true,'the operator refusal is returned as is');
  assert.equal(after.result.structuredContent.error,'refused_by_operator');
 }
 assert.equal(calls.length,4);
 for(const [received,args] of calls)assert.equal(received,env);
 assert.equal(JSON.stringify(calls[2][1]),JSON.stringify(write));assert.equal(JSON.stringify(calls[3][1]),JSON.stringify(write));
 delete context[operator];
 assert.match((await call('/mcp/ops',name,read)).result.content[0].text,/unavailable/);
}
assert.deepEqual(bucketAccess,[]);
console.log('MCP ops tools: '+NAMES.length+' tools on /mcp/ops with their registry definitions, handlers and guards');
// AIR-1094 (ADR 0293): the finished operators are gone from every publication and their names are refused before any handler.
for(const [name,handler] of [['watchlist_membership_operator','handleWatchlistMembershipOperatorTool'],['producer_chain_operator','handleProducerChainOperatorTool']]){
 let reached=0;context[handler]=async()=>{reached++;return {status:200,body:{}};};
 for(const at of ['/mcp/site','/mcp/ops']){
  assert.ok(!(await list(at)).some(tool=>tool.name===name),name+' is not listed on '+at);
  assert.deepEqual((await call(at,name,{mode:'status'})).error,{code:-32602,message:'Unknown tool'},name+' on '+at);
 }
 assert.equal(reached,0);delete context[handler];
}
console.log('MCP removed operators: refused on every publication');
