import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-772 stage 2 compatibility (ADR 0238 decisions 1, 3.1-3.3, 7): the probe-aware, dual-writing chain code against the REAL migration chain, offline only (sqlite D1 stand-in).
// Three schema states for every consumer: old (version 66: columns and trigger absent, behaviour unchanged), new (version 67) and invalid (partial or unreadable: fail closed, typed).
// Covers: baseline seeding at claim, rebase, handoff and restart; the atomic dual write of a proof restart; the veto at identity_restarts=5 in the SQL and JS predicates, stopRecovery, the operator and the
// switch gate; the schema trigger refusing an old writer, a decrease and a sixth restart; a lost acknowledgement; a malformed or unreadable probe; and unchanged old behaviour.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Fence from '../src/canonical-producer-fence.js';
import * as Chain from '../src/canonical-producer-chain.js';
import {stopRecovery} from '../src/canonical-producer-events.js';
import {operatorReads,PRODUCER_OPEN_CHAINS_SQL,producerOpenChainsSql} from '../src/watchlist-membership.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-producer-ledger-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const sqliteRaw=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const OPEN=VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
function template(label,files){
 const file=path.join(root,label+'.sqlite');
 sqlite(file,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 sqlite(file,OPEN);
 return file;
}
const LEDGER_FILE='0067_producer_progress_identity_ledger.sql';
assert.ok(names.includes(LEDGER_FILE),'the migration file is part of the chain');
const NEW=template('new',names);
const OLD=template('old',names.filter(name=>name<LEDGER_FILE));
assert.equal(Number(rows(OLD,'SELECT version FROM schema_contract WHERE id=1')[0].version),66);
assert.ok(Number(rows(NEW,'SELECT version FROM schema_contract WHERE id=1')[0].version)>=67);

let copies=0;
const AT='2026-12-06T10:00:00.000Z';
const P='run-p',G=10;
function world(base,{mutate=null,onQuery=null,onBatch=null}={}){
 const file=path.join(root,'w-'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 sqlite(file,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+P+"',generation="+G+" WHERE id=1");
 if(mutate)sqlite(file,mutate);
 const queries=[];
 const env={DB:d1Standin(file,{onQuery:async text=>{queries.push(text);if(onQuery)await onQuery(text);},onBatch:async s=>{if(onBatch)await onBatch(s);}})};
 return {file,env,queries};
}
const chainRow=file=>rows(file,"SELECT * FROM canonical_producer_chain WHERE programme_run_id='"+P+"'")[0];
const NONCE='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const IDENTITY='producer_identity_unresolved';
const at=(i=0)=>new Date(Date.parse(AT)+i*60000).toISOString();
async function launchAndClaim(w,ledger){
 const launched=await Chain.launchChain(w.env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 assert.equal(launched.state,'launched');
 const row=launched.chain;
 const claimed=await Chain.claimChain(w.env,{programmeRunId:P,epoch:1,instanceId:launched.instanceId,nonce:NONCE,generation:G,revision:row.revision,at:AT,nowMs:Date.parse(AT),ledger:ledger??Fence.ledgerStateOf(row)});
 assert.equal(claimed.state,'owned');
 return claimed.chain;
}
const fenceOf=(chain,nonce=chain.claim_nonce??NONCE)=>({kind:'chain',programmeRunId:P,epoch:chain.owner_epoch,nonce,inputGeneration:Number(chain.input_generation),revision:chain.revision,ledger:Fence.ledgerStateOf(chain)});
const run=(file,epoch,passNo,a,b,c)=>{
 const key="epg:"+P+":"+G;
 sqlite(file,"INSERT INTO canonical_producer_run (origin,run_key,source_generation,pass_no,plan_version,fingerprint,unit_count,pass_state,marker_generation,created_at,updated_at) VALUES ('epg','"+key+"','"+P+":"+G+"',1,1,'"+'0'.repeat(64)+"',10,'passing',2,'"+AT+"','"+AT+"')");
 for(let pass=2;pass<=passNo;pass++)sqlite(file,"UPDATE canonical_producer_run SET pass_no="+pass+",fingerprint='"+String(pass).repeat(64)+"',revision=revision+1 WHERE run_key='"+key+"'");
 sqlite(file,"UPDATE canonical_producer_run SET n_applied="+a+",n_noop="+b+",n_kept="+c+",revision=revision+1 WHERE run_key='"+key+"'");
};

// ---- the probe: three states, folded into the chain read (no extra statement) -----------------------------------------------
{
 assert.equal(Fence.ledgerStateOf({}),'invalid','a row without the probe field is invalid, never old');
 assert.equal(Fence.ledgerStateOf(undefined),'invalid');
 assert.equal(Fence.ledgerStateOf({ledger_schema:{}}),'invalid','a malformed probe value is invalid');
 assert.equal(Fence.ledgerStateOf({ledger_schema:'new'}),'new');
 assert.equal(Fence.ledgerStateOf({ledger_schema:'old'}),'old');
 assert.equal(Fence.ledgerStateOf({ledger_schema:null}),'invalid','a null probe is not old');
 assert.equal(Fence.ledgerStateOf({ledger_schema:'maybe'}),'invalid','an unknown probe value is invalid');
 assert.equal(Fence.ledgerAllowsProofRestart({ledger_schema:'new'}),false,'new without the count is refused');
 assert.equal(Fence.ledgerAllowsProofRestart({ledger_schema:'new',identity_restarts:4}),true);
 assert.equal(Fence.ledgerAllowsProofRestart({ledger_schema:'new',identity_restarts:5}),false,'the sixth proof restart is vetoed');
 assert.equal(Fence.ledgerAllowsProofRestart({ledger_schema:'new',identity_restarts:'4'}),false,'a malformed count is refused');
 assert.equal(Fence.ledgerAllowsProofRestart({ledger_schema:'invalid',identity_restarts:0}),false);
 assert.equal(Fence.proofGatedOpenSql('old'),Fence.PROOF_GATED_OPEN_SQL);
 assert.match(Fence.proofGatedOpenSql('new'),/identity_restarts<5/);
 assert.equal(Fence.proofGatedOpenSql('invalid'),'(0)');
 for(const unknown of [undefined,null,'',{},'OLD','maybe'])assert.equal(Fence.proofGatedOpenSql(unknown),'(0)','an unknown state never falls back to the legacy predicate');
 for(const [label,base,expected] of [['new',NEW,'new'],['old',OLD,'old']]){
  const w=world(base);
  const chain=await launchAndClaim(w);
  assert.equal(chain.ledger_schema,expected,label+' schema is proven by the chain read');
 }
 // one chain read carries the probe: the statement count of a claim equals the old shape (no extra statement)
 const probeOnly=world(NEW);await launchAndClaim(probeOnly);
 assert.ok(probeOnly.queries.every(text=>!/identity_restarts FROM/.test(text)||/WHERE programme_run_id/.test(text)),'the count is only ever read by key');
}

// ---- invalid: a partial schema (each piece alone) and an unreadable probe --------------------------------------------------
for(const [label,mutate] of [
 ['trigger missing','DROP TRIGGER canonical_producer_chain_identity_ledger;'],
 ['a baseline column missing','ALTER TABLE canonical_producer_chain DROP COLUMN progress_mark;'],
 ['the ledger column missing','DROP TRIGGER canonical_producer_chain_identity_ledger;ALTER TABLE canonical_producer_chain DROP COLUMN identity_restarts;'],
 ['a trigger of the wrong shape',"DROP TRIGGER canonical_producer_chain_identity_ledger;CREATE TRIGGER canonical_producer_chain_identity_ledger BEFORE UPDATE ON canonical_producer_chain BEGIN SELECT 1; END;"],
]){
 const w=world(NEW,{mutate});
 const launched=await Chain.launchChain(w.env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 assert.equal(launched.chain.ledger_schema,'invalid',label+' is invalid, never old and never new');
 assert.equal(Fence.proofGatedRecoverable({...launched.chain,owner_state:'stopped',stopped_by:IDENTITY,recovery_class:'fail_closed',recovery_attempts:0,owner_epoch:1,input_generation:G},G),false,label+': no proof restart');
}
{
 // the stop and the recovery of an invalid chain: typed progress_schema_invalid, no write
 const w=world(NEW,{mutate:'ALTER TABLE canonical_producer_chain DROP COLUMN progress_mark;'});
 const chain=await launchAndClaim(w);
 assert.equal(chain.ledger_schema,'invalid');
 const stopped=await Chain.stopChain(w.env,{fence:fenceOf(chain),revision:chain.revision,at:at(1),stoppedBy:IDENTITY,recoveryClass:'fail_closed'});
 assert.equal(stopped.state,'stopped');
 const before=JSON.stringify(chainRow(w.file));
 const out=await Chain.recoverIdentityChain(w.env,{chain:stopped.chain,generation:G,at:at(2),nowMs:Date.parse(at(2))});
 assert.deepEqual([out.state,out.code],['held','progress_schema_invalid']);
 assert.equal(JSON.stringify(chainRow(w.file)),before,'an invalid schema writes nothing');
 assert.equal(stopRecovery({recoveryClass:'fail_closed',stoppedBy:IDENTITY,attempts:0,at:at(1),epoch:1,caps:{attempts:5,epochCap:64},ledger:'invalid'}),'owner','the stop of an invalid schema is not promised a recovery');
 const operator=Chain.producerChainOperator({held:()=>true});
 const status=await operator(w.env,{mode:'status'});
 assert.ok(status.body,'the operator answers');
}
{
 // an unreadable schema probe: the consumers read it as invalid
 assert.equal(await Fence.readLedgerState(async()=>{throw new Error('D1_ERROR');}),'invalid');
 assert.equal(await Fence.readLedgerState(async()=>null),'invalid');
 assert.equal(await Fence.readLedgerState(async()=>({ledger_schema:'garbage'})),'invalid');
 assert.equal(await Fence.readLedgerState(async()=>({ledger_schema:'new'})),'new');
 const reads=operatorReads({held:()=>true});
 const w=world(NEW,{onQuery:text=>{if(/canonical_producer_chain_identity_ledger/.test(text))throw new Error('D1_ERROR: unreadable');}});
 const gate=await reads.producerState(w.env);
 assert.equal(gate.ok,false,'an unreadable probe is NOT a proven zero: the switch gate refuses');
 assert.equal(gate.reason,'progress_schema_invalid');
}

// ---- old: behaviour unchanged ----------------------------------------------------------------------------------------------
{
 const w=world(OLD);
 const chain=await launchAndClaim(w);
 assert.equal(chain.ledger_schema,'old');
 assert.ok(!('progress_generation' in chain),'the old schema has no baseline column');
 const stopped=await Chain.stopChain(w.env,{fence:fenceOf(chain),revision:chain.revision,at:at(1),stoppedBy:IDENTITY,recoveryClass:'fail_closed'});
 assert.equal(stopped.chain.recovery_attempts,0);
 const out=await Chain.recoverIdentityChain(w.env,{chain:stopped.chain,generation:G,at:at(2),nowMs:Date.parse(at(2))});
 assert.equal(out.state,'pending','the old schema restarts through the old SQL');
 const row=chainRow(w.file);
 assert.equal(row.recovery_attempts,1);
 assert.ok(!('identity_restarts' in row));
 assert.equal(stopRecovery({recoveryClass:'fail_closed',stoppedBy:IDENTITY,attempts:4,at:at(1),epoch:1,caps:{attempts:5,epochCap:64}}),'eligible','the old stopRecovery is unchanged');
 assert.equal(stopRecovery({recoveryClass:'fail_closed',stoppedBy:IDENTITY,attempts:5,at:at(1),epoch:1,caps:{attempts:5,epochCap:64}}),'owner');
 assert.equal(PRODUCER_OPEN_CHAINS_SQL,producerOpenChainsSql('old'));
}

// ---- new: baseline seeding at claim, handoff, restart and rebase -----------------------------------------------------------
{
 const w=world(NEW);
 const claimed=await launchAndClaim(w);
 let row=chainRow(w.file);
 assert.deepEqual([row.progress_generation,row.progress_pass,row.progress_mark],[G,null,null],'claim seeds (generation, NULL, NULL)');
 assert.equal(row.identity_restarts,0);
 // a run row for (P, g): pass 3, U = 4+2+1 = 7
 run(w.file,1,3,4,2,1);
 const handed=await Chain.handoffChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),nowMs:Date.parse(at(1))});
 assert.equal(handed.state,'handed_off');
 row=chainRow(w.file);
 assert.deepEqual([row.progress_generation,row.progress_pass,row.progress_mark],[G,3,7],'handoff seeds (generation, run pass_no, U) from the run row in the same UPDATE');
 assert.equal(row.identity_restarts,0,'a handoff never touches the ledger');
 // a takeover (an ordinary restart) seeds the same way; the lease is forced to expire first
 const expired=chainRow(w.file);
 const later=new Date(Date.parse(expired.lease_expires_at)+60000).toISOString();
 sqlite(w.file,"UPDATE canonical_producer_run SET n_applied=9,revision=revision+1 WHERE run_key='epg:"+P+":"+G+"'");
 const taken=await Chain.takeoverChain(w.env,{chain:await Chain.readChain(w.env,P),generation:G,at:later,nowMs:Date.parse(later)});
 assert.equal(taken.state,'pending');
 row=chainRow(w.file);
 assert.deepEqual([row.progress_generation,row.progress_pass,row.progress_mark],[G,3,12],'a takeover re-seeds with the current U');
 assert.equal(row.identity_restarts,0);
}
{
 // a restart before any run row: pass and mark are NULL, never zero
 const w=world(NEW);
 const claimed=await launchAndClaim(w);
 const handed=await Chain.handoffChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),nowMs:Date.parse(at(1))});
 assert.equal(handed.state,'handed_off');
 const row=chainRow(w.file);
 assert.deepEqual([row.progress_generation,row.progress_pass,row.progress_mark],[G,null,null],'no run row means NULL, never fabricated zeros');
}
{
 // rebase seeds (new generation, NULL, NULL)
 const w=world(NEW);
 const claimed=await launchAndClaim(w);
 sqlite(w.file,"UPDATE published_epg_authority SET generation=11 WHERE id=1");
 const rebased=await Chain.rebaseChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,generation:11,at:at(1)});
 assert.equal(rebased.state,'rebased');
 const row=chainRow(w.file);
 assert.deepEqual([row.progress_generation,row.progress_pass,row.progress_mark],[11,null,null]);
}

