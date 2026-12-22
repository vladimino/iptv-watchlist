import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-765 (O4): the thin production operator of the Person-scope activation
// (scripts/person-enrichment-activation-production.mjs). Offline only: sqlite D1 stand-in over the
// real migration chain, and for the production composition a mocked D1 REST fetch over a sqlite file.
// No production database, no network, no credential.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/person-enrichment-activation-production.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from '../scripts/published-epg-production.mjs';

const AT='2026-12-21T10:00:00.000Z',NOW=Date.parse(AT);
const GO='https://trello.com/c/JYWbgtzZ#comment-owner-go';
const SHA=Op.operatorSha256();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const CANONICAL="UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;";
const sql=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=String(r.stdout).trim();return o?JSON.parse(o):[];};
const pad=n=>String(n).padStart(4,'0');
const person=i=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:p${pad(i)}','p${pad(i)}',1,'${AT}');`;
function world({open=true,held=false,canonical=true}={}){
 const file=migrated();
 if(open)sql(file,OPEN);
 if(held)sql(file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");
 if(canonical)sql(file,CANONICAL);
 sql(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,bootstrap_state,revision,updated_at) VALUES ('rated',1,1,'2026-11-01T00:00:00.000Z','done',1,'${AT}')`);
 sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,1,'${AT}','seed:film')`);
 sql(file,Array.from({length:100},(_,i)=>person(i)).join(''));
 return {file,db:d1Standin(file)};
}
const A=(...a)=>['node','x',...a];
const act=(over={})=>({by:'operator:AIR-765',go:GO,operatorSha256:SHA,...over});
const stopped=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason));return error;}assert.fail('expected '+reason);};
const controlRow=file=>rows(file,'SELECT state,generation,revision,updated_by FROM catalog_enrichment_control')[0]||null;
const leaseRow=file=>rows(file,"SELECT projection,lease_id,lease_until FROM projection_run WHERE projection='catalog_enrichment'")[0]||null;
const LIVE_LEASE="INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-live-p001','2026-12-21T10:04:00.000Z','2026-12-21T09:59:00.000Z')";
const snapshot=file=>JSON.stringify([rows(file,'SELECT * FROM catalog_enrichment_scope ORDER BY scope'),rows(file,'SELECT state,updated_by FROM catalog_enrichment_control'),rows(file,"SELECT subject,state FROM enrichment_signal WHERE kind='person_admitted' ORDER BY subject")]);

{
 const full=['--activate','--target','iptv','--by','operator:AIR-765','--go',GO,'--confirm','activate','--operator-sha256',SHA];
 const without=(...names)=>{const out=[...full];for(const n of names){const i=out.indexOf(n);out.splice(i,2);}return out;};
 assert.deepEqual(Op.parseArgs(A()).report,{configured:false,writes:false,writeState:'none'});
 assert.throws(()=>Op.parseArgs(A('--activate')),e=>e.reason==='target_required');
 assert.throws(()=>Op.parseArgs(A('--status','--target','other')),e=>e.reason==='target_invalid');
 assert.throws(()=>Op.parseArgs(A(...without('--confirm'))),e=>e.reason==='confirm');
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x==='activate'?'status':x))),e=>e.reason==='confirm','the confirmation word is exact');
 assert.throws(()=>Op.parseArgs(A(...without('--go'))),e=>e.reason==='go_reference_required');
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x===GO?'owner said yes':x))),e=>e.reason==='go_reference_required');
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x===GO?'http://trello.com/c/JYWbgtzZ#x':x))),e=>e.reason==='go_reference_required','HTTPS only');
 assert.throws(()=>Op.parseArgs(A(...without('--by'))),e=>e.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x==='operator:AIR-765'?'op erator':x))),e=>e.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x===SHA?'abc':x))),e=>e.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...full,'--by','operator:AIR-765')),e=>e.reason==='usage','no repeated option');
 assert.throws(()=>Op.parseArgs(A(...full,'--cutoff','2026-11-01T00:00:00.000Z')),e=>e.reason==='usage','no cutoff option');
 assert.throws(()=>Op.parseArgs(A(...full,'--mode','x')),e=>e.reason==='usage','no unknown option');
 assert.throws(()=>Op.parseArgs(A('--status','--activate',...full.slice(1))),e=>e.reason==='usage','one command only');
 assert.throws(()=>Op.parseArgs(A('--status','--target','iptv','--go',GO)),e=>e.reason==='usage','status takes only the target');
 assert.deepEqual(Op.parseArgs(A(...full)),{command:'activate',params:{by:'operator:AIR-765',go:GO,operatorSha256:SHA}});
 assert.deepEqual(Op.parseArgs(A('--target','iptv')),{command:'status',params:{}});
 const r=spawnSync(process.execPath,['scripts/person-enrichment-activation-production.mjs'],{encoding:'utf8',env:{PATH:process.env.PATH}});
 assert.equal(r.status,0);
 assert.deepEqual(JSON.parse(r.stdout),{configured:false,writes:false,writeState:'none'});
 const noCreds=spawnSync(process.execPath,['scripts/person-enrichment-activation-production.mjs','--status','--target','iptv'],{encoding:'utf8',env:{PATH:process.env.PATH}});
 assert.equal(noCreds.status,2);assert.equal(JSON.parse(noCreds.stdout).reason,'configuration');
}

