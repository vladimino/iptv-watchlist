// AIR-648: the GET/HEAD read-side-effect audit (ADR 0107) of the REGISTERED internal FilmAggregateV1 route. It runs the real built Worker (`dist/server/index.js`, the production bundle through
// `Worker.fetch`, the real dispatch and the Worker-side Access JWT check), not a re-assembled handler, against the instrumented R2 and D1 of tests/get-write-audit-lib.mjs, in the same realm as the
// recorders (R2 attempts to read, list and head, caught or not; every D1 statement; every outbound request; background work, dispatches and Workflows).
//  1. The dispatch: the exact path is registered in the bundle before the storage gate and the write fence, as a path-only route that the generic audit inventory (tests/get-write-audit.mjs) lists.
//  2. A seeded canonical Film world (D1, Film/Person d1/open on a verified baseline): real GET and HEAD 200 with their body, status and headers checked; the exact 400, 404, 409, 410, 503 and 405 answers.
//  3. A refused method reads NOTHING: no D1 statement and no R2 attempt. A refused credential (missing, expired, wrong audience, wrong issuer, not the owner, unconfigured) reads no storage either.
//  4. All eight generic storage scenarios: a typed answer for every request, and no R2 read or write, no D1 write or changed file, no domain outbound request, background task, dispatch or Workflow.
//  The only outbound request tolerated anywhere is the Access signing-keys read of the verifier (auth only, counted apart). The shared statement budget (2 for the evidence) is asserted by
//  tests/film-aggregate.mjs, tests/film-readiness.mjs and tests/film-aggregate-bundle.mjs; here the real dispatch must stay within the same ceiling (80, ADR 0216 decision 7 as amended by AIR-651).
import assert from 'node:assert/strict';
import {loadBundle,buildScenario,buildFilmWorld,Probe,effectsOf,SCENARIOS,TEAM,ADMIN_AUD,AUD,OWNER} from './get-write-audit-lib.mjs';

const bundle=await loadBundle(),source=bundle.source;
const probe=Probe(bundle);
const ROUTE='/api/internal/film-aggregate',BUDGET=80;
const ENV={MCP_ACCESS_TEAM_DOMAIN:TEAM,ADMIN_ACCESS_AUD:ADMIN_AUD,ADMIN_OWNER_EMAIL:OWNER};
const JWT='Cf-Access-Jwt-Assertion';

