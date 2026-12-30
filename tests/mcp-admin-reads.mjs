// AIR-1088: admin_inventory and admin_settings on /mcp/site. Built production bundle, real schema (every migration): each view answers what the Admin route answers for the same request,
// writes nothing (R2, D1, fetch, background, Workflow), and refuses closed: unknown view, foreign or missing argument, bad value, a non-owner, and no audience.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {loadBundle,buildScenario,buildFilmWorld,Probe,effectsOf,AUD,OWNER} from './get-write-audit-lib.mjs';

const bundle=await loadBundle(),probe=Probe(bundle);
const access={MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
const IDEM='idem-000000000000001';
// [arguments, the Admin request with the same meaning]
const VIEWS=[
 [{view:'overview'},'/api/admin/overview'],
 [{view:'overview',population:'all'},'/api/admin/overview?population=all'],
 [{view:'health'},'/api/admin/health'],
 [{view:'film_queue',queue:'localization-missing',q:'hot',limit:5},'/api/admin/films?queue=localization-missing&q=hot&limit=5'],
 [{view:'person_queue',queue:'localization-missing'},'/api/admin/people?queue=localization-missing'],
 [{view:'film_search',q:'hot'},'/api/admin/film-search?q=hot'],
 [{view:'film',id:'film:w1'},'/api/admin/film-id/film%3Aw1'],
 [{view:'film_metadata',id:'film:w1'},'/api/admin/films/film%3Aw1/metadata'],
 [{view:'person_search',q:'one'},'/api/admin/person-search?q=one'],
 [{view:'person',id:'person:director/one'},'/api/admin/person-id/person%3Adirector%2Fone'],
 [{view:'person_filmography',id:'person:director/one'},'/api/admin/person-id/person%3Adirector%2Fone/filmography'],
 [{view:'identity_work',type:'letterboxd_rated_candidate',limit:5},'/api/admin/identity-work?type=letterboxd_rated_candidate&limit=5'],
 [{view:'limbo',causes:['backoff'],age:14,limit:5},'/api/admin/limbo?causes=backoff&age=14&limit=5'],
 [{view:'discovery_recovery',key:'hot film|2020'},'/api/admin/discovery-recovery?key=hot%20film%7C2020'],
 [{view:'discovery_receipt',idempotencyKey:IDEM},'/api/admin/discovery-recovery/receipt?idempotencyKey='+IDEM],
 [{view:'identity_receipt',idempotencyKey:IDEM},'/api/admin/discovery-recovery/identity-receipt?idempotencyKey='+IDEM],
 [{view:'group_receipt',groupKey:'nothing'},'/api/admin/discovery-recovery/group-receipt?groupKey=nothing'],
 [{view:'prediction_recovery',id:'film:w1'},'/api/admin/films/film%3Aw1/prediction'],
 [{view:'prediction_recovery_cohort',id:'pr_000000000000000000000000'},'/api/admin/prediction-recovery-intent/cohort?id=pr_000000000000000000000000'],
 [{view:'channels',q:'sport',queue:'unclassified',limit:5},'/api/admin/channels?q=sport&queue=unclassified&limit=5'],
];

const call=async(scenario,name,args,env=access)=>{
 const result=await probe.run(scenario,null,{env,mcp:{path:'/mcp/site',name,arguments:args}});
 assert.deepEqual(effectsOf(result),[],name+' '+JSON.stringify(args)+' @ '+scenario.name+' must have no effect');
 return {status:result.status,body:JSON.parse(result.body)};
};
// Instants and durations of the read itself differ between two requests; every other field must be equal.
const steady=value=>JSON.parse(JSON.stringify(value).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g,'T').replace(/"(\w*[aA]ge(?:Ms|Seconds)?|latencyMs)":\d+/g,'"$1":0'));
// The seeded canonical Film world adds answers about a Film that exists.
const worlds=[()=>buildScenario('d1'),()=>buildScenario('r2'),()=>buildScenario('empty'),()=>buildScenario('d1-held'),()=>buildFilmWorld()];
const EXISTING=[[{view:'film',id:'film:tmdb:5'},'/api/admin/film-id/film%3Atmdb%3A5'],[{view:'film_metadata',id:'film:tmdb:5'},'/api/admin/films/film%3Atmdb%3A5/metadata']];
for(const build of worlds){
 const scenario=await build(),{name}=scenario;
 for(const [args,route] of [...VIEWS,...(name==='film-world'?EXISTING:[]),[null,'/api/admin/settings']]){
  const tool=args?'admin_inventory':'admin_settings';
  const {body}=await call(scenario,tool,args||{});
  assert.ok(body.result?.structuredContent,tool+' '+JSON.stringify(args)+' @ '+name+': '+JSON.stringify(body));
  assert.ok(route,'every view names the Admin read it equals, so an error answer of its own cannot pass');
  const admin=await probe.run(scenario,[route]);
  // A handler that throws is a Worker route error for Admin and the fixed code here.
  if(body.result.structuredContent.error==='admin_read_failed'){assert.ok([500,502].includes(admin.status),route+' @ '+name+' failed only as MCP: '+admin.status);continue;}
  const {httpStatus,...answer}=body.result.structuredContent;
  if(name==='film-world'&&EXISTING.some(([existing])=>existing===args))assert.equal(httpStatus,200,route+' finds the Film');
  assert.equal(httpStatus,admin.status,route+' @ '+name+' status');
  assert.deepEqual(steady(answer),steady(JSON.parse(admin.body)),route+' @ '+name+' parity');
 }
}