{
 const files=Op.fileDigests();
 assert.deepEqual(files.map(f=>f.file),['scripts/person-enrichment-activation-production.mjs','src/person-enrichment-activation.js']);
 assert.ok(files.every(f=>/^[0-9a-f]{64}$/.test(f.sha256)));
 assert.match(SHA,/^[0-9a-f]{64}$/);
}

{
 const {file,db}=world();
 const writes=[];
 const spy={prepare:s=>db.prepare(s),batch:async b=>{writes.push(b);return db.batch(b);}};
 const status=await Op.execute('status',{binding:spy,now:NOW,params:{}});
 assert.equal(writes.length,0);assert.deepEqual([status.writes,status.writeState,status.decision],[false,'none','ready']);
 assert.equal(status.operatorSha256,SHA);assert.equal(status.files.length,2);assert.deepEqual(status.problems,[]);
 assert.deepEqual([status.facts.schemaVersion>=79,status.facts.filmPersonMarker.state,status.facts.control.state,status.facts.personAuthority.mode],[true,'open','active','canonical']);
 assert.equal(status.control.state,'active');assert.equal(status.personScope,null);
 assert.equal(JSON.stringify(status).includes('SECRET'),false);
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_scope WHERE scope=\'person\'')[0].n,0,'status writes nothing');
 const held=world({held:true});
 const blocked=await Op.execute('status',{binding:held.db,now:NOW,params:{}});
 assert.deepEqual([blocked.decision,blocked.problems],['blocked',['film_person_marker_not_open']]);
 const legacy=world({canonical:false});
 const notCanon=await Op.execute('status',{binding:legacy.db,now:NOW,params:{}});
 assert.ok(notCanon.problems.includes('person_authority_not_canonical'));
}
{
 const {file,db}=world();
 sql(file,LIVE_LEASE);
 const status=await Op.execute('status',{binding:db,now:NOW,params:{}});
 assert.equal(status.decision,'ready','a live Film drain lease is not a blocked --status');
 assert.deepEqual(status.facts.lease,{until:'2026-12-21T10:04:00.000Z'});
 assert.equal(status.problems.includes('lease_held'),false);
 const leaseBefore=leaseRow(file);
 const out=await Op.execute('activate',{binding:db,now:NOW,ctx:{track(){}},params:act()});
 assert.equal(out.outcome,'activated');
 assert.deepEqual(leaseRow(file),leaseBefore,'--activate does not steal or release the Film drain lease');
 assert.equal(controlRow(file).state,'active');
}