// ---- new: the atomic dual write, the veto and no sixth proof restart --------------------------------------------------------
async function stopIdentity(w,chain,i){
 const stopped=await Chain.stopChain(w.env,{fence:fenceOf(chain),revision:chain.revision,at:at(i),stoppedBy:IDENTITY,recoveryClass:'fail_closed'});
 assert.equal(stopped.state,'stopped');
 return stopped.chain;
}
async function claimNext(w,restarted,i,generation=G){
 const claimed=await Chain.claimChain(w.env,{programmeRunId:P,epoch:restarted.epoch,instanceId:restarted.instanceId,nonce:NONCE+i,generation,revision:restarted.chain.revision,at:at(i),nowMs:Date.parse(at(i)),ledger:Fence.ledgerStateOf(restarted.chain)});
 assert.equal(claimed.state,'owned');
 return claimed.chain;
}
{
 const w=world(NEW);
 let chain=await launchAndClaim(w);
 const seen=[];
 for(let k=1;k<=5;k++){
  const stopped=await stopIdentity(w,chain,k*10);
  assert.equal(stopped.identity_restarts,k-1,'the count before restart '+k);
  assert.equal(stopRecovery({recoveryClass:'fail_closed',stoppedBy:IDENTITY,attempts:stopped.recovery_attempts,at:at(k*10),epoch:stopped.owner_epoch,caps:{attempts:5,epochCap:64},ledger:'new',identityRestarts:stopped.identity_restarts}),'eligible');
  const out=await Chain.recoverIdentityChain(w.env,{chain:stopped,generation:G,at:at(k*10+1),nowMs:Date.parse(at(k*10+1))});
  assert.equal(out.state,'pending','restart '+k+' is admitted');
  const row=chainRow(w.file);
  assert.equal(row.recovery_attempts,k,'the old counter still moves');
  assert.equal(row.identity_restarts,k,'the dual write moves the ledger in the same UPDATE');
  seen.push(row.revision);
  chain=await claimNext(w,out,k*10+2);
 }
 // the sixth: stopped again with 5 restarts
 const sixth=await stopIdentity(w,chain,100);
 assert.equal(sixth.identity_restarts,5);
 assert.equal(stopRecovery({recoveryClass:'fail_closed',stoppedBy:IDENTITY,attempts:sixth.recovery_attempts,at:at(100),epoch:sixth.owner_epoch,caps:{attempts:5,epochCap:64},ledger:'new',identityRestarts:5}),'owner','the stop at 5 is not eligible');
 assert.equal(stopRecovery({recoveryClass:'fail_closed',stoppedBy:IDENTITY,attempts:0,at:at(100),epoch:1,caps:{attempts:5,epochCap:64},ledger:'new',identityRestarts:null}),'owner','a missing count is not eligible');
 const out=await Chain.recoverIdentityChain(w.env,{chain:sixth,generation:G,at:at(101),nowMs:Date.parse(at(101))});
 assert.equal(out.state,'held','no sixth proof restart through the code');
 assert.equal(chainRow(w.file).identity_restarts,5);
 // the SQL predicates and the operator and the switch gate agree: the chain is no longer open
 const count=(sql)=>Number(rows(w.file,sql)[0].n);
 assert.equal(count('SELECT COUNT(*) AS n FROM canonical_producer_chain WHERE '+Chain.producerOpenChainPredicate('new')),0,'the SQL predicate vetoes at 5');
 assert.equal(count(producerOpenChainsSql('new')),0,'the switch gate vetoes at 5');
 assert.equal(Number((await operatorReads({held:()=>true}).producerState(w.env)).nonTerminal),0,'the switch gate reads the schema state itself');
 // the ledger is the stronger bound once the old counter can be reset (stage 3): with recovery_attempts back at 2 the old text counts the chain, the veto does not
 sqlite(w.file,"UPDATE canonical_producer_chain SET recovery_attempts=2,revision=revision+1,updated_at='"+at(102)+"' WHERE programme_run_id='"+P+"'");
 assert.equal(count('SELECT COUNT(*) AS n FROM canonical_producer_chain WHERE '+Chain.PRODUCER_OPEN_CHAIN_PREDICATE),1,'the old predicate text would count it (why the veto exists)');
 assert.equal(count('SELECT COUNT(*) AS n FROM canonical_producer_chain WHERE '+Chain.producerOpenChainPredicate('new')),0);
 assert.equal(Number((await operatorReads({held:()=>true}).producerState(w.env)).nonTerminal),0);
 const reset=await Chain.readChain(w.env,P);
 assert.equal(Fence.proofGatedRecoverable(reset,G),false,'the JS predicate vetoes at 5 although recovery_attempts is 2');
 const heldOut=await Chain.recoverIdentityChain(w.env,{chain:reset,generation:G,at:at(103),nowMs:Date.parse(at(103))});
 assert.equal(heldOut.state,'held');
 assert.equal(chainRow(w.file).owner_state,'stopped');
 const operator=Chain.producerChainOperator({held:()=>true});
 const status=await operator(w.env,{mode:'status'});
 assert.deepEqual(status.body.chains?.items??[],[],'the operator no longer lists the vetoed chain as open');
 // the monitor input: the same JS predicate
 assert.equal(Fence.proofGatedRecoverable(sixth,G),false);
 assert.equal(Fence.proofGatedRecoverable({...sixth,identity_restarts:4,recovery_attempts:4},G),true);
}

