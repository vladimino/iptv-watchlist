// AIR-648: the GET/HEAD read-side-effect audit (ADR 0107) of the internal FilmAggregateV1 route, run BEFORE the route is registered. The Worker's dispatch does not know the route yet (it is dormant), so the
// audit of tests/get-write-audit.mjs cannot see it; this test runs the real built handler (the bundle's own FilmAggregateRoute scope, with the Worker's real prediction reader) through the SAME harness
// (tests/get-write-audit-lib.mjs: the instrumented R2 and D1 of all eight storage scenarios, every effect classified, an unclassified write or a database file that changed without a write statement is an
// effect) and requires NO effect for GET, HEAD, every other method and every identity verdict. When the activation registers the route, tests/get-write-audit.mjs lists it from the bundle (see
// docs/runbooks/film-aggregate-activation.md, "The GET audit"); this test is the proof that the registration will change nothing.
import assert from 'node:assert/strict';
import {buildScenario,Probe,effectsOf,SCENARIOS} from './get-write-audit-lib.mjs';
import {loadBundledFilmScopes} from './film-aggregate-bundle-scope.mjs';

const bundled=loadBundledFilmScopes();
const refuse=async()=>{throw new Error('the Worker dispatch must not be used for the unregistered route');};
const probe=Probe({worker:{fetch:refuse},seeded:{worker:{fetch:refuse}}});
const handler=(request,env)=>bundled.FilmAggregateRoute.handleFilmAggregateRoute(request,env);
const ROUTE='/api/internal/film-aggregate';
const cases=[
 ['GET',ROUTE+'?id=tmdb_5'],['HEAD',ROUTE+'?id=l1'],['GET',ROUTE+'?id=film:tmdb:5'],['GET',ROUTE+'?id=tmdb_tv:1'],['GET',ROUTE+'?id=not%20a%20lid!'],
 ['GET',ROUTE],['GET',ROUTE+'?id=a&id=b'],['POST',ROUTE+'?id=tmdb_5'],['DELETE',ROUTE+'?id=tmdb_5'],
];
const statuses=new Map();
const label=(method,route)=>method+' '+route.replace(/\?.*$/,'')+(route.includes('?')?'?'+route.split('?')[1].split('=')[0]:'');
let probes=0;
for(const name of Object.keys(SCENARIOS)){
 const scenario=await buildScenario(name);
 for(const [method,route] of cases){
  const result=await probe.run(scenario,[route,{method}],{handler});
  probes++;
  assert.deepEqual(effectsOf(result),[],name+' '+method+' '+route+': the route has an effect');
  assert.equal(result.d1Changed,false,name+' '+method+' '+route+': the database file changed');
  assert.deepEqual([result.background,result.dispatches,result.workflows,result.fetches.length],[0,0,0,0],name+' '+method+' '+route+': a background task, a dispatch, a workflow or an outbound request');
  assert.notEqual(result.status,599,name+' '+method+' '+route+': the handler failed: '+result.error);
  const key=label(method,route);
  statuses.set(key,new Set([...(statuses.get(key)||[]),result.status]));
 }
}
// The answers are the route's own: refused methods are 405, a missing or duplicated id is 400 (identity only); the identity verdicts are never a fault of the handler.
const seen=key=>[...statuses.get(key)];
assert.deepEqual(seen('POST '+ROUTE+'?id'),[405]);assert.deepEqual(seen('DELETE '+ROUTE+'?id'),[405]);
assert.deepEqual(seen('GET '+ROUTE),[400]);
assert.ok([...statuses.get('GET '+ROUTE+'?id')].every(status=>status<600&&status!==405),'a GET with an id answers an identity verdict');
probe.restore();
console.log('film-aggregate-route-audit: '+probes+' probes (GET, HEAD and refused methods over the eight storage scenarios): no R2 write, no D1 write or changed file, no outbound request, background task, dispatch or workflow');
