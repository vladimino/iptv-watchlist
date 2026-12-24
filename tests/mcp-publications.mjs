// AIR-1083 (ADR 0293): the three MCP publications. `/mcp` answers byte for byte its golden files (the Predictions Runner since AIR-1093; regenerate only for an intended change of `/mcp` with
// UPDATE_MCP_GOLDEN=1 node tests/mcp-publications.mjs). `/mcp/site` and `/mcp/ops` need their own Access audience and the owner, and publish only probe_read plus what a module registers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {mcpPublicationSources} from '../scripts/mcp-publication-sources.mjs';

const TEAM='https://publications-team.cloudflareaccess.com';
const RUNNER_AUD='a1'.repeat(32),SITE_AUD='b2'.repeat(32),OPS_AUD='c3'.repeat(32),OWNER='owner@example.test';
const HOST='https://iptv.example';
const signing=await webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const publicJwk={...await webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const fetch=async url=>{assert.equal(String(url),TEAM+'/cdn-cgi/access/certs','only the signing keys are fetched');return Response.json({keys:[publicJwk]});};
const BUCKET=new Proxy({},{get(_,property){throw new Error('these calls must not touch R2: '+String(property));}});
// `/mcp` is configured exactly as in tests/mcp.mjs; the owner variable and the two new audiences are what the new paths add.
const env={BUCKET,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:RUNNER_AUD,MCP_SITE_ACCESS_AUD:SITE_AUD,MCP_OPS_ACCESS_AUD:OPS_AUD,ADMIN_OWNER_EMAIL:' Owner@Example.Test '};

// The exact tool lists below are asserted against the foundation alone (no module), so a new file of src/mcp-tools/ never edits this test. The real modules are checked at the end.
const NO_MODULES='tests/fixtures/no-mcp-tool-modules';
assert.equal(fs.existsSync(NO_MODULES),false);
const lines=[];
const load=modules=>{
const context=vm.createContext({Response,Request,Headers,URL,Date,Map,Set,JSON,TextEncoder,TextDecoder,AbortSignal,atob,crypto:webcrypto,fetch,console:{...console,log:line=>lines.push(String(line))},ASSETS:{}});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/prediction-diagnostics.js','src/mcp.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);
vm.runInContext(mcpPublicationSources(modules),context);
vm.runInContext(fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),context);
return context;
};
const context=load(NO_MODULES);