// ---- the schema trigger: old writer, decrease, sixth restart, non-identity increase ------------------------------------------
{
 const w=world(NEW);
 let chain=await launchAndClaim(w);
 const stopped=await stopIdentity(w,chain,1);
 const instance=Fence.producerInstanceId(P,stopped.owner_epoch+1);
 const restartSql=(set)=>"UPDATE canonical_producer_chain SET owner_epoch=owner_epoch+1,owner_instance='"+instance+"',owner_state='pending',claim_nonce=NULL,stopped_by=NULL,recovery_class=NULL,recovery_attempts=recovery_attempts+1,reopen_count=reopen_count+1,"+set+"revision=revision+1,updated_at='"+at(2)+"' WHERE programme_run_id='"+P+"'";
 const before=JSON.stringify(chainRow(w.file));
 // an old (pre stage 2) writer: the same restart without the ledger advance is refused by the schema
 const oldWriter=sqliteRaw(w.file,restartSql(''));
 assert.notEqual(oldWriter.status,0);
 assert.match(String(oldWriter.stderr),/producer_identity_ledger_refused/);
 assert.equal(JSON.stringify(chainRow(w.file)),before,'the refused old-writer restart leaves the row unchanged');
 // a jump of two is refused
 assert.match(String(sqliteRaw(w.file,restartSql('identity_restarts=identity_restarts+2,')).stderr),/producer_identity_ledger_refused/);
 // an increase that is not an identity restart is refused
 assert.match(String(sqliteRaw(w.file,"UPDATE canonical_producer_chain SET identity_restarts=identity_restarts+1,revision=revision+1,updated_at='"+at(2)+"' WHERE programme_run_id='"+P+"'").stderr),/producer_identity_ledger_refused/);
 // the correct dual write is accepted, and a decrease is refused afterwards
 assert.equal(sqliteRaw(w.file,restartSql('identity_restarts=identity_restarts+1,')).status,0);
 assert.match(String(sqliteRaw(w.file,"UPDATE canonical_producer_chain SET identity_restarts=0,revision=revision+1,updated_at='"+at(3)+"' WHERE programme_run_id='"+P+"'").stderr),/producer_identity_ledger_refused/,'a decrease is refused');
 // at 5 the schema itself refuses the sixth restart
 sqlite(w.file,"DROP TRIGGER canonical_producer_chain_identity_ledger;UPDATE canonical_producer_chain SET identity_restarts=5,owner_state='stopped',stopped_by='"+IDENTITY+"',recovery_class='fail_closed',revision=revision+1,updated_at='"+at(4)+"' WHERE programme_run_id='"+P+"'");
 sqlite(w.file,fs.readFileSync('migrations/'+LEDGER_FILE,'utf8').split('-- 3. The ledger trigger')[1].split('CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade')[0].replace(/^[^\n]*\n/,''));
 const row=chainRow(w.file);
 const sixthInstance=Fence.producerInstanceId(P,row.owner_epoch+1);
 const sixth="UPDATE canonical_producer_chain SET owner_epoch=owner_epoch+1,owner_instance='"+sixthInstance+"',owner_state='pending',claim_nonce=NULL,stopped_by=NULL,recovery_class=NULL,identity_restarts=identity_restarts+1,revision=revision+1,updated_at='"+at(5)+"' WHERE programme_run_id='"+P+"'";
 assert.match(String(sqliteRaw(w.file,sixth).stderr),/producer_identity_ledger_refused/,'the schema refuses a sixth proof restart');
}

