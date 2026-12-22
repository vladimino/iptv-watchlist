import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-760 (ADR 0236 card O1): the owner-only operator of migration 0058 (scripts/canonical-person-0058-production.mjs). Offline only: sqlite stand-ins over the real migration chain.
// No production database is opened, no credential is used, nothing is applied anywhere.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import * as Op from '../scripts/canonical-person-0058-production.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from '../scripts/published-epg-production.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const sha=Op.migrationSha256();
assert.equal(sha,createHash('sha256').update(fs.readFileSync('migrations/0058_canonical_person.sql')).digest('hex'),'the pin is the SHA-256 of the exact bytes');
assert.equal(Op.approved(),true,'the file on disk is the approved file (SHA-256 and Git blob)');
assert.equal(Op.approved(Buffer.concat([Op.migrationBytes(),Buffer.from('\n')])),false,'one extra byte is not the approved file');
{const marked=Op.migrationSql().filter(text=>text.includes('?'));assert.equal(marked.length,2,'two statements');assert.equal(marked.join('').split('?').length-1,3,'hold three GLOB wildcards ?, so the statements must go out pre-rendered and never through bind()');}
assert.equal(Op.migrationSql().length,68,'guard, ten tables, nine indexes, 45 triggers, marker, fence, version update');
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason));return error;}assert.fail('expected '+reason);};
const tracker=()=>{const states=[];return {states,track:state=>states.push(state)};};
const A=(...args)=>['node','op',...args];

// ---- arguments ----
assert.deepEqual(Op.parseArgs(A()),{report:{configured:false,writes:false,writeState:'none'}},'default is a read-only no-op report');
assert.equal(Op.parseArgs(A('--target','iptv')).command,'status','status is the default command');
for(const bad of [A('--apply'),A('--status','--apply','--target','iptv'),A('--target','other'),A('--target','iptv','--apply'),A('--target','iptv','--apply','--confirm','status','--migration-sha256',sha),A('--target','iptv','--apply','--confirm','apply'),A('--target','iptv','--apply','--confirm','apply','--migration-sha256','abc'),A('--target','iptv','--status','--confirm','apply'),A('--bogus')])
 assert.throws(()=>Op.parseArgs(bad),error=>error.name==='OperatorStop',JSON.stringify(bad));
assert.deepEqual(Op.parseArgs(A('--target','iptv','--apply','--confirm','apply','--migration-sha256',sha)),{command:'apply',params:{migrationSha256:sha}});

const world=version=>{const file=migrated(version);return {file,db:d1Standin(file)};};
const legacy=file=>sql(file,'SELECT (SELECT COUNT(*) FROM person) p,(SELECT COUNT(*) FROM person_external_id) e,(SELECT COUNT(*) FROM person_alias) a,(SELECT COUNT(*) FROM film_person_credit) c')[0];
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const personObjects=file=>sql(file,"SELECT COUNT(*) n FROM sqlite_master WHERE name IN ("+[...Op.DATA_TABLES,'canonical_person_authority','canonical_person_cas'].map(name=>"'"+name+"'").join(',')+")")[0].n;
const marker=file=>sql(file,'SELECT mode,cutover,generation FROM film_person_authority WHERE id=1')[0];

// ---- status on v57: read-only, decision apply ----
{
 const {file,db}=world(57);
 const names=sql(file,'SELECT group_concat(name) n FROM sqlite_master')[0].n;
 const out=await Op.execute('status',{binding:db});
 assert.equal(out.decision,'apply');assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(out.migrationSha256,sha);assert.equal(out.schemaVersion,57);assert.equal(out.statements,68);
 assert.equal(out.tables,'0/10');assert.equal(out.indexes,'0/9');assert.equal(out.triggers,'0/45');assert.equal(out.predecessor0057,true);assert.equal(out.personAuthority,null);
 assert.equal(sql(file,'SELECT group_concat(name) n FROM sqlite_master')[0].n,names,'status changes nothing');assert.equal(db.calls.batches,0,'status sent no batch');
}

// ---- apply on v57: ONE batch of 68 statements, readback passes, nothing else moves ----
{
 const {file,db}=world(57);
 const legacyBefore=legacy(file),markerBefore=marker(file);
 const ctx=tracker();
 const out=await Op.execute('apply',{binding:db,ctx,params:{migrationSha256:sha}});
 assert.equal(out.writeState,'committed');assert.equal(out.statements,68);assert.deepEqual(ctx.states,['unknown','committed']);assert.equal(db.calls.batches,1,'exactly one batch');
 assert.equal(version(file),58);assert.equal(personObjects(file),10);
 assert.deepEqual(out.after.personAuthority,{mode:'legacy',generation:0});assert.equal(out.after.fence,1);assert.equal(out.after.shadowRows,0);
 assert.deepEqual(legacy(file),legacyBefore,'legacy rows untouched');assert.deepEqual(marker(file),markerBefore,'Film/Person marker unchanged');
 const again=await Op.execute('status',{binding:db});
 assert.equal(again.decision,'already_applied');
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:sha}}),'already_applied');
 assert.equal(db.calls.batches,1,'a repeat sends nothing');
}

