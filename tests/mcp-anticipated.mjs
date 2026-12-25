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
const confirmList=(bellChanges,on)=>tool('admin_execute',{action:'anticipated_bell',step:'confirm',idempotencyKey:'mcp-bell-'+String(++keys).padStart(10,'0'),bellChanges},on);
const confirm=({bellFilmId,bell},on)=>confirmList([{bellFilmId,value:bell}],on);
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
 assert.ok(!('bellChanges' in inputSchema.properties)&&!('changes' in inputSchema.properties));
 assert.ok(description.includes('[preview: bellFilmIds; confirm: bellChanges]'));
 assert.ok(description.includes('[preview: channelIds; confirm: changes]'));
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
{
 const refusedPreview=await tool('admin_preview',{action:'anticipated_bell',bellFilmIds:['tmdb_10'],bellChanges:[]});
 assert.match(refusedPreview.text,/^admin_preview accepts only action, /);
}
assert.equal((await tool('admin_execute',{action:'anticipated_bell',step:'confirm',idempotencyKey:'mcp-bell-nochanges'})).text,'action "anticipated_bell" step "confirm" requires "bellChanges".');
assert.deepEqual([rows(),events()],[[],[]]);

assert.deepEqual(ok(await tool('anticipated_get',{})),{contract:'anticipated/1',total:0,films:[],nextOffset:null});
assert.deepEqual(ok(await tool('admin_preview',{action:'anticipated_bell',bellFilmIds:['tmdb_10']})),{httpStatus:200,films:[{bellFilmId:'tmdb_10',filmId:'film:a',anticipated:false,subscribedAt:null}]});
await refused(()=>confirm({bellFilmId:'tmdb_999',bell:'on'}),'film_not_in_catalog');
await refused(()=>confirm({bellFilmId:'nope:1',bell:'on'}),'invalid_request');
assert.equal((await confirm({bellFilmId:'tmdb_10',bell:'maybe'})).error,true);
assert.equal((await tool('anticipated_get',{limit:51})).data.error,'invalid_arguments');

const issued=ok(await confirm(on)).confirmation;
assert.deepEqual([rows(),events()],[[],[]],'confirm writes no subscription');
await refused(()=>run({...issued,expiresAt:'2099-01-01T00:00:00.000Z'}),'confirmation_mismatch');
const done=ok(await run(issued));
assert.deepEqual([done.outcome,done.changedFilmIds,done.readback.films[0].anticipated],['applied',['film:a'],true]);assert.deepEqual(events(),['anticipated']);
const listed=ok(await tool('anticipated_get',{}));
assert.deepEqual([listed.total,listed.films[0].filmId,listed.films[0].ids,listed.films[0].originalTitle,listed.films[0].subscribedAt],[1,'film:a',['tmdb_10'],'Film a',done.readback.films[0].subscribedAt]);

// An "off" confirmed while on; after it ran, a replay of the earlier "on" writes nothing and publishes nothing.
ok(await run(ok(await confirm(off)).confirmation));
assert.deepEqual(events(),['anticipated','unanticipated']);
const replay=ok(await run(issued));
assert.deepEqual([replay.replayed,replay.readback.films[0].anticipated,rows(),events().length],[true,false,[],2]);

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