// ---- atomicity: a failure inside the batch leaves neither counter moved; a lost acknowledgement is not a second restart --------
{
 const w=world(NEW);
 let chain=await launchAndClaim(w);
 const stopped=await stopIdentity(w,chain,1);
 // a concurrent writer moves the revision between the read and the write: the batch fails whole, both counters unchanged
 const stale={...stopped,revision:stopped.revision-1};
 await assert.rejects(()=>Chain.recoverIdentityChain(w.env,{chain:stale,generation:G,at:at(2),nowMs:Date.parse(at(2))}));
 let row=chainRow(w.file);
 assert.deepEqual([row.recovery_attempts,row.identity_restarts,row.owner_state],[0,0,'stopped'],'neither counter moved when the batch failed');
}
{
 // the commit lands, the acknowledgement is lost: the reconcile of the next tick finds a pending chain and does not restart again
 const w=world(NEW);
 let chain=await launchAndClaim(w);
 const stopped=await stopIdentity(w,chain,1);
 const db=w.env.DB;
 let lost=true;
 const original=db.batch.bind(db);
 const lossy={...w.env,DB:new Proxy(db,{get(target,prop){
  if(prop==='batch')return async statements=>{const result=await original(statements);if(lost&&statements.length>2){lost=false;throw new Error('network connection lost');}return result;};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;
 }})};
 let threw=false;
 try{await Chain.recoverIdentityChain(lossy,{chain:stopped,generation:G,at:at(2),nowMs:Date.parse(at(2))});}catch{threw=true;}
 assert.equal(threw,true,'the lost acknowledgement surfaces as a failure');
 const row=chainRow(w.file);
 assert.deepEqual([row.owner_state,row.recovery_attempts,row.identity_restarts],['pending',1,1],'the restart committed exactly once, both counters together');
 const again=await Chain.recoverIdentityChain(w.env,{chain:await Chain.readChain(w.env,P),generation:G,at:at(3),nowMs:Date.parse(at(3))});
 assert.equal(again.state,'skip','a pending chain is not restarted a second time');
 assert.deepEqual([chainRow(w.file).recovery_attempts,chainRow(w.file).identity_restarts],[1,1]);
}

// ---- the backfill and the trigger are compatible with the 0023 chain and version: a chain with attempts keeps its history --------
{
 const w=world(OLD);
 let chain=await launchAndClaim(w);
 const stopped=await Chain.stopChain(w.env,{fence:fenceOf(chain),revision:chain.revision,at:at(1),stoppedBy:IDENTITY,recoveryClass:'fail_closed'});
 const out=await Chain.recoverIdentityChain(w.env,{chain:stopped.chain,generation:G,at:at(2),nowMs:Date.parse(at(2))});
 assert.equal(out.state,'pending');
 const refused=sqliteRaw(w.file,fs.readFileSync('migrations/'+LEDGER_FILE,'utf8'));
 assert.notEqual(refused.status,0,'the apply is refused while the restarted chain is pending: no live-writer interval is assumed');
 assert.equal(Fence.ledgerStateOf(await Chain.readChain(w.env,P)),'old','a refused apply changed nothing');
 // the interval is drained (the chain stopped again, with its attempts), then the apply proceeds
 sqlite(w.file,"UPDATE canonical_producer_chain SET owner_state='stopped',stopped_by='producer_timeout',recovery_class='transient',revision=revision+1");
 const revision=chainRow(w.file).revision;
 sqlite(w.file,fs.readFileSync('migrations/'+LEDGER_FILE,'utf8'));
 const row=chainRow(w.file);
 assert.equal(row.identity_restarts,row.recovery_attempts,'the conservative backfill: identity_restarts = recovery_attempts');
 assert.equal(row.revision,revision+1,'the backfill raises the revision by exactly one (the 0023 trigger)');
 assert.equal(row.owner_epoch,out.epoch,'the epoch is untouched');
 assert.equal(row.ledger_schema,undefined);
 const after=await Chain.readChain(w.env,P);
 assert.equal(after.ledger_schema,'new','the probe reads new after the migration');
}


// ---- the stored definitions are exactly what the migration file creates ----------------------------------------------------------
{
 const file=fs.readFileSync('migrations/'+LEDGER_FILE,'utf8');
 for(const def of Fence.LEDGER_COLUMN_DEFS)assert.ok(file.includes('ADD COLUMN '+def+';'),'the migration adds exactly: '+def);
 assert.ok(file.includes(Fence.LEDGER_TRIGGER_SQL+';'),'the trigger constant is the migration statement verbatim');
 const w=world(NEW);
 const stored=rows(w.file,"SELECT sql FROM sqlite_master WHERE type='trigger' AND name='"+Fence.LEDGER_TRIGGER+"'")[0].sql;
 assert.equal(stored,Fence.LEDGER_TRIGGER_SQL,'the stored trigger text equals the constant');
 const table=rows(w.file,"SELECT sql FROM sqlite_master WHERE name='canonical_producer_chain'")[0].sql;
 for(const def of Fence.LEDGER_COLUMN_DEFS)assert.ok(table.includes(def),'the stored table text carries '+def);
}

// ---- weak, malformed and mis-bound schemas are INVALID through the actual consumers --------------------------------------------
const WEAK_TRIGGER="CREATE TRIGGER "+Fence.LEDGER_TRIGGER+" BEFORE UPDATE ON canonical_producer_chain BEGIN SELECT 1; /* identity_restarts producer_identity_ledger_refused */ END;";
for(const [label,base,mutate] of [
 ['a weak trigger of the right name that only mentions the tokens',NEW,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+';'+WEAK_TRIGGER],
 ['the trigger name bound to another table',NEW,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+";CREATE TRIGGER "+Fence.LEDGER_TRIGGER+" BEFORE UPDATE ON canonical_producer_run BEGIN SELECT 1; END;"],
 ['the ledger column without NOT NULL, default and CHECK',NEW,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+';ALTER TABLE canonical_producer_chain DROP COLUMN identity_restarts;ALTER TABLE canonical_producer_chain ADD COLUMN identity_restarts INTEGER;'+Fence.LEDGER_TRIGGER_SQL+';'],
 ['no columns and a malformed trigger of the ledger name',OLD,WEAK_TRIGGER],
 ['an upper-case look-alike column on an old table, no trigger',OLD,'ALTER TABLE canonical_producer_chain ADD COLUMN IDENTITY_RESTARTS INTEGER;'],
 ['a quoted mixed-case partial column on an old table',OLD,'ALTER TABLE canonical_producer_chain ADD COLUMN "Progress_Mark" INTEGER;'],
 ['a ledger column with a wrong real definition (DEFAULT 1)',NEW,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+';ALTER TABLE canonical_producer_chain DROP COLUMN identity_restarts;ALTER TABLE canonical_producer_chain ADD COLUMN identity_restarts INTEGER NOT NULL DEFAULT 1;'+Fence.LEDGER_TRIGGER_SQL+';'],
 ['all four columns of the right shape but a changed CHECK (no table text of the approved definitions)',NEW,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+';ALTER TABLE canonical_producer_chain DROP COLUMN progress_mark;ALTER TABLE canonical_producer_chain ADD COLUMN progress_mark INTEGER CHECK (progress_mark >= -5);'+Fence.LEDGER_TRIGGER_SQL+';'],
]){
 const w=world(base,{mutate});
 const chain=await launchAndClaim(w,'invalid');
 assert.equal(chain.ledger_schema,'invalid',label+' is invalid');
 assert.equal(Fence.ledgerStateOf(chain),'invalid');
 // the actual consumers: no restart, typed, no write
 const row=await Chain.readChain(w.env,P);
 const stopped=await Chain.stopChain(w.env,{fence:fenceOf(row),revision:row.revision,at:at(1),stoppedBy:IDENTITY,recoveryClass:'fail_closed'}).catch(()=>null);
 const stoppedRow=stopped?.chain??await Chain.readChain(w.env,P);
 assert.equal(stoppedRow.owner_state,'stopped');
 const revision=chainRow(w.file).revision;
 const out=await Chain.recoverIdentityChain(w.env,{chain:stoppedRow,generation:G,at:at(2),nowMs:Date.parse(at(2))});
 assert.deepEqual([out.state,out.code],['held','progress_schema_invalid'],label);
 assert.equal(chainRow(w.file).revision,revision,label+': no write');
 const reads=operatorReads({held:()=>true});
 const gate=await reads.producerState(w.env);
 assert.deepEqual([gate.ok,gate.reason],[false,'progress_schema_invalid'],label+': the switch gate refuses, it does not report zero');
 const status=await Chain.producerChainOperator({held:()=>true})(w.env,{mode:'status'});
 assert.equal(status.body.ledgerSchema,'invalid');
 assert.equal(status.body.blocked,'progress_schema_invalid');
 void chain;
}