// ---- 1. the dispatch ----
const dispatch="if(url.pathname==='"+ROUTE+"')return await filmAggregateInternalRoute(request,env);";
assert.equal(source.split(dispatch).length-1,1,'the exact path is dispatched once');
const at=source.indexOf(dispatch);
assert.ok(source.indexOf("if(!env.BUCKET)return json({error:'Storage unavailable'},503);",at)>at,'the route is dispatched before the storage gate of the routing function');
assert.ok(source.indexOf('{const fenced=await degradedWriteFence(request,env,url);',at)>at,'the route is dispatched before the write fence');
assert.match(source,/url\.pathname==='\/api\/internal\/film-aggregate'\)return/,'the generic audit inventory lists the path (path-only route)');
assert.equal((source.match(/FilmAggregateRoute\.handleFilmAggregateRoute\(/g)||[]).length,1,'one registration of the handler');
// The public consumers are not switched: no other route or page names the aggregate route.
assert.equal((source.match(/api\/internal\/film-aggregate/g)||[]).length,2,'only the dispatch and the scope constant name the path');

const owner=async claims=>({[JWT]:await probe.token(claims)});
const now=Math.floor(Date.now()/1000);
const withOwner=async(scenario,method,route,{claims={},env=ENV}={})=>probe.run(scenario,[route,{method}],{env,headers:await owner(claims)});

const world=await buildFilmWorld({open:true}),closed=await buildFilmWorld({open:false});
let probes=0;
// What no request may ever do, whatever it answers.
function clean(result,label,{reads=true}={}){
 assert.notEqual(result.status,599,label+': the Worker failed: '+result.error);
 assert.deepEqual(effectsOf(result),[],label+': an effect');
 assert.equal(result.d1Changed,false,label+': the database file changed');
 assert.deepEqual([result.background,result.dispatches,result.workflows,result.fetches.length],[0,0,0,0],label+': background work, a dispatch, a Workflow or a domain outbound request');
 assert.deepEqual(result.r2Reads,[],label+': the route read R2 ('+result.r2Reads.join(', ')+')');
 assert.equal(result.headers['cache-control'],'no-store',label+': cache-control');
 assert.ok(result.queries<=BUDGET,label+': '+result.queries+' D1 statements, the shared budget is '+BUDGET);
 probes++;
}
const json=result=>JSON.parse(result.body);

// ---- 2. the seeded world: real GET and HEAD 200 with body and status, the exact refusals ----
{
 const found=await withOwner(world,'GET',ROUTE+'?id=tmdb_5');
 clean(found,'GET tmdb_5');
 assert.equal(found.status,200);
 const body=json(found);
 assert.equal(body.contract,'film-aggregate/v1');
 assert.equal(body.identity.verdict,'found');
 assert.equal(found.headers['content-type'],'application/json; charset=utf-8');
 // The readiness is the sibling of the sections; no stored dimension is changed by serving it.
 assert.ok(body.readiness&&typeof body.readiness==='object','a 200 answer carries the readiness object');
 for(const section of ['predictions','personal','history'])assert.ok(body[section],'section '+section);
 assert.ok(found.queries>0&&found.queries<=BUDGET,'the 200 read used '+found.queries+' statements');
 // AIR-651: the history section is the typed on-demand pointer of the amended decision 6a, never `present` and never the events.
 assert.deepEqual([body.history.status,body.history.reason,body.history.source,body.history.token,body.history.events],['limited','history_on_demand','film_history',null,undefined]);
 assert.equal(body.history.href,'/api/enrichment/history?filmId='+encodeURIComponent(body.history.survivor),'the href names the canonical survivor, not a claim');
 assert.equal(body.history.survivor,body.identity.filmId);
 // The same request twice with nothing moving is the same body (a repeat is a separate, equal probe).
 assert.equal((await withOwner(world,'GET',ROUTE+'?id=tmdb_5')).body,found.body);
 const head=await withOwner(world,'HEAD',ROUTE+'?id=tmdb_5');
 clean(head,'HEAD tmdb_5');
 assert.equal(head.status,200);assert.equal(head.body,'','HEAD has no body');
 assert.equal(head.headers['content-type'],'application/json; charset=utf-8');
 const byLid=await withOwner(world,'GET',ROUTE+'?id=l5');clean(byLid,'GET l5');
 assert.deepEqual([byLid.status,json(byLid).identity.verdict],[200,'found']);
 const moved=await withOwner(world,'GET',ROUTE+'?id=film:old:5');clean(moved,'GET film:old:5');
 assert.deepEqual([moved.status,json(moved).identity.verdict],[200,'redirected']);
 assert.ok(json(moved).readiness,'a redirected answer carries the readiness too');
 // Historical Films with no canonical_revision row (implicit revision 0) are served exactly like the revised control (tmdb_5 above): GET and HEAD, found, every section, readiness.
 for(const id of ['tmdb_50','l50','film:old:51','tmdb_51']){
  const historical=await withOwner(world,'GET',ROUTE+'?id='+id);clean(historical,'GET historical '+id);
  assert.equal(historical.status,200,id);
  const answer=json(historical);
  assert.equal(answer.contract,'film-aggregate/v1');
  assert.equal(answer.identity.verdict,id==='film:old:51'?'redirected':'found',id);
  for(const section of ['display','watchlist','availability','personal','predictions','history'])assert.ok(answer[section],id+': section '+section);
  assert.ok(answer.readiness&&typeof answer.readiness==='object',id+': readiness');
  assert.ok(historical.queries>0&&historical.queries<=BUDGET,id+': '+historical.queries+' statements');
  assert.equal(JSON.stringify(Object.keys(answer).sort()),JSON.stringify(Object.keys(body).sort()),id+': the same shape as the revised control');
  const headHistorical=await withOwner(world,'HEAD',ROUTE+'?id='+id);clean(headHistorical,'HEAD historical '+id);
  assert.deepEqual([headHistorical.status,headHistorical.body],[200,''],'HEAD '+id);
  assert.equal(headHistorical.headers['content-type'],'application/json; charset=utf-8');
 }
 // Typed refusals: contract and identity only (no sections, no readiness).
 const refusals=[
  [ROUTE+'?id=tmdb_404',404,'absent'],[ROUTE+'?id=tmdb_7',409,'conflict'],[ROUTE+'?id=tmdb_9',409,'unverified'],[ROUTE+'?id=tmdb_8',410,'retired'],
  [ROUTE+'?id=tmdb_70',409,'conflict'],[ROUTE+'?id=tmdb_90',409,'unverified'],
  [ROUTE+'?id=not%20a%20lid!',400,'invalid'],[ROUTE,400,'invalid'],[ROUTE+'?id=tmdb_5&id=l5',400,'invalid'],
 ];
 for(const [route,status,verdict] of refusals){
  const result=await withOwner(world,'GET',route);clean(result,'GET '+route);
  assert.equal(result.status,status,route);
  const answer=json(result);
  assert.deepEqual(Object.keys(answer).sort(),['contract','identity'],route+': identity only');
  assert.equal(answer.identity.verdict,verdict,route);
  const head=await withOwner(world,'HEAD',route);clean(head,'HEAD '+route);
  assert.deepEqual([head.status,head.body],[status,''],'HEAD '+route);
 }
 assert.equal(json(await withOwner(world,'GET',ROUTE)).identity.reason,'not_a_typed_id');
 // 503: the Film/Person authority is not open (production state before the authority opens): every identity is unavailable.
 const unavailable=await withOwner(closed,'GET',ROUTE+'?id=tmdb_5');clean(unavailable,'GET closed world');
 assert.equal(unavailable.status,503);
 assert.deepEqual([json(unavailable).identity.verdict,Object.keys(json(unavailable)).sort()],['unavailable',['contract','identity']]);
 const unavailableHead=await withOwner(closed,'HEAD',ROUTE+'?id=tmdb_5');clean(unavailableHead,'HEAD closed world');
 assert.deepEqual([unavailableHead.status,unavailableHead.body],[503,'']);
}

// ---- 3a. a refused method reads nothing ----
for(const [name,scenario] of [['seeded world',world],['closed world',closed],...Object.keys(SCENARIOS).map(key=>[key,null])]){
 const target=scenario??await buildScenario(name);
 for(const method of ['POST','PUT','PATCH','DELETE','OPTIONS']){
  const result=await withOwner(target,method,ROUTE+'?id=tmdb_5');
  clean(result,name+' '+method);
  assert.equal(result.status,405,name+' '+method);
  assert.equal(result.body,JSON.stringify({error:'method_not_allowed'}));
  assert.equal(result.headers.allow,'GET, HEAD');
  assert.equal(result.queries,0,name+' '+method+': a refused method ran '+result.queries+' D1 statements');
  assert.deepEqual(result.r2Reads,[],name+' '+method+': a refused method read R2');
 }
}

// ---- 3b. a refused credential reads nothing, whatever the method and the storage ----
const bad=[
 ['no credential',{},null,403,'forbidden'],
 ['expired',{exp:now-3600},null,403,'forbidden'],
 ['wrong audience (the MCP application)',{aud:[AUD]},null,403,'forbidden'],
 ['wrong audience (none)',{aud:['x'.repeat(64)]},null,403,'forbidden'],
 ['wrong issuer',{iss:'https://other.cloudflareaccess.com'},null,403,'forbidden'],
 ['a service token (empty subject)',{sub:''},null,403,'forbidden'],
 ['not the owner',{email:'someone@example.test'},null,403,'not_owner'],
 ['no email',{email:undefined},null,403,'not_owner'],
];
for(const [label,claims,,status,code] of bad){
 for(const method of ['GET','HEAD','POST']){
  const result=await probe.run(world,[ROUTE+'?id=tmdb_5',{method}],{env:ENV,headers:label==='no credential'?{}:await owner(claims)});
  clean(result,label+' '+method);
  assert.equal(result.status,status,label+' '+method);
  assert.equal(result.queries,0,label+' '+method+': a refused credential ran D1 statements');
  assert.deepEqual(result.r2Reads,[],label+' '+method+': a refused credential read R2');
  if(method!=='HEAD')assert.deepEqual(json(result),{error:code},label+' '+method);
  else assert.equal(result.body,'','an auth refusal of HEAD has no body (no-store kept)');
 }
}
// A garbage or truncated assertion, and an assertion longer than the verifier accepts.
for(const value of ['not.a.jwt','a.b','x'.repeat(9000)]){
 const result=await probe.run(world,[ROUTE+'?id=tmdb_5',{method:'GET'}],{env:ENV,headers:{[JWT]:value}});
 clean(result,'garbage credential');assert.equal(result.status,403);assert.equal(result.queries,0);
}
// Unconfigured is closed (503), before the verifier and before any storage read.
for(const [label,env] of [['no audience',{...ENV,ADMIN_ACCESS_AUD:undefined}],['no owner',{...ENV,ADMIN_OWNER_EMAIL:undefined}],['blank owner',{...ENV,ADMIN_OWNER_EMAIL:'  '}]]){
 const result=await withOwner(world,'GET',ROUTE+'?id=tmdb_5',{env});
 clean(result,label);assert.equal(result.status,503);assert.deepEqual(json(result),{error:'owner_authorization_not_configured'});
 const head=await withOwner(world,'HEAD',ROUTE+'?id=tmdb_5',{env});clean(head,label+' HEAD');assert.deepEqual([head.status,head.body],[503,'']);
 assert.deepEqual([result.queries,result.authFetches],[0,0],label+': nothing is read, not even the signing keys');
}
// No team domain: the verifier is not configured (503), still no storage.
{
 const result=await withOwner(world,'GET',ROUTE+'?id=tmdb_5',{env:{...ENV,MCP_ACCESS_TEAM_DOMAIN:undefined}});
 clean(result,'no team domain');assert.equal(result.status,503);assert.deepEqual(json(result),{error:'owner_authorization_unavailable'});assert.equal(result.queries,0);
}

// ---- 4. all eight generic storage scenarios ----
const genericStatuses={};
for(const name of Object.keys(SCENARIOS)){
 const scenario=await buildScenario(name);
 for(const [method,route] of [['GET',ROUTE+'?id=tmdb_5'],['HEAD',ROUTE+'?id=l1'],['GET',ROUTE+'?id=film:tmdb:5'],['GET',ROUTE+'?id=tmdb_tv:1'],['GET',ROUTE+'?id=not%20a%20lid!'],['GET',ROUTE],['GET',ROUTE+'?id=a&id=b']]){
  const result=await withOwner(scenario,method,route);
  clean(result,name+' '+method+' '+route);
  const expected=route.endsWith('not%20a%20lid!')||route===ROUTE||route.endsWith('a&id=b')?400:503;
  assert.equal(result.status,expected,name+' '+method+' '+route);
  if(method==='GET')assert.equal(json(result).identity.verdict,expected===400?'invalid':'unavailable',name+' '+route);
  (genericStatuses[name]??=new Set()).add(result.status);
 }
 // The route is registered without the credential too: the generic audit asks it with neither and must see no effect.
 const anonymous=await probe.run(scenario,[ROUTE+'?id=tmdb_5',{method:'GET'}]);
 assert.deepEqual(effectsOf(anonymous),[]);assert.deepEqual(anonymous.r2Reads,[]);
 probes++;
}
// ---- 5. AIR-666 stage 5 switch evidence (scoped, no retirement): which `film_dimension` rows does the registered route read? ----
// Only the `localization` dimension, in one statement of the display section; never `fingerprint`, `prediction`, `metadata` or `identity` (the rows stage 6 retires are the first three). The readiness reads the prediction
// domain's own tables. Dynamic: every D1 statement of the seeded world's served answers that names the table; static: the six route modules name it once.
{
 for(const id of ['tmdb_5','l5','film:old:5']){
  const result=await withOwner(world,'GET',ROUTE+'?id='+id);
  assert.equal(result.status,200);
  assert.ok(result.dimensionReads.length>=1,'the display section reads the localization dimension of '+id);
  for(const text of result.dimensionReads)assert.match(text,/dimension='localization'/,'the only film_dimension read is the localization dimension: '+text.slice(0,120));
  for(const dimension of ['fingerprint','prediction','metadata','identity'])assert.ok(!result.dimensionReads.some(text=>text.includes("dimension='"+dimension+"'")),'the route never reads the '+dimension+' dimension');
 }
 const fs=await import('node:fs');
 let occurrences=0;
 for(const file of ['film-aggregate','film-aggregate-resolver','film-aggregate-route','film-readiness','film-readiness-reader','film-readiness-binding','film-readiness-composition'])
  occurrences+=(fs.readFileSync('src/'+file+'.js','utf8').replace(/\/\/.*$/gm,'').match(/film_dimension/g)||[]).length;
 assert.equal(occurrences,1,'one statement of the route modules names film_dimension');
}
probe.restore();
console.log('film-aggregate-route-audit: '+probes+' probes through the built Worker dispatch (seeded canonical Film world 200/400/404/409/410/503/405 for GET and HEAD, refused credentials, eight generic storage scenarios): no R2 read or write, no D1 write or changed file, no domain outbound request, background task, dispatch or Workflow; a refused method or credential reads no storage');