{
 const {file,db}=world();
 const batches=[];
 const spy={prepare:s=>db.prepare(s),batch:async b=>{batches.push(b.map(x=>x.text));return db.batch(b);}};
 const run=(params,now=NOW)=>Op.execute('activate',{binding:spy,now,ctx:{track(){}},params});
 await stopped(run(act({operatorSha256:'0'.repeat(64)})),'operator_digest_mismatch');
 assert.equal(batches.length,0,'a digest mismatch happens before any read or write');
 const badGo=await run(act({go:'owner said yes'}));
 assert.deepEqual([badGo.outcome,badGo.problems],['refused',['go_reference_missing']]);
 assert.equal(batches.length,0);
 const out=await run(act());
 assert.deepEqual([out.outcome,out.personScope.scope,out.personScope.cutoffAt,out.control.state],['activated','person',null,'active']);
 assert.equal(out.control.updatedBy,'seed:film','the shared control actor is untouched');
 assert.equal(out.bootstrapSignals,100);
 assert.deepEqual(out.wake,{outcome:'deferred',reason:'no_workflow_binding'});
 const allowed=[/^INSERT INTO catalog_enrichment_scope /,/^INSERT INTO enrichment_signal /,/^UPDATE catalog_enrichment_scope SET bootstrap_cursor/];
 for(const batch of batches)for(const text of batch)assert.ok(allowed.some(re=>re.test(text)),'unexpected statement: '+text.slice(0,80));
 assert.equal(batches[0].length,1,'the scope insert is one statement in one batch');
 assert.equal(batches.length,4,'scope insert and three bootstrap pages of 50 (50, 50, then the empty done page)');
 assert.ok(rows(file,'SELECT scope FROM catalog_enrichment_scope').some(r=>r.scope==='person'));
 const before=batches.length,snap=snapshot(file);
 const again=await run(act());
 assert.deepEqual([again.outcome,again.reason],['noop','already_active']);
 assert.equal(batches.length,before);assert.equal(snapshot(file),snap);
 assert.equal((await Op.execute('status',{binding:spy,now:NOW,params:{}})).decision,'already_active');
}
{
 assert.deepEqual(Op.judge({outcome:'activated'}),{exit:0,writeState:'committed',writes:true});
 assert.deepEqual(Op.judge({outcome:'noop'}),{exit:0,writeState:'none',writes:false});
 assert.deepEqual(Op.judge({outcome:'refused',effects:{scopeInserted:false,bootstrapRows:0,bootstrapPages:0}}),{exit:3,writeState:'none',writes:false});
 assert.deepEqual(Op.judge({outcome:'uncertain',effects:{scopeInserted:true,bootstrapRows:100,bootstrapPages:3}}),{exit:3,writeState:'unknown',writes:null});
 assert.deepEqual(Op.judge({outcome:'stopped',effects:{scopeInserted:true,bootstrapRows:0,bootstrapPages:0}}),{exit:3,writeState:'partial',writes:true,partial:true});
 assert.deepEqual(Op.judge({outcome:'stopped',effects:{scopeInserted:false,bootstrapRows:60,bootstrapPages:2}}),{exit:3,writeState:'partial',writes:true,partial:true});
 assert.deepEqual(Op.judge({outcome:'stopped',effects:{scopeInserted:false,bootstrapRows:0,bootstrapPages:0}}),{exit:3,writeState:'none',writes:false});
 assert.deepEqual(Op.judge({outcome:'stopped',effects:{scopeInserted:'unknown',bootstrapRows:0,bootstrapPages:0}}),{exit:3,writeState:'unknown',writes:null});
 assert.deepEqual(Op.judge({outcome:'stopped',effects:{scopeInserted:false,bootstrapRows:0,bootstrapPages:1}}),{exit:3,writeState:'partial',writes:true,partial:true});
 const {db}=world({held:true});
 const run=await Op.runPersonEnrichmentActivationProduction({argv:A('--activate','--target','iptv','--by','operator:AIR-765','--go',GO,'--confirm','activate','--operator-sha256',SHA),now:()=>NOW,deps:{binding:db}});
 assert.equal(run.exit,3);assert.equal(run.result.outcome,'refused');assert.equal(run.result.writeState,'none');assert.equal(run.result.writes,false);assert.equal(run.result.retry,false);assert.deepEqual(run.result.problems,['film_person_marker_not_open']);
}

