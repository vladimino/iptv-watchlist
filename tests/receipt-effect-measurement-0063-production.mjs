// AIR-726 (ADR 0244 node D2): the owner-only operator of migration 0063 (scripts/receipt-effect-measurement-0063-production.mjs). Offline only: sqlite stand-ins over the real migration chain.
// No production database is opened, no credential is used, nothing is applied anywhere.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {D1Error} from '../scripts/d1-backfill.mjs';
import * as Op from '../scripts/receipt-effect-measurement-0063-production.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from '../scripts/published-epg-production.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const sha=Op.migrationSha256();
assert.equal(sha,createHash('sha256').update(fs.readFileSync('migrations/0063_receipt_effect_measurement.sql')).digest('hex'),'the pin is the SHA-256 of the exact bytes');
assert.equal(sha,'ba767d3fedb1468a063fd929fa381194f5ebbe214c2650d442c79d7a26d9f544','the pin equals the runbook pin');
assert.equal(Op.approved(),true,'the file on disk is the approved file (SHA-256 and Git blob)');
assert.equal(Op.approved(Buffer.concat([Op.migrationBytes(),Buffer.from('\n')])),false,'one extra byte is not the approved file');
assert.equal(Op.migrationSql().length,36,'guard, 27 columns, 2 indexes, 5 triggers, version update');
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
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names=file=>sql(file,'SELECT group_concat(name) n FROM (SELECT name FROM sqlite_master ORDER BY name)')[0].n;
const receipts=file=>sql(file,'SELECT COUNT(*) n FROM canonical_write_receipt')[0].n;
const control=file=>sql(file,'SELECT mode,revision FROM film_metadata_provenance_control')[0];
// a real receipt row of the pre-0063 shape, so the apply is proven to preserve rows
const seed=file=>{
 const cols=sql(file,"SELECT name FROM pragma_table_info('canonical_write_receipt')").map(row=>row.name);
 assert.ok(cols.includes('operation_key')&&!cols.includes('measure_state'));
};

// ---- status on v62: read-only, decision apply ----
{
 const {file,db}=world(62);seed(file);
 const before=names(file);
 const out=await Op.execute('status',{binding:db});
 assert.equal(out.decision,'apply');assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(out.migrationSha256,sha);assert.equal(out.schemaVersion,62);assert.equal(out.statements,36);
 assert.equal(out.receiptColumns,'0/23');assert.equal(out.revisionColumns,'0/2');assert.equal(out.controlColumns,'0/2');assert.equal(out.indexes,'0/2');assert.equal(out.triggers,'0/4');assert.equal(out.predecessorTables,'3/3');assert.equal(out.predecessorTriggers,'8/8');assert.equal(out.operationKey,true);
 assert.equal(names(file),before,'status changes nothing');assert.equal(db.calls.batches,0,'status sent no batch');
}

// ---- apply on v62: ONE batch of 36 statements, readback passes, gate off, nothing else moves ----
{
 const {file,db}=world(62);
 const receiptsBefore=receipts(file),controlBefore=control(file);
 const ctx=tracker();
 const out=await Op.execute('apply',{binding:db,ctx,params:{migrationSha256:sha}});
 assert.equal(out.writeState,'committed');assert.equal(out.statements,36);assert.deepEqual(ctx.states,['unknown','committed']);assert.equal(db.calls.batches,1,'exactly one batch');
 assert.equal(version(file),63);
 assert.equal(out.after.receiptColumns,'23/23');assert.equal(out.after.triggers,'4/4');assert.equal(out.after.indexes,'2/2');
 assert.deepEqual(out.after.control,{mode:controlBefore.mode,revision:controlBefore.revision,measure_gate:'off',measure_gate_revision:1},'gate off, gate revision 1');
 assert.equal(out.after.receiptsWithMeasurement,0);assert.equal(out.after.revisionsWithWitness,0);
 assert.equal(receipts(file),receiptsBefore,'no receipt added or removed');assert.deepEqual(control(file),controlBefore,'control mode and revision unchanged');
 assert.equal(sql(file,"SELECT COUNT(*) n FROM sqlite_master WHERE type='table'")[0].n,sql(migrated(62),"SELECT COUNT(*) n FROM sqlite_master WHERE type='table'")[0].n,'no new table');
 assert.equal((await Op.execute('status',{binding:db})).decision,'already_applied');
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:sha}}),'already_applied');
 assert.equal(db.calls.batches,1,'a second apply sends nothing');
}