// ---- a list of Films: one confirm and run, one batch, all or nothing ----
{
 const N=25,many=migrated(),ids=Array.from({length:N},(_,index)=>'tmdb_'+(1000+index));
 exec(many,Array.from({length:N},(_,index)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:m${index}',1,NULL,'${'Ж'.repeat(300)} ${index}','${T}');`
  +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:m${index}','tmdb','${1000+index}',1,0);`).join('')+OPEN+marker('A')+marker('B'));
 const big={...env,DB:d1Standin(many),BUCKET:new MemoryBucket()};
 const state=()=>[sql(many,'SELECT film_id FROM film_anticipation').length,sql(many,'SELECT type FROM event_record').length];
 const list=value=>ids.map(bellFilmId=>({bellFilmId,value}));
 const fits=result=>{const data=ok(result),bytes=Buffer.byteLength(result.text);assert.ok(bytes<512*1024,'answer of '+bytes+' bytes');return data;};
 const go=confirmation=>run(confirmation,big);
 assert.equal((await confirmList([...list('on'),{bellFilmId:'film:m0',value:'on'}],big)).error,true,'26 entries');
 for(const [changes,refusal] of [[[{bellFilmId:'tmdb_1000',value:'on'},{bellFilmId:'film:m0',value:'off'}],'duplicate_film'],[[{bellFilmId:'tmdb_1000',value:'on'},{bellFilmId:'tmdb_9',value:'on'}],'film_not_in_catalog'],
  [[{bellFilmId:'tmdb_1000',value:'maybe'}],'invalid_change'],[[{bellFilmId:'tmdb_1000',value:'on',extra:1}],'invalid_change']])assert.equal((await confirmList(changes,big)).data.refusal,refusal);
 fits(await tool('admin_preview',{action:'anticipated_bell',bellFilmIds:ids},big));
 // One Film changed by the site after the confirmation refuses the whole list.
 ok(await go(ok(await confirm({bellFilmId:'tmdb_1001',bell:'on'},big)).confirmation));
 ok(await go(ok(await confirm({bellFilmId:'tmdb_1001',bell:'off'},big)).confirmation));
 ok(await go(ok(await confirm({bellFilmId:'tmdb_1001',bell:'on'},big)).confirmation));
 exec(many,"UPDATE film_anticipation SET subscribed_at='2026-12-02T00:00:00.000Z'");
 const mixedOff=fits(await confirmList([{bellFilmId:'tmdb_1001',value:'off'},{bellFilmId:'tmdb_1002',value:'on'}],big)).confirmation;
 exec(many,"UPDATE film_anticipation SET subscribed_at='2026-12-03T00:00:00.000Z'");
 const held=state();
 assert.equal((await go(mixedOff)).data.refusal,'state_changed');
 assert.deepEqual(state(),held);
 // A failure on the last Film rolls back every subscription and Event of the list.
 const issued=fits(await confirmList(list('on'),big));
 assert.deepEqual([issued.preview.changedFilmIds.length,issued.preview.unchangedFilmIds],[N-1,['film:m1']]);
 exec(many,"CREATE TRIGGER bell_fault BEFORE INSERT ON film_anticipation WHEN NEW.film_id='film:m24' BEGIN SELECT RAISE(ABORT,'fault'); END");
 assert.equal((await go(issued.confirmation)).data.refusal,'anticipated_unavailable');
 assert.deepEqual(state(),held);
 exec(many,'DROP TRIGGER bell_fault');
 big.DB.calls.queries=0;big.DB.calls.statements=0;
 const done=fits(await go(issued.confirmation));
 const statements=big.DB.calls.queries+big.DB.calls.statements;
 assert.ok(statements<900,statements+' D1 statements in one run, over the margin under the limit of 1000');
 console.log('statements of a 25 Film run: standalone',big.DB.calls.queries,'in batches',big.DB.calls.statements);
 assert.deepEqual([done.outcome,done.changedFilmIds.length,state()],['applied',N-1,[N,held[1]+N-1]]);
 // The whole list again: nothing changes, nothing is published.
 const again=state();
 assert.equal(ok(await go(ok(await confirmList(list('on'),big)).confirmation)).outcome,'noop');
 assert.deepEqual(state(),again);
 assert.equal(fits(await go(ok(await confirmList(list('off'),big)).confirmation)).changedFilmIds.length,N);
 assert.deepEqual(state(),[0,again[1]+N]);
}
// Unavailable is never an empty list: a flipped Diary stage that is not open, and an absent table.
exec(file,"UPDATE personal_stage SET state='closed' WHERE stage='B'");
for(const name of ['anticipated_get']){const answer=await tool(name,{});assert.equal(answer.error,true);assert.deepEqual(answer.data,{error:'anticipated_unavailable'});}
await refused(()=>confirm(off),'anticipated_unavailable');
exec(file,"UPDATE personal_stage SET state='open' WHERE stage='B'");
exec(file,'DROP TABLE film_anticipation');
assert.deepEqual((await tool('anticipated_get',{})).data,{error:'anticipated_unavailable'});
assert.equal((await tool('admin_preview',{action:'anticipated_bell',bellFilmIds:['film:a']})).data.refusal,'anticipated_unavailable');
console.log('MCP «Особо жду»: read, bell with Event through admin_preview / admin_execute, refusals and unavailability');
