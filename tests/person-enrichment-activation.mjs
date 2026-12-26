// AIR-765 / ADR 0236 O4: the dormant operator that activates the Catalog Enrichment PERSON scope
// (src/person-enrichment-activation.js) on the real migrated schema. Catalog Enrichment control is already
// active (Film enrichment runs). Other scopes may exist. There is no cutoff. The Worker must not import it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as A from '../src/person-enrichment-activation.js';
import * as S from '../src/catalog-enrichment-store.js';
import * as E from '../src/person-enrichment-executor.js';

const T='2026-12-21T10:00:00.000Z';
const GO='https://trello.com/c/JYWbgtzZ#comment-owner-go';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const CANONICAL="UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;";
const sql=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=String(r.stdout).trim();return o?JSON.parse(o):[];};
const rowsOr=(file,text)=>{try{return rows(file,text);}catch{return null;}};
const pad=n=>String(n).padStart(4,'0');
const person=i=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:p${pad(i)}','p${pad(i)}',1,'${T}');`;
function world({open=true,canonical=true,held=false,people=true,control='active',rated=true,upTo=Infinity}={}){
 const file=migrated(upTo);
 if(open)sql(file,OPEN);
 if(held)sql(file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");
 if(canonical)sql(file,CANONICAL);
 if(rated)sql(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,bootstrap_state,revision,updated_at) VALUES ('rated',1,1,'2026-11-01T00:00:00.000Z','done',1,'${T}')`);
 if(control==='active')sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,1,'${T}','seed:film')`);
 else if(control==='inactive')sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','seed')`);
 else if(control==='paused')sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'paused',1,1,'${T}','seed:pause')`);
 if(people)sql(file,Array.from({length:100},(_,i)=>person(i)).join(''));
 return {file,env:{DB:d1Standin(file)}};
}
function interleaved(file,{before=null,after=null,binding=null}={}){
 const real=d1Standin(file);
 const state={blind:false,batches:0};
 const DB={...real,prepare(text){if(state.blind&&/catalog_enrichment_scope/.test(text))throw new Error('d1 unavailable');return real.prepare(text);},async batch(statements){state.batches++;if(before)await before(statements,state);const out=await real.batch(statements);if(after)await after(statements,state);return out;}};
 return {env:{DB,...(binding?{PERSON_ENRICHMENT_WORKFLOW:binding}:{})},state};
}
const op=(over={})=>({by:'operator:AIR-765',at:T,goReference:GO,...over});
const snapshot=file=>JSON.stringify([rowsOr(file,'SELECT * FROM catalog_enrichment_scope ORDER BY scope'),rowsOr(file,'SELECT state,generation,revision,updated_by FROM catalog_enrichment_control'),rowsOr(file,"SELECT kind,subject,state,cause_ref FROM enrichment_signal WHERE kind LIKE 'person_%' ORDER BY subject"),rowsOr(file,'SELECT mode,cutover,generation FROM film_person_authority'),rowsOr(file,'SELECT mode,generation FROM canonical_person_authority')]);
const isScopeInsert=statements=>/INSERT INTO catalog_enrichment_scope/.test(statements[0].text);
const isPage=statements=>/INSERT INTO enrichment_signal/.test(statements[0]?.text||'')||/UPDATE catalog_enrichment_scope SET bootstrap_cursor/.test(statements.at(-1)?.text||'');
const controlRow=file=>rows(file,'SELECT state,generation,revision,updated_by FROM catalog_enrichment_control')[0]||null;
const personScope=file=>rows(file,"SELECT scope,activated,enabled,cutoff_at,bootstrap_state,revision FROM catalog_enrichment_scope WHERE scope='person'")[0]||null;
const leaseRow=file=>rows(file,"SELECT projection,lease_id,lease_until FROM projection_run WHERE projection='catalog_enrichment'")[0]||null;
const LIVE_LEASE="INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-live-p001','2026-12-21T10:04:00.000Z','2026-12-21T09:59:00.000Z')";

{
 const {file,env}=world();
 const before=snapshot(file);
 for(const [over,code] of [
  [{at:'now'},'invalid_time'],[{at:'2026-99-99T10:00:00.000Z'},'invalid_time'],
  [{goReference:undefined},'go_reference_missing'],[{goReference:'owner said yes'},'go_reference_missing'],
  [{goReference:'http://trello.com/c/JYWbgtzZ#x'},'go_reference_missing'],
  [{by:''},'invalid_operator'],[{by:'x'.repeat(121)},'invalid_operator'],
  [{by:'x'.repeat(100),goReference:'https://trello.com/c/JYWbgtzZ#comment-'+'a'.repeat(80)},'actor_too_long']
 ]){
  const out=await A.activatePerson(env,op(over));
  assert.equal(out.outcome,'refused',code);
  assert.ok(out.problems.includes(code),code+': '+JSON.stringify(out.problems));
  assert.deepEqual(out.effects,{scopeInserted:false,bootstrapRows:0,bootstrapPages:0});
 }
 assert.equal(snapshot(file),before,'a refused input writes nothing');
}

const refused=async(label,{file,env},expected,over={})=>{
 const before=snapshot(file);
 const out=await A.activatePerson(env,op(over));
 assert.equal(out.outcome,'refused',label+': '+JSON.stringify(out));
 assert.deepEqual(out.problems,expected,label);
 assert.equal(snapshot(file),before,label+': nothing was written');
 return out;
};

{
 await refused('r2 marker',world({open:false}),['film_person_marker_not_open']);
 const held=world({held:true});
 assert.deepEqual(rows(held.file,'SELECT mode,cutover FROM film_person_authority'),[{mode:'d1',cutover:'held'}]);
 const out=await refused('held marker',held,['film_person_marker_not_open']);
 assert.deepEqual(out.facts.filmPersonMarker,{state:'held',generation:3});
}
{
 const legacy=world({canonical:false});
 const out=await refused('legacy person authority',legacy,['person_authority_not_canonical']);
 assert.equal(out.facts.personAuthority.mode,'legacy');
}
{
 await refused('inactive control',world({control:'inactive'}),['control_not_active']);
 await refused('paused control',world({control:'paused'}),['control_not_active']);
 await refused('absent control',world({control:null}),['control_not_active']);
}
{
 const w=world();
 sql(w.file,LIVE_LEASE);
 const pre=await A.personActivationPreflight(w.env,{now:T});
 assert.equal(pre.ok,true,'a live Film drain lease is not a preflight refusal');
 assert.deepEqual(pre.facts.lease,{until:'2026-12-21T10:04:00.000Z'});
 assert.equal(pre.problems.includes('lease_held'),false);
 const leaseBefore=leaseRow(w.file);
 const out=await A.activatePerson(w.env,op({pageSize:40}));
 assert.equal(out.outcome,'activated',JSON.stringify(out.problems||out));
 assert.deepEqual(out.effects,{scopeInserted:true,bootstrapRows:100,bootstrapPages:3});
 assert.deepEqual(leaseRow(w.file),leaseBefore,'the Film drain lease is neither stolen nor released');
 assert.equal(controlRow(w.file).state,'active');
 assert.ok(controlRow(w.file).generation>1,'scope insert fences the previous Film drain generation without taking the lease');
 assert.equal(controlRow(w.file).updated_by,'seed:film');
}
{
 const w=world();
 sql(w.file,"INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-expired-p001','2026-12-21T09:00:00.000Z','2026-12-21T08:55:00.000Z')");
 const pre=await A.personActivationPreflight(w.env,{now:T});
 assert.equal(pre.ok,true,'an expired lease does not block');
 assert.equal(pre.facts.lease,null);
}
{
 const w=world();
 sql(w.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,revision,updated_at) VALUES ('person',1,1,'2026-11-01T00:00:00.000Z',1,'${T}')`);
 await refused('person scope with a cutoff',w,['scope_already_present']);
 const d=world();
 sql(d.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,revision,updated_at) VALUES ('person',1,0,NULL,1,'${T}')`);
 await refused('disabled person scope',d,['scope_already_present']);
}
{
 const w=world();
 sql(w.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,revision,updated_at) VALUES ('discovery',1,1,NULL,1,'${T}')`);
 sql(w.file,`INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,cause_ref,armed_at,attempts) VALUES ('admitted','tmdb:1','discovery','',1,0,'staged','x','${T}',0)`);
 const pre=await A.personActivationPreflight(w.env,{now:T});
 assert.equal(pre.ok,true,'other scopes and staged Film signals are allowed');
}
{
 for(const table of ['person_enrichment_state','person_portrait_source','canonical_person_authority']){
  const w=world();
  sql(w.file,`DROP TABLE ${table};`);
  const out=await refused('missing '+table,w,['schema_not_applied']);
  assert.ok(out.facts.missingTables.includes(table),table);
 }
 const trig=world();
 sql(trig.file,'DROP TRIGGER person_enrichment_admitted;');
 const dropped=await refused('missing admitted trigger',trig,['schema_not_applied']);
 assert.deepEqual(dropped.facts.missingTriggers,['person_enrichment_admitted']);
 const below=world({upTo:78,people:false,rated:false,control:null,canonical:false,open:false});
 assert.ok((await A.activatePerson(below.env,op())).problems.includes('schema_not_applied'),'schema below the portrait table refuses');
}