// ---- real reconcile, switch gate and operator on a proof-gated stop ---------------------------------------------------------------
{
 const {reconcileProducerChain}=await import('../src/canonical-producer-workflow.js');

 const make=async(base,{mutate=null,restarts=0,outcomes=false}={})=>{
  const w=world(base,{mutate});
  let chain=await launchAndClaim(w);
  chain=(await Chain.stopChain(w.env,{fence:{...fenceOf(chain),...(outcomes?{outcomes:true}:{})},revision:chain.revision,at:at(1),stoppedBy:IDENTITY,recoveryClass:'fail_closed'})).chain;
  return {w,chain};
 };
 const created=[];
 const withWorkflow=env=>({...env,PRODUCER_WORKFLOW:{create:async({id})=>{created.push(id);}}});
 const tickAt=Date.parse(AT)+3*3600000;
 // capped by the ledger (identity_restarts 5, recovery_attempts reset): the real reconcile reports identityCapped, writes nothing, creates nothing
 {
  const {w}=await make(NEW);
  sqlite(w.file,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+";UPDATE canonical_producer_chain SET identity_restarts=5,revision=revision+1;"+Fence.LEDGER_TRIGGER_SQL+';');
  const revision=chainRow(w.file).revision;
  const out=await reconcileProducerChain(withWorkflow(w.env),{now:tickAt,hold:false});
  assert.equal(out.identityCapped,1,'a ledger-capped chain is reported capped');
  assert.equal(out.progressSchemaInvalid,undefined);
  assert.equal(chainRow(w.file).revision,revision,'no write');
  assert.equal(created.length,0,'no instance created');
 }
 // an invalid schema is reported as such, never as capped, and never launches or restarts
 {
  const {w}=await make(NEW);
  sqlite(w.file,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+';'+WEAK_TRIGGER);
  const revision=chainRow(w.file).revision;
  const out=await reconcileProducerChain(withWorkflow(w.env),{now:tickAt,hold:false});
  assert.equal(out.progressSchemaInvalid,1);
  assert.equal(out.identityCapped,undefined);
  assert.equal(out.launched,0,'an existing stopped chain is never relaunched');
  assert.equal(chainRow(w.file).revision,revision);
  assert.equal(created.length,0);
 }
 // an unreadable chain read is not a missing chain: no launch, no create
 {
  const {w}=await make(NEW);
  const base=w.env.DB;
  const broken={...withWorkflow(w.env),DB:{prepare:sql=>{if(/FROM canonical_producer_chain WHERE programme_run_id=\?/.test(sql)&&/ledger_schema/.test(sql))throw new Error('D1_ERROR boom');return base.prepare(sql);},batch:x=>base.batch(x)}};
  const revision=chainRow(w.file).revision;
  const out=await reconcileProducerChain(broken,{now:tickAt,hold:false});
  assert.equal(out.ran,false,'an unreadable chain stops the tick');
  assert.equal(chainRow(w.file).revision,revision);
  assert.equal(created.length,0);
 }
 // the schema trigger refuses the restart after the JS read said 4 (a concurrent ledger move): typed held, nothing created, both counters unchanged
 {
  const {w,chain}=await make(NEW);
  sqlite(w.file,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+";UPDATE canonical_producer_chain SET identity_restarts=5,recovery_attempts=1,revision=revision+1;"+Fence.LEDGER_TRIGGER_SQL+';');
  const fresh=await Chain.readChain(w.env,P);
  // the caller's row still says 0 restarts at the current revision (as a reader a moment earlier would see it)
  const stale={...fresh,identity_restarts:0};
  const out=await Chain.recoverIdentityChain(w.env,{chain:stale,generation:G,at:at(2),nowMs:Date.parse(at(2))});
  assert.deepEqual([out.state,out.code],['held','producer_identity_ledger_refused']);
  assert.deepEqual([chainRow(w.file).owner_state,chainRow(w.file).recovery_attempts,chainRow(w.file).identity_restarts],['stopped',1,5]);
  void chain;
 }
 // the same proof-stop supersede on the OLD schema is delivered too (200, persisted superseded, stop evidence kept), and a ledger-capped stop under `new` is NOT listed eligible
 {
  const {w}=await make(OLD,{outcomes:true});
  sqlite(w.file,"UPDATE published_epg_authority SET programme_run_id='run-q',generation=11 WHERE id=1");
  const operator=Chain.producerChainOperator({held:()=>true,now:()=>Date.parse(AT)+3600000});
  const item=(await operator(w.env,{mode:'status'})).body.chains.items.find(entry=>entry.programmeRunId===P);
  assert.ok(item&&item.eligible===true,'old: the proof stop is listed eligible');
  const evidence=rows(w.file,"SELECT * FROM canonical_producer_outcome WHERE outcome='stopped'");
  assert.equal(evidence.length,1,'old: a real stop outcome exists');
  const done=await operator(w.env,{mode:'supersede',confirmGo:true,...item.expect});
  assert.equal(done.status,200,JSON.stringify(done.body));
  assert.deepEqual([chainRow(w.file).owner_state,chainRow(w.file).stopped_by],['superseded',null]);
  assert.deepEqual(rows(w.file,"SELECT * FROM canonical_producer_outcome WHERE outcome='stopped'"),evidence);
  const capped=await make(NEW);
  sqlite(capped.w.file,"UPDATE published_epg_authority SET programme_run_id='run-q',generation=11 WHERE id=1;DROP TRIGGER "+Fence.LEDGER_TRIGGER+";UPDATE canonical_producer_chain SET identity_restarts=5,revision=revision+1;"+Fence.LEDGER_TRIGGER_SQL+';');
  const status=await Chain.producerChainOperator({held:()=>true,now:()=>Date.parse(AT)+3600000})(capped.w.env,{mode:'status'});
  const cappedItem=status.body.chains.items.find(entry=>entry.programmeRunId===P);
  assert.ok(!cappedItem||cappedItem.eligible!==true,'a ledger-capped proof stop is not advertised as an eligible action: '+JSON.stringify(cappedItem));
 }
 // a HISTORICAL stop without its immutable outcome (pre-activation): never advertised eligible, refused with a typed reason, nothing written, the only stored cause kept
 for(const [label,base] of [['new',NEW],['old',OLD]]){
  const {w}=await make(base);
  sqlite(w.file,"UPDATE published_epg_authority SET programme_run_id='run-q',generation=11 WHERE id=1");
  assert.equal(Number(rows(w.file,"SELECT COUNT(*) AS n FROM canonical_producer_outcome")[0].n),0,'no stop outcome exists for this historical stop');
  const operator=Chain.producerChainOperator({held:()=>true,now:()=>Date.parse(AT)+3600000});
  const item=(await operator(w.env,{mode:'status'})).body.chains.items.find(entry=>entry.programmeRunId===P);
  assert.equal(item.eligible,false,label+': not advertised eligible');
  assert.equal(item.reason,'stop_evidence_unproven');
  const before=chainRow(w.file);
  const refused=await operator(w.env,{mode:'supersede',confirmGo:true,expectedProgrammeRunId:P,expectedRevision:Number(before.revision)});
  assert.deepEqual([refused.status,refused.body.reason,refused.body.writes],[409,'stop_evidence_unproven',0]);
  assert.deepEqual(chainRow(w.file),before,label+': no write, stopped_by intact');
  // the batch itself refuses too (the atomic guard), e.g. when the evidence vanished between the read and the write
  await assert.rejects(Chain.supersedeChain(w.env,{chain:await Chain.readChain(w.env,P),at:at(5),clearStop:true,guards:[]}));
  assert.deepEqual(chainRow(w.file),before,label+': the in-batch guard wrote nothing');
 }
 // the REAL Monitor reader on new, invalid and capped: the proof-gated flag follows the proven state and the ledger count, never a synthetic old row
 {
  const {readProducerMonitorFacts}=await import('../src/canonical-producer-workflow.js');
  const facts=async(w)=>readProducerMonitorFacts(w.env);
  const ok=await make(NEW);
  const good=await facts(ok.w);
  assert.equal(good.chain.ledger_schema,'new');
  assert.equal(good.proofGated,true,'new, count < 5: proof-gated');
  const capped=await make(NEW);
  sqlite(capped.w.file,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+";UPDATE canonical_producer_chain SET identity_restarts=5,revision=revision+1;"+Fence.LEDGER_TRIGGER_SQL+';');
  const cap=await facts(capped.w);
  assert.equal(cap.chain.identity_restarts,5);
  assert.equal(cap.proofGated,false,'new, count 5: not proof-gated');
  const bad=await make(NEW);
  sqlite(bad.w.file,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+';'+WEAK_TRIGGER);
  const inv=await facts(bad.w);
  assert.equal(inv.chain.ledger_schema,'invalid');
  assert.equal(inv.proofGated,false,'invalid: not proof-gated');
  const old=await make(OLD);
  const legacy=await facts(old.w);
  assert.equal(legacy.chain.ledger_schema,'old');
  assert.equal(legacy.proofGated,true,'old: unchanged');
 }
 // the full membership switch gate with otherwise-valid pins: an invalid schema refuses even though every other pin holds
 {
  const {w}=await make(NEW);
  sqlite(w.file,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+';'+WEAK_TRIGGER);
  const reads=operatorReads({held:()=>true});
  const state=await reads.producerState(w.env);
  assert.deepEqual([state.ok,state.reason],[false,'progress_schema_invalid'],'the switch gate reports the typed refusal');
 }
 // the switch gate on a proven new schema counts an otherwise-open proof stop, and refuses on an unreadable probe
 {
  const {w}=await make(NEW);
  const reads=operatorReads({held:()=>true});
  const proven=await reads.producerState(w.env);
  assert.deepEqual([proven.ok,proven.nonTerminal],[true,1],'a proven new schema counts the open proof stop');
  const base=w.env.DB;
  const unreadable={DB:{prepare:sql=>{if(/canonical_producer_chain_identity_ledger/.test(sql))throw new Error('D1_ERROR');return base.prepare(sql);},batch:x=>base.batch(x)}};
  const refused=await reads.producerState(unreadable);
  assert.equal(refused.ok,false,'an unreadable probe is not a proven zero although a proof stop is open');
 }
 // operator: a positive status and supersede on the proven new schema (eligible proof stop of a non-current run)
 {
  const {w,chain}=await make(NEW,{outcomes:true});
  sqlite(w.file,"UPDATE published_epg_authority SET programme_run_id='run-q',generation=11 WHERE id=1");
  const operator=Chain.producerChainOperator({held:()=>true,now:()=>Date.parse(AT)+3600000,supersede:async(...args)=>{try{return await Chain.supersedeChain(...args);}catch(error){globalThis.__lastCause=String(error?.cause?.message||error?.message);throw error;}}});
  const status=await operator(w.env,{mode:'status'});
  assert.equal(status.body.ledgerSchema,'new');
  const item=status.body.chains.items.find(entry=>entry.programmeRunId===P);
  assert.ok(item&&item.eligible===true,'the proof stop is listed eligible under the proven new schema: '+JSON.stringify(status.body.chains));
  // the revalidation re-read agrees with the listing, and the actual proof-stop supersede is delivered: 200, persisted `superseded`, the stop evidence (outcome row) preserved
  const stopOutcomes=()=>rows(w.file,"SELECT * FROM canonical_producer_outcome WHERE outcome='stopped' ORDER BY id");
  const stopEvidence=stopOutcomes();
  assert.equal(stopEvidence.length,1,'a real, non-empty immutable stop outcome exists before the supersede');
  assert.equal(stopEvidence[0].stopped_by,IDENTITY,'and it names the stop cause');
  const done=await operator(w.env,{mode:'supersede',confirmGo:true,...item.expect});
  assert.equal(done.status,200,JSON.stringify(done.body));
  assert.notEqual(done.body.reason,'chain_not_open','listing and revalidation use one coherent read');
  const after=chainRow(w.file);
  assert.equal(after.owner_state,'superseded','the proof stop is persisted as superseded');
  assert.equal(after.stopped_by,null,'the stored CHECK holds: stopped_by is cleared with the state');
  assert.deepEqual(stopOutcomes(),stopEvidence,'the immutable stop outcome payload is byte-for-byte unchanged');
  const again=await operator(w.env,{mode:'supersede',confirmGo:true,...item.expect});
  assert.notEqual(again.status,200,'a second supersede is refused');
  // a positive supersede of an eligible non-current chain under the proven new schema (expired lease, owner pins)
  const pending=world(NEW);
  await Chain.launchChain(pending.env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
  sqlite(pending.file,"UPDATE published_epg_authority SET programme_run_id='run-q',generation=11 WHERE id=1");
  const later=Date.parse(AT)+3600000;
  const op2=Chain.producerChainOperator({held:()=>true,now:()=>later});
  const status2=await op2(pending.env,{mode:'status'});
  assert.equal(status2.body.ledgerSchema,'new');
  const item2=status2.body.chains.items.find(entry=>entry.programmeRunId===P);
  assert.equal(item2.eligible,true);
  const done2=await op2(pending.env,{mode:'supersede',confirmGo:true,...item2.expect});
  assert.equal(done2.status,200,JSON.stringify(done2.body));
  assert.equal(chainRow(pending.file).owner_state,'superseded');
  void chain;
 }
}

// ---- the baseline lifecycle: persisted triples after every actual transition -------------------------------------------------------
{
 const runAt=(file,gen,passNo,a,b,c)=>{
  const key='epg:'+P+':'+gen;
  sqlite(file,"INSERT INTO canonical_producer_run (origin,run_key,source_generation,pass_no,plan_version,fingerprint,unit_count,pass_state,marker_generation,created_at,updated_at) VALUES ('epg','"+key+"','"+P+":"+gen+"',1,1,'"+'0'.repeat(64)+"',10,'passing',2,'"+AT+"','"+AT+"')");
  for(let pass=2;pass<=passNo;pass++)sqlite(file,"UPDATE canonical_producer_run SET pass_no="+pass+",fingerprint='"+String(pass).repeat(64)+"',revision=revision+1 WHERE run_key='"+key+"'");
  sqlite(file,"UPDATE canonical_producer_run SET n_applied="+a+",n_noop="+b+",n_kept="+c+",revision=revision+1 WHERE run_key='"+key+"'");
 };
 const triple=file=>{const r=chainRow(file);return [r.progress_generation,r.progress_pass,r.progress_mark];};
 // handoff -> successor claim keeps the seeded reference of the same generation
 {
  const w=world(NEW);
  const claimed=await launchAndClaim(w);
  runAt(w.file,G,3,4,2,1);
  const handed=await Chain.handoffChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),nowMs:Date.parse(at(1))});
  assert.deepEqual(triple(w.file),[G,3,7],'handoff seeds');
  const next=await Chain.claimChain(w.env,{programmeRunId:P,epoch:handed.epoch,instanceId:handed.instanceId,nonce:'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee',generation:G,revision:handed.chain.revision,at:at(2),nowMs:Date.parse(at(2)),ledger:Fence.ledgerStateOf(handed.chain)});
  assert.equal(next.state,'owned');
  assert.deepEqual(triple(w.file),[G,3,7],'the successor claim of the SAME generation does not destroy the reference');
 }
 // proof restart -> claim, and takeover -> claim, keep the same-generation reference
 {
  const w=world(NEW);
  let chain=await launchAndClaim(w);
  chain=(await Chain.stopChain(w.env,{fence:fenceOf(chain),revision:chain.revision,at:at(1),stoppedBy:IDENTITY,recoveryClass:'fail_closed'})).chain;
  runAt(w.file,G,3,4,2,1);
  const restarted=await Chain.recoverIdentityChain(w.env,{chain,generation:G,at:at(2),nowMs:Date.parse(at(2))});
  assert.equal(restarted.state,'pending');
  assert.deepEqual(triple(w.file),[G,3,7],'a proof restart seeds the reference');
  const claimed=await claimNext(w,restarted,3);
  assert.deepEqual(triple(w.file),[G,3,7],'the claim after a proof restart keeps it');
  const expired=new Date(Date.parse(claimed.lease_expires_at)+60000).toISOString();
  sqlite(w.file,"UPDATE canonical_producer_run SET n_applied=9,revision=revision+1 WHERE run_key='epg:"+P+":"+G+"'");
  const taken=await Chain.takeoverChain(w.env,{chain:await Chain.readChain(w.env,P),generation:G,at:expired,nowMs:Date.parse(expired)});
  assert.equal(taken.state,'pending');
  assert.deepEqual(triple(w.file),[G,3,12],'a takeover of the same generation re-seeds with the current value');
  const next=await claimNext(w,taken,4);
  assert.deepEqual(triple(w.file),[G,3,12],'and the next claim keeps it');
  void next;
 }
 // a MOVED-generation restart imports no counter of the destination generation, even when its run already exists
 {
  const w=world(NEW);
  const claimed=await launchAndClaim(w);
  runAt(w.file,G,3,4,2,1);
  runAt(w.file,11,5,8,8,8);
  sqlite(w.file,"UPDATE published_epg_authority SET generation=11 WHERE id=1");
  const expired=new Date(Date.parse(claimed.lease_expires_at)+60000).toISOString();
  const taken=await Chain.takeoverChain(w.env,{chain:await Chain.readChain(w.env,P),generation:11,at:expired,nowMs:Date.parse(expired)});
  assert.equal(taken.state,'pending');
  assert.equal(chainRow(w.file).input_generation,11);
  assert.deepEqual(triple(w.file),[11,null,null],'a moved-generation restart clears pass and mark: no historical counter of generation 11 is imported');
  // the real destination claim at the moved generation: owned, no swallowed failure, persisted triple still (11, NULL, NULL)
  const next=await claimNext(w,taken,5,11);
  assert.equal(next.input_generation,11);
  assert.equal(next.owner_state,'active');
  assert.deepEqual(triple(w.file),[11,null,null],'the destination claim keeps the cleared reference and never revives a historical counter');
 }
 // a genuine moved-generation claim whose stale baseline coincidentally equals the destination: the OLD input_generation (an older writer moved it without reseeding) must veto keep
 {
  const w=world(NEW);
  const launched=await Chain.launchChain(w.env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
  sqlite(w.file,"UPDATE canonical_producer_chain SET progress_generation=11,progress_pass=7,progress_mark=7,revision=revision+1");
  sqlite(w.file,"UPDATE published_epg_authority SET generation=11 WHERE id=1");
  assert.equal(chainRow(w.file).input_generation,G,'the old row still carries the OLD input generation');
  const row=await Chain.readChain(w.env,P);
  const claimed=await Chain.claimChain(w.env,{programmeRunId:P,epoch:1,instanceId:launched.instanceId,nonce:NONCE,generation:11,revision:row.revision,at:AT,nowMs:Date.parse(AT),ledger:Fence.ledgerStateOf(row)});
  assert.equal(claimed.state,'owned',JSON.stringify(claimed));
  assert.equal(chainRow(w.file).input_generation,11);
  assert.deepEqual(triple(w.file),[11,null,null],'a stale baseline equal to the destination is NOT kept when the generation moved');
 }
 // a claim at a changed generation, and a claim of a launch that was never seeded
 {
  const w=world(NEW);
  const launched=await Chain.launchChain(w.env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
  assert.deepEqual(triple(w.file),[null,null,null],'a launch carries no baseline yet');
  sqlite(w.file,"UPDATE canonical_producer_chain SET progress_generation=9,progress_pass=7,progress_mark=7,revision=revision+1");
  const row=await Chain.readChain(w.env,P);
  const claimed=await Chain.claimChain(w.env,{programmeRunId:P,epoch:1,instanceId:launched.instanceId,nonce:NONCE,generation:G,revision:row.revision,at:AT,nowMs:Date.parse(AT),ledger:'new'});
  assert.equal(claimed.state,'owned');
  assert.deepEqual(triple(w.file),[G,null,null],'a reference of ANOTHER generation is replaced by (g, NULL, NULL) at the claim');
 }
}

// ---- bounded budget: the schema probe and the ledger columns add NO D1 statement to the chain paths ---------------------------------------------
{
 const counts={};
 for(const [label,base] of [['old',OLD],['new',NEW]]){
  const w=world(base);
  const claimed=await launchAndClaim(w);
  await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:IDENTITY,recoveryClass:'fail_closed'});
  const stopped=await Chain.readChain(w.env,P);
  await Chain.recoverIdentityChain(w.env,{chain:stopped,generation:G,at:at(2),nowMs:Date.parse(at(2))});
  await Chain.producerChainOperator({held:()=>true})(w.env,{mode:'status'});
  counts[label]=w.queries.length;
 }
 // the operator adds exactly its one schema probe read in both states; nothing else differs
 assert.equal(counts.new,counts.old,'launch, claim, stop, readback, restart and operator status issue the same number of statements in old and new: '+JSON.stringify(counts));
}