{
 const {file,db}=world();
 await Op.execute('activate',{binding:db,now:NOW,ctx:{track(){}},params:act({})});
 let seen=0;
 const moving={prepare:text=>{if(/FROM catalog_enrichment_scope ORDER BY scope/.test(text)&&++seen===2)sql(file,"UPDATE catalog_enrichment_scope SET revision=revision+1 WHERE scope='person'");return db.prepare(text);},batch:b=>db.batch(b)};
 const out=await Op.execute('status',{binding:moving,now:NOW,params:{}});
 assert.deepEqual([out.decision,out.problems],['unstable',['state_changed_during_read']]);
}
{
 const file=migrated(46);
 const out=await Op.execute('status',{binding:d1Standin(file),now:NOW,params:{}});
 assert.equal(out.decision,'blocked');assert.ok(out.problems.includes('schema_not_applied'));
 assert.equal(out.writes,false);
}

const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE',NODE_USE_ENV_PROXY:''};
function rest(file,{loseScopeReply=false,failFirstRead=false,malformed=()=>false,describe={uuid:PRODUCTION_DATABASE_ID,name:'iptv'},status403=false}={}){
 const calls=[];
 const state={failed:false};
 const lite=(input,json)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});
 const answer=(body,code=200)=>({ok:code>=200&&code<300,status:code,json:async()=>body});
 const fetchImpl=async(url,init)=>{
  calls.push({url:String(url),method:init.method,body:init.body});
  if(status403)return answer({success:false,errors:[{message:'forbidden'}]},403);
  if(String(url).endsWith('/time_travel/bookmark'))return answer({success:true,result:{bookmark:'bookmark-'+calls.length}});
  if(init.method==='GET')return answer({success:true,result:describe});
  const body=JSON.parse(init.body);
  if(body.batch){
   const result=lite('BEGIN;\n'+body.batch.map(item=>item.sql).join('\n')+'\nCOMMIT;');
   if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
   if(loseScopeReply&&body.batch.some(item=>/^INSERT INTO catalog_enrichment_scope /.test(item.sql)))throw new TypeError('network down');
   return answer({success:true,result:body.batch.map(()=>({success:true,results:[],meta:{rows_written:1}}))});
  }
  const text=String(body.sql);
  if(failFirstRead&&!state.failed&&/FROM catalog_enrichment_control/.test(text)){state.failed=true;return answer({success:false,errors:[{message:'unavailable'}]},503);}
  if(malformed(text))return answer({success:true,result:[{success:true}]});
  const result=lite(text,true);
  if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
  const out=String(result.stdout).trim();
  return answer({success:true,result:[{success:true,results:out?JSON.parse(out):[],meta:{rows_written:0}}]});
 };
 return {fetchImpl,calls};
}
const ARGV=(...extra)=>A('--activate','--target','iptv','--by','operator:AIR-765','--go',GO,'--confirm','activate','--operator-sha256',SHA,...extra);
const production=(argv,file,options={})=>{const mock=rest(file,options);return Op.runPersonEnrichmentActivationProduction({argv,env:ENV,fetchImpl:mock.fetchImpl,now:()=>NOW}).then(result=>({...result,calls:mock.calls}));};
{
 const {file}=world();
 const out=await production(A('--status','--target','iptv'),file);
 assert.equal(out.exit,0);assert.equal(out.result.decision,'ready');
 assert.equal(out.calls.some(c=>c.body&&JSON.parse(c.body).batch),false,'no {batch} request');
 assert.equal(out.calls.some(c=>c.url.endsWith('/time_travel/bookmark')),false);
 assert.equal(JSON.stringify(out).includes('SECRET-TOKEN-VALUE'),false);
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM catalog_enrichment_scope WHERE scope='person'")[0].n,0);
}
{
 const {file}=world();
 const out=await production(ARGV(),file,{malformed:text=>/FROM catalog_enrichment_control/.test(text)});
 assert.notEqual(out.exit,0);assert.equal(out.result.writeState,'none');
 assert.equal(out.calls.some(c=>c.body&&JSON.parse(c.body).batch),false);
}
{
 const {file}=world();
 const out=await production(ARGV(),file,{failFirstRead:true});
 assert.notEqual(out.exit,0);assert.equal(out.result.writeState,'none');
 assert.equal(out.calls.filter(c=>c.body&&/FROM catalog_enrichment_control/.test(c.body)).length,1);
 assert.equal(out.calls.some(c=>c.body&&JSON.parse(c.body).batch),false);
}
{
 const {file}=world();
 const wrong=await production(ARGV(),file,{describe:{uuid:'00000000-0000-0000-0000-000000000000',name:'iptv'}});
 assert.deepEqual([wrong.exit,wrong.result.reason],[3,'target_identity_mismatch']);
 const denied=await production(ARGV(),file,{status403:true});
 assert.deepEqual([denied.exit,denied.result.reason],[3,'authorization']);
 const mock=rest(file);
 const account=await Op.runPersonEnrichmentActivationProduction({argv:ARGV(),env:{...ENV,D1_BACKFILL_ACCOUNT_ID:'0'.repeat(32)},fetchImpl:mock.fetchImpl,now:()=>NOW});
 assert.deepEqual([account.exit,account.result.reason],[3,'account_mismatch']);
 const none=await Op.runPersonEnrichmentActivationProduction({argv:ARGV(),env:{},fetchImpl:mock.fetchImpl,now:()=>NOW});
 assert.deepEqual([none.exit,none.result.reason],[2,'configuration']);
 assert.equal(mock.calls.length,0);
}
{
 const {file}=world();
 const out=await production(ARGV(),file);
 assert.equal(out.exit,0,JSON.stringify(out.result));
 assert.deepEqual([out.result.outcome,out.result.writeState,out.result.writes],['activated','committed',true]);
 assert.equal(out.result.transport.lastBatch,'committed');
 assert.equal(out.result.control.updatedBy,'seed:film');
 assert.equal(out.result.bootstrapSignals,100);
 assert.deepEqual(out.result.wake,{outcome:'deferred',reason:'no_workflow_binding'});
 assert.ok(out.result.bookmarkBefore&&out.result.bookmarkAfter&&out.result.bookmarkBefore!==out.result.bookmarkAfter);
 const posts=out.calls.filter(c=>c.method==='POST'&&c.body).map(c=>JSON.parse(c.body));
 const batches=posts.filter(p=>p.batch);
 assert.equal(batches.length,4,'scope insert and three bootstrap pages, each ONE atomic {batch} request');
 assert.equal(batches[0].batch.length,1);
 assert.ok(posts.filter(p=>!p.batch).every(p=>/^\s*(SELECT|WITH)/i.test(p.sql)),'every other request is a read');
 assert.equal(JSON.stringify(out).includes('SECRET-TOKEN-VALUE'),false);
 assert.equal(controlRow(file).state,'active');
 const again=await production(ARGV(),file);
 assert.deepEqual([again.exit,again.result.outcome,again.result.writeState],[0,'noop','none']);
 assert.equal(again.calls.some(c=>c.body&&JSON.parse(c.body).batch),false);
}
{
 const {file}=world();
 sql(file,LIVE_LEASE);
 const leaseBefore=leaseRow(file);
 const out=await production(ARGV(),file);
 assert.equal(out.exit,0,JSON.stringify(out.result));
 assert.equal(out.result.outcome,'activated');
 assert.deepEqual(leaseRow(file),leaseBefore,'the REST --activate path leaves the Film drain lease untouched');
 const posts=out.calls.filter(c=>c.method==='POST'&&c.body).map(c=>JSON.parse(c.body));
 const batches=posts.filter(p=>p.batch);
 for(const batch of batches)for(const item of batch.batch){
  assert.equal(/projection_run/.test(item.sql),false,'operator SQL never names projection_run');
 }
}
{
 const {file}=world();
 const out=await production(ARGV(),file,{loseScopeReply:true});
 assert.equal(out.exit,0,JSON.stringify(out.result));
 assert.deepEqual([out.result.outcome,out.result.scopeNote],['activated','scope_insert_reply_lost']);
 assert.equal(out.calls.filter(c=>c.body&&/INSERT INTO catalog_enrichment_scope /.test(c.body)).length,1);
 assert.equal(rows(file,"SELECT bootstrap_state FROM catalog_enrichment_scope WHERE scope='person'")[0].bootstrap_state,'done');
}
{
 const {file}=world();
 const mock=rest(file);
 let fired=false;
 const inner=mock.fetchImpl;
 const fetchImpl=async(url,init)=>{if(!fired&&init.body&&JSON.parse(init.body).batch?.[0]?.sql.startsWith('INSERT INTO catalog_enrichment_scope')){fired=true;sql(file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");}return inner(url,init);};
 const out=await Op.runPersonEnrichmentActivationProduction({argv:ARGV(),env:ENV,fetchImpl,now:()=>NOW});
 assert.equal(out.exit,3);assert.deepEqual([out.result.outcome,out.result.problems],['refused',['scope_not_written']]);
 assert.deepEqual([out.result.writeState,out.result.writes],['none',false]);
 assert.deepEqual(out.result.effects,{scopeInserted:false,bootstrapRows:0,bootstrapPages:0});
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM catalog_enrichment_scope WHERE scope='person'")[0].n,0);
}
{
 const {file}=world();
 const mock=rest(file);
 let pages=0;
 const inner=mock.fetchImpl;
 const fetchImpl=async(url,init)=>{
  const body=init.body?JSON.parse(init.body):null;
  if(body?.batch?.[0]?.sql.startsWith('INSERT INTO enrichment_signal')&&++pages===2)sql(file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");
  return inner(url,init);
 };
 const out=await Op.runPersonEnrichmentActivationProduction({argv:ARGV(),env:ENV,fetchImpl,now:()=>NOW});
 assert.equal(out.exit,3);
 assert.deepEqual([out.result.outcome,out.result.writeState,out.result.writes,out.result.partial,out.result.retry],['stopped','partial',true,true,false]);
 assert.deepEqual(out.result.effects,{scopeInserted:true,bootstrapRows:50,bootstrapPages:1});
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted'")[0].n,50);
 assert.equal(controlRow(file).state,'active');
}
{
 const {file}=world();
 const mock=rest(file);
 let pages=0;
 const inner=mock.fetchImpl;
 const fetchImpl=async(url,init)=>{
  const body=init.body?JSON.parse(init.body):null;
  if(body?.batch?.[0]?.sql.startsWith('INSERT INTO enrichment_signal')&&++pages===2)return {ok:false,status:400,json:async()=>({success:false,errors:[{message:'rejected'}]})};
  return inner(url,init);
 };
 const out=await Op.runPersonEnrichmentActivationProduction({argv:ARGV(),env:ENV,fetchImpl,now:()=>NOW});
 assert.equal(out.exit,3);
 assert.deepEqual([out.result.reason,out.result.writeState,out.result.writes,out.result.retry],['statement_failed','unknown',null,false]);
 assert.equal(controlRow(file).state,'active');
}

console.log('person enrichment activation production operator: ok');