// ---- refusals send nothing ----
for(const [label,prepare,reason] of [
 ['version 56',()=>world(56),'schema_unexpected'],
 ['partial schema',()=>{const w=world(57);sql(w.file,'CREATE TABLE person_record (x INTEGER)');return w;},'partial_schema'],
 ['person authority row without the schema',()=>{const w=world(57);sql(w.file,"CREATE TABLE canonical_person_authority (id INTEGER, mode TEXT, generation INTEGER); INSERT INTO canonical_person_authority VALUES (1,'legacy',0)");return w;},'partial_schema'],
 ['predecessor 0057 missing',()=>{const w=world(57);sql(w.file,'DROP TABLE event_publication');return w;},'predecessor_incomplete'],
 ['Film/Person marker held',()=>{const w=world(57);sql(w.file,"DROP TRIGGER film_person_authority_transition; DROP TRIGGER film_person_authority_needs_baseline; UPDATE film_person_authority SET mode='d1', cutover='held' WHERE id=1");return w;},'film_person_marker_unexpected'],
 ['Film/Person marker missing',()=>{const w=world(57);sql(w.file,'DROP TRIGGER film_person_authority_no_delete; DELETE FROM film_person_authority');return w;},'film_person_marker_unexpected'],
]){
 const {file,db}=prepare();
 const before=sql(file,'SELECT group_concat(name) n FROM sqlite_master')[0].n;
 const status=await Op.execute('status',{binding:db});
 assert.equal(status.decision,reason,label+' status decision');
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:sha}}),reason);
 assert.equal(db.calls.batches,0,label+' sent no batch');
 assert.equal(sql(file,'SELECT group_concat(name) n FROM sqlite_master')[0].n,before,label+' changed nothing');
}
{
 const {db}=world(57);
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:'0'.repeat(64)}}),'migration_sha256_mismatch');
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:sha},bytes:Buffer.concat([Op.migrationBytes(),Buffer.from('\n')])}),'migration_sha256_mismatch');
 assert.equal(db.calls.batches,0);
}