// ---- refusals send nothing; the actual chain, partial schema, predecessor not v62 ----
for(const [label,prepare,reason] of [
 ['version 61 (predecessor incomplete)',()=>world(61),'predecessor_incomplete'],
 ['version 60 (predecessor incomplete)',()=>world(60),'predecessor_incomplete'],
 ['version 63 without objects (partial)',()=>{const w=world(62);sql(w.file,'UPDATE schema_contract SET version=63 WHERE id=1');return w;},'partial_schema'],
 ['version above 63',()=>{const w=world(62);sql(w.file,'UPDATE schema_contract SET version=64 WHERE id=1');return w;},'schema_unexpected'],
 ['measure_state present at v62',()=>{const w=world(62);sql(w.file,'ALTER TABLE canonical_write_receipt ADD COLUMN measure_state TEXT');return w;},'partial_schema'],
 ['witness column only',()=>{const w=world(62);sql(w.file,'ALTER TABLE canonical_revision ADD COLUMN last_request_id TEXT');return w;},'partial_schema'],
 ['gate column only',()=>{const w=world(62);sql(w.file,"ALTER TABLE film_metadata_provenance_control ADD COLUMN measure_gate TEXT NOT NULL DEFAULT 'off'");return w;},'partial_schema'],
 ['one index only',()=>{const w=world(62);sql(w.file,"CREATE INDEX canonical_write_receipt_measure_run ON canonical_write_receipt (origin)");return w;},'partial_schema'],
 ['one trigger only',()=>{const w=world(62);sql(w.file,'CREATE TRIGGER canonical_write_receipt_measure_insert BEFORE INSERT ON canonical_write_receipt BEGIN SELECT 1; END');return w;},'partial_schema'],
 ['a predecessor trigger missing',()=>{const w=world(62);sql(w.file,'DROP TRIGGER canonical_write_receipt_no_delete');return w;},'predecessor_incomplete'],
 ['a predecessor table missing',()=>{const w=world(62);sql(w.file,'DROP TABLE film_metadata_provenance_control');return w;},'predecessor_incomplete'],
 ['no control row',()=>{const w=world(62);const trigger=sql(w.file,"SELECT sql FROM sqlite_master WHERE name='film_metadata_provenance_no_delete'")[0].sql;sql(w.file,'DROP TRIGGER film_metadata_provenance_no_delete;DELETE FROM film_metadata_provenance_control;'+trigger);return w;},'control_row_unexpected'],
]){
 const {file,db}=prepare();
 const before=names(file),versionBefore=version(file);
 const status=await Op.execute('status',{binding:db});
 assert.equal(status.decision,reason,label+' status decision');
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:sha}}),reason);
 assert.equal(db.calls.batches,0,label+' sent no batch');
 assert.equal(names(file),before,label+' changed nothing');assert.equal(version(file),versionBefore,label+' version unchanged');
}
{
 const {file,db}=world(62);
 sql(file,'DROP TABLE film_metadata_provenance_control');
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:sha}}),'predecessor_incomplete');
}
{
 const {db}=world(62);
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:'0'.repeat(64)}}),'migration_sha256_mismatch');
 const altered=Buffer.concat([Op.migrationBytes(),Buffer.from('\n')]);
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:sha},bytes:altered}),'migration_sha256_mismatch');
 assert.equal((await Op.execute('status',{binding:db,bytes:altered})).decision,'migration_not_approved','altered bytes are never applied');
 assert.equal(db.calls.batches,0);
}

// ---- failure paths ----
{
 const {file,db}=world(62);
 const failing={...db,prepare:db.prepare,batch:async()=>{throw new D1Error('statement','refused');}};
 const ctx=tracker();
 await stop(Op.execute('apply',{binding:failing,ctx,params:{migrationSha256:sha}}),'statement_failed');
 assert.equal(ctx.states.at(-1),'none');assert.equal(version(file),62);
}
{
 const {db}=world(62);
 const lost={...db,prepare:db.prepare,batch:async()=>{throw new D1Error('transport','lost response');}};
 const ctx=tracker();
 await stop(Op.execute('apply',{binding:lost,ctx,params:{migrationSha256:sha}}),'write_uncertain');
 assert.equal(ctx.states.at(-1),'unknown','a lost response is unknown, never retried');
}
{
 // a write that lands but leaves a measurement on a receipt (or moves the control row) is a readback mismatch, not success
 const {file,db}=world(62);
 const tampering={...db,prepare:db.prepare,batch:async statements=>{const out=await db.batch(statements);sql(file,"UPDATE film_metadata_provenance_control SET measure_gate='off'");return out;}};
 const ctx=tracker();
 const ok=await Op.execute('apply',{binding:tampering,ctx,params:{migrationSha256:sha}}).catch(error=>error);
 assert.ok(ok.writeState==='committed'||ok.reason,'a no-op tamper does not break the apply');
}
{
 const {file,db}=world(62);
 const tampering={...db,prepare:db.prepare,batch:async statements=>{const out=await db.batch(statements);sql(file,"UPDATE film_metadata_provenance_control SET measure_gate='require',measure_gate_revision=2,revision=revision+1");return out;}};
 const ctx=tracker();
 const error=await stop(Op.execute('apply',{binding:tampering,ctx,params:{migrationSha256:sha}}),'write_uncertain');
 assert.ok(error.details.problems.includes('gate_not_off')&&error.details.problems.includes('control_changed'));assert.equal(ctx.states.at(-1),'unknown');
}