const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
async function jwt(claims={}){
 const now=Math.floor(Date.now()/1000);
 const input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[SITE_AUD],email:OWNER,exp:now+300,iat:now,nbf:now,iss:TEAM,sub:'owner-identity',type:'app',...claims});
 return input+'.'+Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input))).toString('base64url');
}
const tokens={'/mcp':await jwt({aud:[RUNNER_AUD]}),'/mcp/site':await jwt(),'/mcp/ops':await jwt({aud:[OPS_AUD]})};
const post=(at,message,{token=tokens[at],environment=env}={})=>context.worker.fetch(new Request(HOST+at,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25',...(token?{'Cf-Access-Jwt-Assertion':token}:{})},body:JSON.stringify(message)}),environment);
const rpc=(id,method,params)=>({jsonrpc:'2.0',id,method,...(params===undefined?{}:{params})});
const call=async(at,name,args,options)=>(await post(at,rpc(9,'tools/call',{name,arguments:args}),options)).json();

// `/mcp` answers byte for byte its golden files: since the AIR-1093 cut, the Predictions Runner only.
for(const [file,message] of [['initialize',rpc(1,'initialize',{protocolVersion:'2025-11-25'})],['tools-list',rpc(2,'tools/list')]]){
 const at='tests/fixtures/mcp-runner-golden/'+file+'.json',actual=await (await post('/mcp',message)).text();
 if(process.env.UPDATE_MCP_GOLDEN==='1')fs.writeFileSync(at,actual);
 assert.equal(actual,fs.readFileSync(at,'utf8'),'/mcp '+file+' changed');
}
const runnerProbe=(await call('/mcp','probe_read',{})).result.structuredContent;
assert.deepEqual({...runnerProbe,time:'t'},{status:'ok',server:'iptv-watchlist-probe',version:'0.4.0',transport:'streamable-http',protocolVersion:'2025-11-25',authorization:'cloudflare-access-jwt-verified',storage:'not_accessed',sideEffects:'none',time:'t'});
// `/mcp` needs no owner variable and no new audience.
assert.equal((await post('/mcp',rpc(1,'ping'),{environment:{BUCKET,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:RUNNER_AUD}})).status,200);

const PATHS={'/mcp/site':{key:'site',variable:'MCP_SITE_ACCESS_AUD',aud:SITE_AUD,other:OPS_AUD},'/mcp/ops':{key:'ops',variable:'MCP_OPS_ACCESS_AUD',aud:OPS_AUD,other:SITE_AUD}};
for(const [at,{key,variable,aud,other}] of Object.entries(PATHS)){
 const init=(await (await post(at,rpc(1,'initialize',{protocolVersion:'2025-11-25'}))).json()).result;
 assert.equal(init.serverInfo.name,'iptv-watchlist-'+key);assert.match(init.instructions,/probe_read only tests the connection/);
 assert.deepEqual((await (await post(at,rpc(2,'tools/list'))).json()).result.tools.map(tool=>tool.name),['probe_read']);
 const probe=(await call(at,'probe_read',{})).result.structuredContent;
 assert.equal(probe.server,'iptv-watchlist-'+key);assert.equal(probe.storage,'not_accessed');
 assert.equal((await call(at,'probe_read',{x:1})).result.isError,true,'arguments are closed');

 // Wrong audience (the Runner's, the other path's, an unrelated one) and a non-owner identity are refused.
 for(const claims of [{aud:[RUNNER_AUD]},{aud:[other]},{aud:['d4'.repeat(32)]},{aud:[aud],email:'intruder@example.test'},{aud:[aud],email:undefined},{aud:[aud],sub:''}]){
  const response=await post(at,rpc(3,'tools/list'),{token:await jwt(claims)});
  assert.equal(response.status,403,at+' '+JSON.stringify(claims));assert.equal((await response.json()).result,undefined);
 }
 assert.equal((await post(at,rpc(3,'tools/list'),{token:null})).status,403);
 // Missing configuration refuses every request, the owner with a `/mcp` token included: an unset audience never falls back to MCP_ACCESS_AUD.
 for(const patch of [{[variable]:undefined},{[variable]:' '},{[variable]:'short'},{ADMIN_OWNER_EMAIL:undefined},{ADMIN_OWNER_EMAIL:'  '},{MCP_ACCESS_TEAM_DOMAIN:undefined}]){
  for(const token of [tokens[at],tokens['/mcp'],null]){
   const response=await post(at,rpc(4,'tools/call',{name:'probe_read',arguments:{}}),{token,environment:{...env,...patch}});
   assert.equal(response.status,503,at+' '+JSON.stringify(patch));
   assert.deepEqual(await response.json(),{jsonrpc:'2.0',id:null,error:{code:-32603,message:'MCP authorization is not configured'}});
  }
 }
 // An unknown tool, and every tool of the `/mcp` publication but probe_read, is unknown here and never runs.
 const runnerNames=JSON.parse(fs.readFileSync('tests/fixtures/mcp-runner-golden/tools-list.json','utf8')).result.tools.map(tool=>tool.name);
 for(const name of ['no_such_tool',...runnerNames.filter(name=>name!=='probe_read')])assert.deepEqual((await call(at,name,{})).error,{code:-32602,message:'Unknown tool'},at+' '+name);
 assert.equal((await post(at+'/',rpc(1,'ping'))).status,404,'only the exact path');
 lines.length=0;await call(at,'probe_read',{});
 const logged=lines.filter(line=>line.startsWith('{"event":"mcp_tool_call"')).map(line=>JSON.parse(line));
 assert.equal(logged.length,1);assert.equal(logged[0].publication,key);assert.equal(logged[0].tool,'probe_read');
}
const nonPost=await context.worker.fetch(new Request(HOST+'/mcp/site',{headers:{'Cf-Access-Jwt-Assertion':tokens['/mcp/site']}}),env);
assert.equal(nonPost.status,405);

// The module pattern: a file of the modules directory is bundled in its own scope and publishes on one path only, with closed arguments and the verified principal.
const modules=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-tools-'));
const moduleSource=name=>`const DEFINITION={name:'${name}',title:'T',description:'D',inputSchema:{type:'object',properties:{q:{type:'string'}},additionalProperties:false},annotations:MCP_READ};
mcpPublish('/mcp/ops',{instructions:'${name} is a fixture.',tools:[{definition:DEFINITION,handler:(args,{principal})=>({result:{content:[{type:'text',text:JSON.stringify({args,principal})}]}})}]});`;
for(const name of ['fixture_one','fixture_two'])fs.writeFileSync(path.join(modules,name+'.js'),moduleSource(name));
const bundled=mcpPublicationSources(modules);
const registry=mcpPublicationSources(path.join(modules,'absent'));
assert.ok(bundled.startsWith(registry),'the registry comes first');
vm.runInContext(bundled.slice(registry.length),context);
fs.rmSync(modules,{recursive:true,force:true});
assert.deepEqual((await (await post('/mcp/ops',rpc(2,'tools/list'))).json()).result.tools.map(tool=>tool.name),['probe_read','fixture_one','fixture_two']);
assert.deepEqual(JSON.parse((await call('/mcp/ops','fixture_one',{q:'x'})).result.content[0].text),{args:{q:'x'},principal:{email:OWNER,subject:'owner-identity'}});
assert.equal((await call('/mcp/ops','fixture_one',{other:1})).result.isError,true);
for(const at of ['/mcp','/mcp/site'])assert.deepEqual((await call(at,'fixture_one',{})).error,{code:-32602,message:'Unknown tool'},'a tool of ops is not callable on '+at);
for(const [published,message] of [[`'/mcp/ops',{tools:[{definition:{name:'probe_read'},handler:()=>({})}]}`,/published twice/],[`'/mcp/ops',{tools:[{definition:{name:'open',inputSchema:{type:'object'},annotations:{}},handler:()=>({})}]}`,/closed inputSchema/],[`'/mcp',{tools:[]}`,/Unknown MCP publication/]])assert.throws(()=>vm.runInContext('mcpPublish('+published+')',context),message);

// The real modules of src/mcp-tools/ load and keep the invariants, whatever they publish: probe_read stays, names are unique per path, and `/mcp` is untouched.
const real=load();
const listed=async at=>(await (await real.worker.fetch(new Request(HOST+at,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':tokens[at]},body:JSON.stringify(rpc(2,'tools/list'))}),env)).text());
assert.equal(await listed('/mcp'),fs.readFileSync('tests/fixtures/mcp-runner-golden/tools-list.json','utf8'),'a module never changes /mcp');
for(const at of Object.keys(PATHS)){
 const names=JSON.parse(await listed(at)).result.tools.map(tool=>tool.name);
 assert.ok(names.includes('probe_read'),at+' publishes probe_read');assert.equal(new Set(names).size,names.length,at+' names are unique');
}

console.log('MCP publications: /mcp unchanged; /mcp/site and /mcp/ops closed without their audience and the owner; module registration scoped per path');
