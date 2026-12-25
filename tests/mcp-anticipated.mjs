// AIR-1124: «Особо жду» on /mcp/site through the built Worker on the real migration chain: the read, the bell through admin_preview / admin_execute with the Event of the browser route,
// and the refusals. Offline scratch sqlite only.
import assert from 'node:assert/strict';
import {loadBundle,Probe,TEAM,AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const T='2026-12-01T00:00:00.000Z';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"
 +"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');"
 +"INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','"+T+"');"
 +"UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=0 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;"
 +"UPDATE event_authority SET mode='d1',generation=1,switched_at='2026-12-08T11:00:00.000Z' WHERE id=1;";
const marker=stage=>`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${stage}','open',1,1,'${T}');`;
const file=migrated();
exec(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:a',1,NULL,'Film a','${T}');`
 +"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','tmdb','10',1,0);"+OPEN+marker('A')+marker('B'));

const bundle=await loadBundle(),jwt=await Probe(bundle).jwt();
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
const tool=async(name,args,on=env)=>{
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),on,{waitUntil(){}});
 const {result}=await response.json();
 return {error:result.isError===true,data:result.structuredContent??null,text:result.content?.[0]?.text};
};
let keys=0;
const confirm=(args,on)=>tool('admin_execute',{action:'anticipated_bell',step:'confirm',idempotencyKey:'mcp-bell-'+String(++keys).padStart(10,'0'),...args},on);
const run=(confirmation,on)=>tool('admin_execute',{action:'anticipated_bell',step:'run',confirmation},on);
const ok=result=>{assert.equal(result.error,false,JSON.stringify(result.data??result.text));return result.data;};
const events=()=>sql(file,'SELECT type FROM event_record ORDER BY seq').map(row=>row.type);
const rows=()=>sql(file,'SELECT film_id,subscribed_at FROM film_anticipation');
const refused=async(work,refusal)=>{const before=JSON.stringify([rows(),events()]),result=await work();assert.equal(result.error,true,JSON.stringify(result));assert.equal(result.data?.refusal??result.data?.error,refusal,JSON.stringify(result.data));assert.equal(JSON.stringify([rows(),events()]),before,'nothing may be written');};
const on={bellFilmId:'tmdb_10',bell:'on'},off={bellFilmId:'film:a',bell:'off'};

// The published contract (tools/list): every action states the exact keys of both stages, and they are the keys the refusals enforce.
{
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})}),env,{waitUntil(){}});
 const {tools}=(await response.json()).result,published=Object.fromEntries(tools.map(entry=>[entry.name,entry]));
 const {description,inputSchema}=published.admin_preview;
 assert.match(description,/read of the current subject, not a preview of that change/);
 assert.match(published.admin_execute.description,/keys admin_preview lists under confirm/);
 assert.ok(!('bell' in inputSchema.properties)&&!('favouriteOperation' in inputSchema.properties));
 assert.ok(description.includes('[preview: bellFilmId; confirm: bellFilmId, bell]'));
 assert.ok(description.includes('[preview: channelId; confirm: channelId, favouriteOperation]'));
 assert.ok(description.includes('the target bell "on" or "off" is given at confirm'));
 assert.ok(description.includes('the target favouriteOperation "add" or "remove" is given at confirm'));
 const names=keys=>keys==='none'?[]:keys.split(', ').map(key=>key.replace('?',''));
 // A key of the publication that the action does not list is refused with exactly the listed keys.
 const foreign=(schema,allowed)=>Object.keys(schema.properties).find(name=>!['action','step','idempotencyKey','confirmation',...allowed].includes(name));
 for(const action of inputSchema.properties.action.enum){
  const listed=description.match(new RegExp('(?:Actions: |; )'+action+': .*?\\[preview: ([^;\\]]+); confirm: ([^\\]]+)\\]'));
  assert.ok(listed,action);
  const read=names(listed[1]),change=names(listed[2]),execute=published.admin_execute.inputSchema;
  const preview=await tool('admin_preview',{action,[foreign(inputSchema,read)]:'x'});
  assert.equal(preview.text,'action "'+action+'" accepts only '+['action',...read].join(', ')+'.');
  const issue=await tool('admin_execute',{action,step:'confirm',[foreign(execute,change)]:'x'});
  assert.equal(issue.text,'action "'+action+'" step "confirm" accepts only '+['action','step','idempotencyKey',...change].join(', ')+'.');
 }
}
// The target state is in no preview schema, so preview refuses it; confirm needs it. Neither call writes.
for(const bell of ['on','off']){
 const refusedPreview=await tool('admin_preview',{action:'anticipated_bell',bellFilmId:'tmdb_10',bell});
 assert.equal(refusedPreview.error,true);
 assert.match(refusedPreview.text,/^admin_preview accepts only action, /);
}
assert.equal((await confirm({bellFilmId:'tmdb_10'})).text,'action "anticipated_bell" step "confirm" requires "bell".');
assert.deepEqual([rows(),events()],[[],[]]);