{
 const {file,env}=world();
 const generation=rows(file,'SELECT generation FROM film_person_authority')[0].generation;
 const personGen=rows(file,'SELECT generation FROM canonical_person_authority')[0].generation;
 const beforeBy=controlRow(file).updated_by;
 const out=await A.activatePerson(env,op({pageSize:40}));
 assert.equal(out.outcome,'activated',JSON.stringify(out.problems||out));
 assert.deepEqual(out.effects,{scopeInserted:true,bootstrapRows:100,bootstrapPages:3});
 assert.deepEqual([out.bootstrap.outcome,out.bootstrap.rows,out.bootstrap.pages],['done',100,3]);
 assert.equal(out.personScopeEnabled,true);
 assert.deepEqual(out.personScope,{scope:'person',activated:1,enabled:1,cutoffAt:null,bootstrapState:'done',revision:1});
 assert.equal(out.control.state,'active');
 assert.equal(out.control.updatedBy,beforeBy,'the operator never stamps the shared Film control actor');
 assert.equal(out.personCount,100);
 assert.equal(out.bootstrapSignals,100);
 assert.deepEqual(out.signals,[{kind:'person_admitted',state:'pending',count:100}]);
 assert.deepEqual(out.wake,{outcome:'deferred',reason:'no_workflow_binding'});
 assert.equal(rows(file,'SELECT generation FROM film_person_authority')[0].generation,generation);
 assert.equal(rows(file,'SELECT generation FROM canonical_person_authority')[0].generation,personGen);
 assert.ok(rows(file,'SELECT scope FROM catalog_enrichment_scope').some(r=>r.scope==='rated'),'existing Film scopes stay');
 assert.equal(personScope(file).cutoff_at,null);
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted' AND cause_ref='bootstrap'")[0].n,100);
 const before=snapshot(file);
 const again=await A.activatePerson(env,op());
 assert.deepEqual([again.outcome,again.reason],['noop','already_active']);
 assert.equal(snapshot(file),before,'a noop writes nothing');
 sql(file,person(500));
 assert.equal(rows(file,"SELECT cause_ref FROM enrichment_signal WHERE subject='person:p0500'")[0].cause_ref,'person','a Person created after activation is the live tail, not bootstrap');
}