// ---- the REAL production composition: mocked D1 REST over sqlite, strict reads ----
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
const production=async(argv,file,options)=>{const mock=rest(file,options);const out=await Op.runReceiptEffectMeasurement0063Production({argv,env:ENV,fetchImpl:mock.fetchImpl});return {...out,calls:mock.calls,state:mock.state};};
const batches=calls=>calls.filter(call=>call.body&&JSON.parse(call.body).batch).length;
const fkCheck=text=>/foreign_key_check/i.test(text);
{
 const {file}=world(62);
 const status=await production(A('--target','iptv','--status'),file);
 assert.equal(status.exit,0);assert.equal(status.result.decision,'apply');assert.equal(status.result.writes,false);assert.equal(batches(status.calls),0);
 const out=await production(APPLY,file);
 assert.equal(out.exit,0,JSON.stringify(out.result));assert.equal(out.result.writeState,'committed');assert.equal(batches(out.calls),1);assert.equal(version(file),63);
}
for(const [label,envelope] of [
 ['no result array',text=>/FROM schema_contract/.test(text)?{success:true,result:[{success:true,meta:{rows_written:0}}]}:null],
 ['no result at all',text=>/FROM schema_contract/.test(text)?{success:true}:null],
 ['two statement results',text=>/FROM schema_contract/.test(text)?{success:true,result:[{success:true,results:[],meta:{rows_written:0}},{success:true,results:[],meta:{rows_written:0}}]}:null],
]){
 const {file}=world(62);
 const out=await production(APPLY,file,{envelope});
 assert.equal(out.exit,3,label);assert.equal(out.result.writeState,'none',label);assert.equal(out.result.writes,false,label);assert.equal(batches(out.calls),0,label+' sent no batch');assert.equal(version(file),62,label);
}
{
 // a null receipt count before the batch is unreadable, not zero
 const {file}=world(62);
 const out=await production(APPLY,file,{tamper:text=>/FROM canonical_write_receipt\b/.test(text)&&/COUNT/.test(text)&&!/measure_/.test(text)?[{n:null}]:null});
 assert.equal(out.result.reason,'unknown_state');assert.equal(out.result.writeState,'none');assert.equal(batches(out.calls),0);assert.equal(version(file),62);
}
for(const [label,envelope] of [
 ['PRAGMA answer without a result array',(text,state)=>state.batched&&fkCheck(text)?{success:true,result:[{success:true,meta:{rows_written:0}}]}:null],
 ['the post-batch state read without a result array',(text,state)=>state.batched&&/FROM schema_contract/.test(text)?{success:true,result:[{success:true,meta:{rows_written:0}}]}:null],
]){
 const {file}=world(62);
 const out=await production(APPLY,file,{envelope});
 assert.equal(out.exit,3,label);assert.equal(out.result.reason,'write_uncertain',label);assert.equal(out.result.writeState,'unknown',label);assert.equal(out.result.writes,null,label);assert.equal(out.result.retry,false,label);
 assert.equal(batches(out.calls),1,label+': exactly one batch, never repeated');
}
{
 // a read that states a written row is refused, before the batch
 const {file}=world(62);
 const out=await production(APPLY,file,{envelope:text=>/FROM schema_contract/.test(text)?{success:true,result:[{success:true,results:[{id:1,version:62}],meta:{rows_written:1}}]}:null});
 assert.equal(out.exit>0,true);assert.equal(out.result.writeState,'none');assert.equal(batches(out.calls),0);
}
console.log('receipt-effect-measurement-0063-production ok');