// ---- stage 3: the mixed real-row sequence and the consumer agreement (ADR 0238 decisions 4, 5, 7) -----------------------------------
// An ordinary streak of 20 (no epoch cap, no attempt cap), then the proof-gated budget on the SAME row: five admitted restarts although `recovery_attempts` is 25, the sixth refused by the code AND by the schema for a
// compatible (stage 2) writer that does not carry the ledger, and the forward state unchanged. Every consumer is asked about the same real rows.
{
 const w=world(NEW);
 let chain=await launchAndClaim(w);
 const hour=k=>Date.parse(AT)+k*3*3600000;
 const count=sql=>Number(rows(w.file,sql)[0].n);
 const open=state=>count('SELECT COUNT(*) AS n FROM canonical_producer_chain WHERE '+Chain.producerOpenChainPredicate(state));
 const agree=(stopped,label)=>{
  const g=Fence.proofGatedRecoverable(stopped,G);
  const outcome=stopRecovery({recoveryClass:stopped.recovery_class,stoppedBy:stopped.stopped_by,attempts:stopped.recovery_attempts,at:stopped.updated_at,epoch:stopped.owner_epoch,caps:{attempts:5,windowMs:3600000,epochCap:64},ledger:Fence.ledgerStateOf(stopped),identityRestarts:stopped.identity_restarts});
  const sqlOpen=open('new')===1,gate=count(producerOpenChainsSql('new'))===1;
  assert.deepEqual([outcome==='eligible',sqlOpen,gate],[true,true,true],label+': stop outcome, SQL predicate and switch gate agree it is open (proof-gated predicate '+g+')');
 };
 for(let k=1;k<=20;k++){
  const stopped=(await Chain.stopChain(w.env,{fence:fenceOf(chain),revision:chain.revision,at:new Date(hour(k)).toISOString(),stoppedBy:'producer_timeout',recoveryClass:'transient'})).chain;
  agree(stopped,'ordinary stop '+k+' (attempts '+stopped.recovery_attempts+', epoch '+stopped.owner_epoch+')');
  const run=await Chain.readChainRun(w.env,stopped);
  const t=hour(k)+3600000;
  const out=await Chain.recoverChain(w.env,{chain:stopped,generation:G,at:new Date(t).toISOString(),nowMs:t,run});
  assert.equal(out.state,'pending','ordinary restart '+k+': '+JSON.stringify(out.state));
  chain=await claimNext(w,out,k*100);
 }
 assert.equal(chain.owner_epoch,21);assert.equal(chain.recovery_attempts,20);
 // an authority stop at any epoch is eligible on the new schema and capped on the old one, in the stop outcome as in the restart
 for(const [ledger,expected] of [['new','eligible'],['old','owner'],['invalid','owner']])assert.equal(stopRecovery({recoveryClass:'authority',attempts:0,at:AT,epoch:70,caps:{attempts:5,windowMs:3600000,epochCap:64},ledger}),expected,'authority stop at epoch 70, '+ledger);
 // the identity ledger on the same row: five admitted, the sixth refused
 for(let k=1;k<=5;k++){
  const stopped=await stopIdentity(w,chain,10000+k*10);
  assert.equal(stopped.identity_restarts,k-1);
  assert.equal(Fence.proofGatedRecoverable(stopped,G),true,'identity stop '+k+' is recoverable although recovery_attempts is '+stopped.recovery_attempts);
  agree(stopped,'identity stop '+k);
  const out=await Chain.recoverIdentityChain(w.env,{chain:stopped,generation:G,at:at(10000+k*10+1),nowMs:Date.parse(at(10000+k*10+1))});
  assert.equal(out.state,'pending','identity restart '+k+' admitted');
  chain=await claimNext(w,out,10000+k*10+2);
 }
 const sixth=await stopIdentity(w,chain,20000);
 assert.equal(sixth.identity_restarts,5);
 assert.equal((await Chain.recoverIdentityChain(w.env,{chain:sixth,generation:G,at:at(20001),nowMs:Date.parse(at(20001))})).state,'held');
 assert.equal(open('new'),0,'at five the SQL predicate, the switch gate and the operator agree: closed');
 assert.equal(count(producerOpenChainsSql('new')),0);
 assert.equal(stopRecovery({recoveryClass:'fail_closed',stoppedBy:IDENTITY,attempts:sixth.recovery_attempts,at:at(20000),epoch:sixth.owner_epoch,caps:{attempts:5,epochCap:64},ledger:'new',identityRestarts:5}),'owner');
 // the ordinary streak is back at zero (a credited reset): the ledger, not the shared counter, is the bound, so the sixth proof-gated restart stays refused with `recovery_attempts` 0
 assert.equal(sqliteRaw(w.file,"UPDATE canonical_producer_chain SET recovery_attempts=0,revision=revision+1,updated_at='"+at(20002)+"' WHERE programme_run_id='"+P+"'").status,0);
 assert.equal(chainRow(w.file).recovery_attempts,0);assert.equal(chainRow(w.file).identity_restarts,5);
 const restartSql=carry=>"UPDATE canonical_producer_chain SET owner_state='pending',stopped_by=NULL,recovery_class=NULL,owner_epoch=owner_epoch+1,owner_instance='pw_x_"+(Number(sixth.owner_epoch)+1)+"',claim_nonce=NULL,"+carry+"revision=revision+1 WHERE programme_run_id='"+P+"'";
 // the ACTUAL stage-2 compatible dual writer (both counters advance in one UPDATE) is refused at identity 5: the schema bound holds for the code that runs during a rollback
 const stage2=sqliteRaw(w.file,restartSql('recovery_attempts=recovery_attempts+1,identity_restarts=identity_restarts+1,'));
 assert.match(String(stage2.stderr),/producer_identity_ledger_refused/,'the stage 2 dual writer is refused at identity_restarts 5');
 // a writer older than stage 2 (it knows nothing of the ledger) is refused too, as a separate writer
 const preLedger=sqliteRaw(w.file,restartSql('recovery_attempts=recovery_attempts+1,'));
 assert.match(String(preLedger.stderr),/producer_identity_ledger_refused/,'the pre-ledger writer is refused');
 assert.equal(chainRow(w.file).owner_state,'stopped');assert.equal(chainRow(w.file).identity_restarts,5);
 // the same real row is read by every consumer: the SQL open-chain predicate and the switch gate stay closed with recovery_attempts 0, and the stop outcome stays `owner`
 assert.equal(open('new'),0);assert.equal(count(producerOpenChainsSql('new')),0);
 assert.equal(stopRecovery({recoveryClass:'fail_closed',stoppedBy:IDENTITY,attempts:0,at:at(20000),epoch:sixth.owner_epoch,caps:{attempts:5,epochCap:64},ledger:'new',identityRestarts:5}),'owner');
 // forward: reading the same row again changes nothing (the ledger and the trigger stay correct)
 assert.equal(Fence.proofGatedRecoverable(await Chain.readChain(w.env,P),G),false);
}
{
 // alternating expiry and stop on one row, with a lost CAS between: every epoch-creating path accounts the streak, the losing writer changes nothing
 const w=world(NEW);
 let chain=await launchAndClaim(w);
 const hour=k=>Date.parse(AT)+k*4*3600000;
 let last=chain;
 for(let k=1;k<=6;k++){
  if(k%2){
   const stopped=(await Chain.stopChain(w.env,{fence:fenceOf(chain),revision:chain.revision,at:new Date(hour(k)).toISOString(),stoppedBy:'producer_timeout',recoveryClass:'transient'})).chain;
   const run=await Chain.readChainRun(w.env,stopped);
   const t=hour(k)+3600000;
   const a=Chain.recoverChain(w.env,{chain:stopped,generation:G,at:new Date(t).toISOString(),nowMs:t,run});
   const b=Chain.recoverChain(w.env,{chain:stopped,generation:G,at:new Date(t).toISOString(),nowMs:t,run});
   const settled=await Promise.allSettled([a,b]);
   const wins=settled.filter(o=>o.status==='fulfilled'&&o.value.state==='pending');
   assert.equal(wins.length,1,'exactly one recover wins the CAS: '+JSON.stringify(settled.map(o=>o.status)));
   assert.ok(settled.filter(o=>o.status==='rejected').every(o=>o.reason?.code==='producer_cas_lost'),'the loser is the typed lost CAS');
   last=wins[0].value;
  }else{
   // the owner dies: the lease expires and the takeover accounts the same streak
   const live=await Chain.readChain(w.env,P);
   const t=Date.parse(live.lease_expires_at)+Fence.CHAIN_BOUNDARY_MARGIN_MS+3600000;
   const out=await Chain.takeoverChain(w.env,{chain:live,generation:G,at:new Date(t).toISOString(),nowMs:t,run:await Chain.readChainRun(w.env,live)});
   assert.equal(out.state,'pending',JSON.stringify(out.state));last=out;
  }
  chain=await claimNext(w,last,k*100);
 }
 assert.equal(chainRow(w.file).recovery_attempts,6,'six uncredited epoch-creating transitions, mixed paths, one streak');
 assert.equal(chainRow(w.file).owner_epoch,7);
}

console.log('canonical-producer-ledger: the probe is three-state and rides on the chain read; seeding, the atomic dual write, the veto at 5, the schema trigger, old behaviour, invalid and unreadable states, lost acknowledgements and the backfill hold');
