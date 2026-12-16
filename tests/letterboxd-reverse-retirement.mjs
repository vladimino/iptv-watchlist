// AIR-959 / ADR 0256 decision 6: acceptance proof that the dormant reverse-only Letterboxd surface is retired, on the BUILT Worker (offline: no network, in-memory recorders).
// (1) the old owner route `/api/admin/letterboxd/reverse-verification` is an ordinary unknown admin path for an authenticated owner: GET -> 404 not_found, POST -> 405; neither
//     touches D1/R2 (so no cooldown or other row is written) and neither makes any upstream request (only the Access certs fetch of the JWT check is allowed);
// (2) no source file, the build script or the bundle names the reverse-only entry points or grants; the retired files are gone;
// (3) the shared pieces the retirement must keep are still present and bundled: the page parser `pageEvidence`, the cooldown coordinator, the typed S3 evidence family.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8'});
assert.equal(built.status,0,built.stderr);
const bundle=fs.readFileSync('dist/server/index.js','utf8');

// ---- (2) absence ----
for(const file of ['src/letterboxd-reverse-resolve.js','src/letterboxd-reverse-transport.js','src/letterboxd-reverse-verification.js','src/admin/letterboxd-reverse-verification.js'])
 assert.equal(fs.existsSync(file),false,file+' is retired');
const RETIRED=/adminReverseVerificationRoute|reverse-verification|REVERSE_VERIFICATION_GRANT|REVERSE_SEARCH_DIAGNOSTIC_GRANT|createReverseTransport|createReverseAcquire|classifyReverseAnswer|searchFilmPaths|REVERSE_TRANSPORT_OPERATION_MS|letterboxd_reverse_verification/;
const sources=['build.mjs',...fs.readdirSync('src',{recursive:true}).filter(name=>String(name).endsWith('.js')).map(name=>path.join('src',String(name))),...fs.readdirSync('public').filter(name=>name.endsWith('.js')||name.endsWith('.html')).map(name=>path.join('public',name))];
for(const file of sources)assert.ok(!RETIRED.test(fs.readFileSync(file,'utf8')),file+' names no retired reverse-only entry point or grant');
assert.ok(!RETIRED.test(bundle),'the built Worker holds no retired reverse-only entry point, route or grant');

// ---- (1) the old route on the built Worker, with a valid owner context ----
const TEAM='https://probe-team.cloudflareaccess.com',AUD='b2'.repeat(32),SITE='https://iptv.example';
const RSA={name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'};
const signing=await webcrypto.subtle.generateKey(RSA,true,['sign','verify']);
const jwk={...await webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const enc=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const now=Math.floor(Date.now()/1000);
const head=enc({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+enc({aud:[AUD],email:'owner@example.test',exp:now+300,iat:now,iss:TEAM,sub:'owner-identity'});
const token=head+'.'+Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(head))).toString('base64url');

const touched=[],requests=[];
const recorder=name=>new Proxy({},{get:(target,key)=>{touched.push(name+'.'+String(key));throw new Error(name+' must not be used');}});
const realFetch=globalThis.fetch;
globalThis.fetch=async(input)=>{
 const url=String(input instanceof Request?input.url:input);
 requests.push(url);
 if(url===TEAM+'/cdn-cgi/access/certs')return Response.json({keys:[jwk]});
 throw new Error('unexpected upstream request '+url);
};
try{
 const worker=(await import(pathToFileURL(path.resolve('dist/server/index.js')).href+'?retirement='+process.pid)).default;
 const env={MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:'a1'.repeat(32),ADMIN_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test',DB:recorder('DB'),BUCKET:recorder('BUCKET')};
 const call=async(method,pathname)=>{
  const body=method==='POST'?JSON.stringify({action:'preview',phase:'phase1',ids:['27205']}):undefined;
  const response=await worker.fetch(new Request(SITE+pathname,{method,body,headers:{Origin:SITE,'Content-Type':'application/json','X-IPTV-Admin-Action':'letterboxd_reverse_verification','Cf-Access-Jwt-Assertion':token}}),env,{waitUntil(){}});
  return {status:response.status,body:await response.text()};
 };
 const ROUTE='/api/admin/letterboxd/reverse-verification';
 const get=await call('GET',ROUTE);
 assert.deepEqual([get.status,JSON.parse(get.body)],[404,{error:'not_found'}],'GET: an unknown admin path');
 const post=await call('POST',ROUTE);
 assert.equal(post.status,405,'POST: the admin read dispatcher accepts GET only');
 assert.doesNotMatch(post.body,/phase|pin|grant|cooldown|execution_not_authorized/i,'POST: nothing of the retired composition is answered');
 assert.deepEqual(touched,[],'neither request touched D1 or R2 (no cooldown, ledger or receipt write)');
 assert.deepEqual(requests.filter(url=>url!==TEAM+'/cdn-cgi/access/certs'),[],'neither request made an upstream request');
}finally{globalThis.fetch=realFetch;}

// ---- (3) the retained shared pieces ----
assert.ok(/function pageEvidence\b|pageEvidence\s*[=(]/.test(bundle),'the shared page parser stays bundled');
assert.ok(bundle.includes('createCoordinator'),'the shared cooldown coordinator stays bundled');
for(const file of ['src/identity-evidence-state.js','src/identity-evidence-refusal.js','src/letterboxd-identity.js','src/upstream-cooldown.js'])
 assert.ok(fs.existsSync(file),file+' is retained');
console.log('letterboxd-reverse-retirement: ok');