{
 const {file}=world();
 const {env}=interleaved(file,{before:async(statements)=>{if(isScopeInsert(statements))sql(file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");}});
 const out=await A.activatePerson(env,op());
 assert.equal(out.outcome,'refused');assert.deepEqual(out.problems,['scope_not_written']);
 assert.equal(personScope(file),null);assert.equal(rows(file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind LIKE 'person_%'")[0].n,0);
}
{
 const {file}=world();
 const {env}=interleaved(file,{before:async(statements)=>{if(isScopeInsert(statements))sql(file,"UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;");}});
 const out=await A.activatePerson(env,op());
 assert.deepEqual([out.outcome,out.problems],['refused',['scope_not_written']]);
 assert.equal(personScope(file),null);
}
{
 const {file}=world();
 const {env}=interleaved(file,{before:async(statements)=>{if(isScopeInsert(statements))sql(file,"INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-live-p002','2026-12-21T10:04:00.000Z','2026-12-21T09:59:00.000Z')");}});
 const out=await A.activatePerson(env,op({pageSize:40}));
 assert.equal(out.outcome,'activated','a Film drain lease appearing at insert does not refuse the person scope');
 assert.deepEqual(out.effects,{scopeInserted:true,bootstrapRows:100,bootstrapPages:3});
 assert.deepEqual(leaseRow(file),{projection:'catalog_enrichment',lease_id:'lease-live-p002',lease_until:'2026-12-21T10:04:00.000Z'},'the Film drain lease is left in place');
}
{
 const {file}=world();
 sql(file,LIVE_LEASE);
 let pages=0;
 const {env}=interleaved(file,{after:async(statements)=>{if(isPage(statements)&&++pages===1)sql(file,"UPDATE projection_run SET lease_until='2026-12-21T10:08:00.000Z' WHERE projection='catalog_enrichment'");}});
 const out=await A.activatePerson(env,op({pageSize:40}));
 assert.equal(out.outcome,'activated','a Film drain renewing its lease between bootstrap pages does not stop Person bootstrap');
 assert.deepEqual(out.effects,{scopeInserted:true,bootstrapRows:100,bootstrapPages:3});
 assert.deepEqual(leaseRow(file),{projection:'catalog_enrichment',lease_id:'lease-live-p001',lease_until:'2026-12-21T10:08:00.000Z'},'the operator does not steal a renewed Film drain lease');
}
{
 const {file}=world();
 let pages=0;
 const {env}=interleaved(file,{after:async(statements)=>{if(isPage(statements)&&++pages===1)sql(file,"UPDATE catalog_enrichment_scope SET revision=revision+1 WHERE scope='person';");}});
 const out=await A.activatePerson(env,op({pageSize:40}));
 assert.deepEqual([out.outcome,out.reason],['stopped','revision_moved']);
 assert.deepEqual(out.effects,{scopeInserted:true,bootstrapRows:40,bootstrapPages:1});
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted'")[0].n,40);
 assert.equal(controlRow(file).state,'active');
}
{
 for(const [label,pagesBefore,rowsExpected] of [['after the insert',0,0],['between pages',1,40]]){
  const {file}=world();
  let pages=0;
  const held="UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;";
  const {env}=interleaved(file,{after:async(statements)=>{if(pagesBefore===0&&isScopeInsert(statements))sql(file,held);if(pagesBefore>0&&isPage(statements)&&++pages===pagesBefore)sql(file,held);}});
  const out=await A.activatePerson(env,op({pageSize:40}));
  assert.equal(out.outcome,'stopped',label);
  assert.equal(rows(file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted'")[0].n,rowsExpected,label);
  assert.equal(out.effects.bootstrapRows,rowsExpected,label);
  assert.equal(controlRow(file).state,'active',label);
  assert.ok(personScope(file),label);
 }
}
{
 const {file}=world();
 const {env}=interleaved(file,{after:async(statements)=>{if(isScopeInsert(statements))sql(file,"UPDATE catalog_enrichment_scope SET revision=revision+1 WHERE scope='person';");}});
 const out=await A.activatePerson(env,op({pageSize:40}));
 assert.deepEqual([out.outcome,out.reason],['stopped','scope_changed_after_insert']);
 assert.deepEqual(out.effects,{scopeInserted:'unknown',bootstrapRows:0,bootstrapPages:0});
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted'")[0].n,0);
}
{
 const {file}=world();
 const {env}=interleaved(file,{before:async(statements)=>{if(isScopeInsert(statements))sql(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,revision,updated_at) VALUES ('person',1,1,NULL,1,'2026-12-21T09:00:00.000Z');`);}});
 const out=await A.activatePerson(env,op({pageSize:40}));
 assert.deepEqual([out.outcome,out.reason],['stopped','scope_changed_after_insert']);
 assert.notEqual(out.effects.scopeInserted,true);
 assert.equal(out.effects.bootstrapRows,0);
}
{
 const {file}=world();
 const {env}=interleaved(file,{after:async(statements)=>{if(isScopeInsert(statements))throw new Error('reply lost');}});
 const out=await A.activatePerson(env,op({pageSize:40}));
 assert.deepEqual([out.outcome,out.scopeNote],['activated','scope_insert_reply_lost']);
 assert.equal(out.effects.scopeInserted,true);
 assert.equal(out.bootstrapSignals,100);
}
{
 const {file}=world();
 const {env}=interleaved(file,{before:async(statements)=>{if(isScopeInsert(statements))throw new Error('d1 down');}});
 await assert.rejects(A.activatePerson(env,op()),error=>error.code==='film_person_unavailable');
 assert.equal(personScope(file),null);
}

{
 const {file,env}=world();
 const first=await A.activatePerson(env,op({pageSize:40,maxPages:1}));
 assert.deepEqual([first.outcome,first.reason],['stopped','bootstrap_incomplete']);
 assert.equal(controlRow(file).state,'active','the shared control stays active on a partial Person bootstrap');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted'")[0].n,40);
 const second=await A.activatePerson(env,op({pageSize:40}));
 assert.equal(second.outcome,'activated');
 assert.deepEqual(second.effects,{scopeInserted:false,bootstrapRows:60,bootstrapPages:2});
 assert.equal(second.bootstrapSignals,100);
 assert.ok(rows(file,"SELECT version FROM enrichment_signal WHERE kind='person_admitted'").every(row=>row.version===1),'the resume never re-arms a signal');
 assert.equal(personScope(file).revision,1);
}

{
 const {file}=world();
 let pages=0;
 const {env}=interleaved(file,{after:async(statements)=>{if(isPage(statements)&&++pages===1)sql(file,person(100));}});
 const out=await A.activatePerson(env,op({pageSize:40}));
 assert.equal(out.outcome,'activated');
 assert.equal(rows(file,"SELECT cause_ref FROM enrichment_signal WHERE subject='person:p0100'")[0].cause_ref,'person','ON CONFLICT DO NOTHING keeps the live-tail cause');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted' AND cause_ref='bootstrap'")[0].n,100);
}

{
 const empty=world({people:false});
 const out=await A.activatePerson(empty.env,op({pageSize:40}));
 assert.equal(out.outcome,'activated');
 assert.deepEqual(out.effects,{scopeInserted:true,bootstrapRows:0,bootstrapPages:1});
 assert.equal(personScope(empty.file).bootstrap_state,'done');
}

{
 const {file}=world();
 const created=[];
 const binding={async create({id}){created.push({id,control:controlRow(file)?.state});},async get(){throw new Error('no instance');}};
 const {env}=interleaved(file,{binding});
 const out=await A.activatePerson(env,op({pageSize:40}));
 assert.equal(out.outcome,'activated');
 assert.deepEqual([out.wake.outcome,out.wake.mode],['kicked','created']);
 assert.equal(created.length,1);
 assert.match(created[0].id,/^person-\d+$/);assert.equal(created[0].control,'active','the instance is created after the control is active');
 const again=await A.activatePerson(env,op());
 assert.deepEqual([again.outcome,again.wake.outcome],['noop','kicked'],'a repeated call wakes again; the executor lease admits one instance');
}
{
 const {file,env}=world();
 let fail=true;
 const kick=async()=>{if(fail)throw new Error('kick failed');return {kicked:true,mode:'event'};};
 const out=await A.activatePerson(env,op({pageSize:40}),{kick});
 assert.deepEqual([out.outcome,out.wake.outcome],['activated','failed']);
 assert.equal(controlRow(file).state,'active');
 fail=false;
 const again=await A.activatePerson(env,op(),{kick});
 assert.deepEqual([again.outcome,again.wake.outcome],['noop','kicked']);
}
{
 const {file}=world();
 const created=[];
 const binding={async create({id}){created.push(id);},async get(){throw new Error('no instance');}};
 const {env}=interleaved(file,{binding});
 const out=await A.activatePerson(env,op({pageSize:40}),{kick:async()=>({kicked:false,reason:'lost'})});
 assert.deepEqual([out.outcome,out.wake.outcome],['activated','not_kicked']);
 const reconciled=await E.reconcilePerson(env);
 assert.equal(reconciled.result,'created','the periodic reconcile recovers a lost wake');
 assert.deepEqual(created,[reconciled.id]);
}

{
 const importers=[];
 for(const name of fs.readdirSync('src'))if(name.endsWith('.js')&&name!=='person-enrichment-activation.js'&&fs.readFileSync('src/'+name,'utf8').includes('person-enrichment-activation'))importers.push(name);
 assert.deepEqual(importers,[],'the Person activation is reachable only from the owner production operation');
 assert.doesNotMatch(fs.readFileSync('build.mjs','utf8'),/person-enrichment-activation/);
}
{
 const {env}=world();
 const pause=await S.changeControl(env,{action:'pause',expectedRevision:(await S.readControl(env)).revision,by:'owner',at:T});
 assert.equal(pause.outcome,'applied');
 assert.equal((await S.readControl(env)).state,'paused');
}

console.log('person enrichment activation operator: ok');