// ---- failure paths ----
// A proven statement rejection with the state unchanged is "not applied"; anything else is write_uncertain and is never retried.
{
 const {file,db}=world(57);
 const failing={...db,prepare:db.prepare,batch:async()=>{throw new D1Error('statement','refused');}};
 const ctx=tracker();
 const error=await stop(Op.execute('apply',{binding:failing,ctx,params:{migrationSha256:sha}}),'statement_failed');
 assert.equal(ctx.states.at(-1),'none');assert.equal(version(file),57);assert.ok(error);
}
{
 const {db}=world(57);
 const lost={...db,prepare:db.prepare,batch:async()=>{throw new D1Error('transport','lost response');}};
 const ctx=tracker();
 await stop(Op.execute('apply',{binding:lost,ctx,params:{migrationSha256:sha}}),'write_uncertain');
 assert.equal(ctx.states.at(-1),'unknown','a lost response is unknown, never retried');
}
{
 // A write that lands but moves a legacy row is a readback mismatch, not success.
 const {file,db}=world(57);
 const tampering={...db,prepare:db.prepare,batch:async statements=>{const out=await db.batch(statements);sql(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:9',1,'2026-12-05T10:00:00.000Z')");sql(file,"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/x','actor/x',1,'2026-12-05T10:00:00.000Z')");return out;}};
 const ctx=tracker();
 const error=await stop(Op.execute('apply',{binding:tampering,ctx,params:{migrationSha256:sha}}),'write_uncertain');
 assert.ok(error.details.problems.includes('legacy_changed'));assert.equal(ctx.states.at(-1),'unknown');
}

// ---- the REAL production composition: mocked D1 REST over sqlite, strict reads (AIR-760 review P1) ----
// A malformed HTTP 200 (no result rows array, two statement results, a null count) must never become an empty table or a zero. Before the batch it fails closed with nothing sent;
// after the batch an unreadable readback is write_uncertain with `retry:false`, never a committed exit 0.
const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE',NODE_USE_ENV_PROXY:''};
const rest=(file,{envelope=null,tamper=null}={})=>{
 const calls=[],state={batched:false};
 const lite=(input,json)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});
 const answer=(body,code=200)=>({ok:code>=200&&code<300,status:code,json:async()=>body});
 const fetchImpl=async(url,init)=>{
  calls.push({url:String(url),method:init.method,body:init.body});
  if(String(url).endsWith('/time_travel/bookmark'))return answer({success:true,result:{bookmark:'bookmark-'+calls.length}});
  if(init.method==='GET')return answer({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
  const body=JSON.parse(init.body);
  if(body.batch){
   const result=lite('BEGIN;\n'+body.batch.map(item=>item.sql).join('\n')+'\nCOMMIT;');
   if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
   state.batched=true;
   return answer({success:true,result:body.batch.map(()=>({success:true,results:[],meta:{rows_written:1}}))});
  }
  const text=String(body.sql);
  const raw=envelope&&envelope(text,state);
  if(raw)return answer(raw);
  const result=lite(text,true);
  if(result.status!==0)return answer({success:false,errors:[{message:String(result.stderr).trim()}]},400);
  const out=String(result.stdout).trim();
  let list=out?JSON.parse(out):[];
  if(tamper)list=tamper(text,list,state)||list;
  return answer({success:true,result:[{success:true,results:list,meta:{rows_written:0}}]});
 };
 return {fetchImpl,calls,state};
};
const APPLY=A('--target','iptv','--apply','--confirm','apply','--migration-sha256',sha);
const production=async(argv,file,options)=>{const mock=rest(file,options);const out=await Op.runCanonicalPerson0058Production({argv,env:ENV,fetchImpl:mock.fetchImpl});return {...out,calls:mock.calls,state:mock.state};};
const batches=calls=>calls.filter(call=>call.body&&JSON.parse(call.body).batch).length;
const fkCheck=text=>/foreign_key_check/i.test(text);
// the happy path through the real wrapper: status, then apply with every read exact
{
 const {file}=world(57);
 const status=await production(A('--target','iptv','--status'),file);
 assert.equal(status.exit,0);assert.equal(status.result.decision,'apply');assert.equal(status.result.writes,false);assert.equal(batches(status.calls),0);
 const out=await production(APPLY,file);
 assert.equal(out.exit,0,JSON.stringify(out.result));assert.equal(out.result.writeState,'committed');assert.equal(batches(out.calls),1);assert.equal(version(file),58);
}
// before the batch: malformed reads fail closed and send nothing
for(const [label,envelope] of [
 ['no result array',text=>/FROM schema_contract/.test(text)?{success:true,result:[{success:true,meta:{rows_written:0}}]}:null],
 ['no result at all',text=>/FROM schema_contract/.test(text)?{success:true}:null],
 ['two statement results',text=>/FROM schema_contract/.test(text)?{success:true,result:[{success:true,results:[],meta:{rows_written:0}},{success:true,results:[],meta:{rows_written:0}}]}:null],
 ['an unsuccessful statement result',text=>/FROM schema_contract/.test(text)?{success:true,result:[{success:false,results:[],meta:{rows_written:0}}]}:null],
]){
 const {file}=world(57);
 const out=await production(APPLY,file,{envelope});
 assert.equal(out.exit,3,label);assert.equal(out.result.writeState,'none',label);assert.equal(out.result.writes,false,label);assert.equal(batches(out.calls),0,label+' sent no batch');assert.equal(version(file),57,label);
}
// a null zero-shadow or legacy count before the batch is unreadable, not zero
{
 const {file}=world(57);
 const out=await production(APPLY,file,{tamper:text=>/FROM person\b/.test(text)&&/AS person/.test(text)?[{person:null,person_external_id:0,person_alias:0,film_person_credit:0}]:null});
 assert.equal(out.result.reason,'unknown_state');assert.equal(out.result.writeState,'none');assert.equal(batches(out.calls),0);assert.equal(version(file),57);
}
// after the batch: a malformed PRAGMA foreign_key_check answer must not become success
for(const [label,envelope] of [
 ['PRAGMA answer without a result array',(text,state)=>state.batched&&fkCheck(text)?{success:true,result:[{success:true,meta:{rows_written:0}}]}:null],
 ['PRAGMA answer with no result',(text,state)=>state.batched&&fkCheck(text)?{success:true}:null],
 ['the post-batch state read without a result array',(text,state)=>state.batched&&/FROM schema_contract/.test(text)?{success:true,result:[{success:true,meta:{rows_written:0}}]}:null],
]){
 const {file}=world(57);
 const out=await production(APPLY,file,{envelope});
 assert.equal(out.exit,3,label);assert.equal(out.result.reason,'write_uncertain',label);assert.equal(out.result.writeState,'unknown',label);assert.equal(out.result.writes,null,label);assert.equal(out.result.retry,false,label);
 assert.equal(batches(out.calls),1,label+': exactly one batch, never repeated');
}
// after the batch: a null shadow-row count is not a zero
{
 const {file}=world(57);
 const out=await production(APPLY,file,{tamper:(text,list,state)=>state.batched&&/FROM person_record\b/.test(text)?[{n:null}]:null});
 assert.equal(out.exit,3);assert.equal(out.result.reason,'write_uncertain');assert.equal(out.result.writeState,'unknown');assert.equal(batches(out.calls),1);
}
// a read that states a written row is refused (accountedFetch), before the batch
{
 const {file}=world(57);
 const out=await production(APPLY,file,{envelope:text=>/FROM schema_contract/.test(text)?{success:true,result:[{success:true,results:[{id:1,version:57}],meta:{rows_written:1}}]}:null});
 assert.equal(out.exit>0,true);assert.equal(out.result.writeState,'none');assert.equal(batches(out.calls),0);
}
console.log('canonical-person-0058-production ok');