assert.deepEqual(ok(await tool('anticipated_get',{})),{contract:'anticipated/1',total:0,films:[],nextOffset:null});
assert.deepEqual(ok(await tool('admin_preview',{action:'anticipated_bell',bellFilmId:'tmdb_10'})),{httpStatus:200,filmId:'film:a',anticipated:false,subscribedAt:null});
await refused(()=>confirm({bellFilmId:'tmdb_999',bell:'on'}),'film_not_in_catalog');
await refused(()=>confirm({bellFilmId:'nope:1',bell:'on'}),'invalid_request');
assert.equal((await confirm({bellFilmId:'tmdb_10',bell:'maybe'})).error,true);
assert.equal((await tool('anticipated_get',{limit:51})).data.error,'invalid_arguments');

const issued=ok(await confirm(on)).confirmation;
assert.deepEqual([rows(),events()],[[],[]],'confirm writes no subscription');
await refused(()=>run({...issued,expiresAt:'2099-01-01T00:00:00.000Z'}),'confirmation_mismatch');
const done=ok(await run(issued));
assert.equal(done.anticipated,true);assert.equal(done.readback.anticipated,true);assert.deepEqual(events(),['anticipated']);
const listed=ok(await tool('anticipated_get',{}));
assert.deepEqual([listed.total,listed.films[0].filmId,listed.films[0].ids,listed.films[0].originalTitle,listed.films[0].subscribedAt],[1,'film:a',['tmdb_10'],'Film a',done.subscribedAt]);

// An "off" confirmed while on; after it ran, a replay of the earlier "on" writes nothing and publishes nothing.
ok(await run(ok(await confirm(off)).confirmation));
assert.deepEqual(events(),['anticipated','unanticipated']);
const replay=ok(await run(issued));
assert.deepEqual([replay.replayed,replay.anticipated,rows(),events().length],[true,false,[],2]);

// A confirmation of "on" as a no-op does not subscribe after the owner switched the bell off.
ok(await run(ok(await confirm(on)).confirmation));
const idle=ok(await confirm(on)).confirmation;
ok(await run(ok(await confirm(off)).confirmation));
await refused(()=>run(idle),'state_changed');

// An "off" confirmed for one subscription does not remove a later one.
ok(await run(ok(await confirm(on)).confirmation));
const stale=ok(await confirm(off)).confirmation;
exec(file,"UPDATE film_anticipation SET subscribed_at='2026-12-02T00:00:00.000Z'");
await refused(()=>run(stale),'state_changed');

// An expired confirmation that never ran writes nothing.
const late=ok(await confirm(off)).confirmation,RealDate=Date,later=RealDate.now()+11*60000;
globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[later]));}static now(){return later;}};
try{await refused(()=>run(late),'confirmation_expired');}finally{globalThis.Date=RealDate;}

// Unavailable is never an empty list: a flipped Diary stage that is not open, and an absent table.
exec(file,"UPDATE personal_stage SET state='closed' WHERE stage='B'");
for(const name of ['anticipated_get']){const answer=await tool(name,{});assert.equal(answer.error,true);assert.deepEqual(answer.data,{error:'anticipated_unavailable'});}
await refused(()=>confirm(off),'anticipated_unavailable');
exec(file,"UPDATE personal_stage SET state='open' WHERE stage='B'");
exec(file,'DROP TABLE film_anticipation');
assert.deepEqual((await tool('anticipated_get',{})).data,{error:'anticipated_unavailable'});
assert.equal((await tool('admin_preview',{action:'anticipated_bell',bellFilmId:'film:a'})).data.refusal,'anticipated_unavailable');
console.log('MCP «Особо жду»: read, bell with Event through admin_preview / admin_execute, refusals and unavailability');