const scenario=await buildScenario('d1');
// `posters` has no Admin page or HTTP route: the handler is reached only here. Its answers are proven in tests/admin-posters-api.mjs.
for(const build of worlds){
 const world=await build(),{body}=await call(world,'admin_inventory',{view:'posters'}),answer=body.result?.structuredContent;
 assert.ok(answer&&(answer.httpStatus===200&&answer.schemaVersion===2||answer.httpStatus===503),'posters @ '+world.name+': '+JSON.stringify(body));
}
assert.equal((await probe.run(scenario,['/api/admin/posters'])).status,404);
const listed=await probe.run(scenario,null,{env:access,mcp:{path:'/mcp/site',method:'tools/list'}});
const tools=JSON.parse(listed.body).result.tools.filter(tool=>tool.name.startsWith('admin_'));
assert.ok(tools.some(tool=>tool.name==='admin_inventory')&&tools.some(tool=>tool.name==='admin_settings'));
for(const tool of tools.filter(tool=>['admin_inventory','admin_settings'].includes(tool.name))){
 assert.equal(tool.annotations.readOnlyHint,true);assert.equal(tool.inputSchema.additionalProperties,false);
}
assert.deepEqual([...tools.find(tool=>tool.name==='admin_inventory').inputSchema.properties.view.enum].sort(),[...new Set([...VIEWS.map(([args])=>args.view),'posters'])].sort(),'every view is tested');

const refused=async(name,args,pattern)=>{const {body}=await call(scenario,name,args);assert.equal(body.result?.isError,true,JSON.stringify(body));assert.match(body.result.content[0].text,pattern);};
await refused('admin_inventory',{},/"view" must be one of/);
await refused('admin_inventory',{view:'constructor'},/"view" must be one of/);
await refused('admin_inventory',{view:'posters',limit:5},/accepts only view\./);
await refused('admin_inventory',{view:'film_queue'},/requires "queue"/);
await refused('admin_inventory',{view:'limbo',limit:'5'},/"limit"/);
await refused('admin_inventory',{view:'limbo',limit:101},/"limit"/);
await refused('admin_inventory',{view:'film',id:'x'.repeat(201)},/"id"/);
// The handler's own refusals stay refusals.
await refused('admin_inventory',{view:'limbo',limit:100},/invalid_limit/);
await refused('admin_inventory',{view:'film_queue',queue:'nope'},/unknown_queue/);
// A key no schema names never reaches the handler; `film` cannot escape its path segment.
assert.match((await call(scenario,'admin_inventory',{view:'health',url:'/x'})).body.result.content[0].text,/accepts only/);
assert.match((await call(scenario,'admin_inventory',{view:'film',id:'../settings'})).body.result.content[0].text,/admin-film-detail|not_found/);
assert.match((await call(scenario,'admin_settings',{view:'health'})).body.result.content[0].text,/accepts only/);
// Not the owner, or no audience: refused before any tool.
for(const env of [{...access,ADMIN_OWNER_EMAIL:'other@example.test'},{ADMIN_OWNER_EMAIL:OWNER},{MCP_SITE_ACCESS_AUD:AUD}]){
 const {status}=await call(scenario,'admin_inventory',{view:'health'},env);
 assert.ok(status===403||status===503,'refused, got '+status);
}
// `/mcp` does not publish them.
const runner=await probe.run(scenario,null,{mcp:{name:'admin_settings',arguments:{}}});
assert.match(runner.body,/Unknown tool/);

probe.restore();

// An answer above the byte limit is refused whole, never cut.
let published;
const stubs={Request,Response,URL,TextEncoder,mcpPublish:(path,module)=>{published=module.tools;},mcpToolError:text=>({isError:true,content:[{type:'text',text}]}),
 mcpDomain:async work=>({result:{content:[{type:'text',text:await (await work()).text()}]}}),
 adminHealthRoute:async()=>new Response('я'.repeat(300000))};
vm.runInContext(fs.readFileSync('src/mcp-tools/admin-reads.js','utf8'),vm.createContext(stubs));
const oversized=await published[0].handler({view:'health'},{env:{}});
assert.match(oversized.result.content[0].text,/^response_too_large/);
console.log('MCP admin reads: '+VIEWS.length+' requests equal to the Admin API, no effects, closed refusals');
