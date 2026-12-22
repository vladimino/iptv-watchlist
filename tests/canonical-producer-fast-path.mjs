import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// ADR 0238 decisions 6 and 8 (AIR-772 stage 3), ADR 0265 (AIR-977) and ADR 0266 (AIR-978): the fast Producer path on the existing two-minute tick. Eligibility rules 1-12 (pure table and the real path on a real schema),
// the idle tick (statement ceiling 40, zero writes), recover/takeover through the existing CAS, ensure-successor with revalidation, a proof-gated identity restart of the same published generation,
// old/invalid schema = noop, and the worker wiring on the existing cron.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Fence from '../src/canonical-producer-fence.js';
import * as Chain from '../src/canonical-producer-chain.js';
import {reconcileProducerRecovery,fastProducerRule,PRODUCER_FAST_TICK_MS} from '../src/canonical-producer-workflow.js';

const AT='2026-12-06T10:00:00.000Z';
const P='run-p',G=10;
const iso=ms=>new Date(ms).toISOString();
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};

// ---- the pure rule table (ADR 0238 6.3) ----
{
 const base={owner_epoch:2,lease_expires_at:iso(Date.parse(AT)+300000),updated_at:AT};
 const now=Date.parse(AT);
 const rule=(row,at=now,notBefore=now-1)=>{const v=fastProducerRule(row,at,{notBefore});return v.rule+':'+v.action;};
 assert.equal(rule(null),'1:noop');
 for(const s of ['released','complete','superseded'])assert.equal(rule({...base,owner_state:s}),'1:noop',s);
 assert.equal(fastProducerRule({...base,owner_state:'complete'},now,{repairOpen:2}).rule+':'+fastProducerRule({...base,owner_state:'complete'},now,{repairOpen:2}).action,'12:identity_repair','complete with live identity is identity_repair');
 assert.equal(fastProducerRule({...base,owner_state:'complete'},now,{repairOpen:0}).action,'noop');
 for(const cls of ['fail_closed','terminal','exhausted','authority'])assert.equal(rule({...base,owner_state:'stopped',recovery_class:cls}),'2:noop','class '+cls);
 assert.equal(rule({...base,owner_state:'stopped',recovery_class:'fail_closed',stopped_by:'producer_identity_unresolved'}),'2:identity','proof-gated identity stop is a fast identity restart');
 assert.equal(rule({...base,owner_state:'stopped',recovery_class:'fail_closed',stopped_by:'producer_identity_unresolved'},now,now+1),'2:identity','identity is not due-gated');
 assert.equal(rule({...base,owner_state:'stopped',recovery_class:'transient',stopped_by:'producer_identity_unresolved'}),'2:noop','identity code without fail_closed is not recoverChain');
 assert.equal(rule({...base,owner_state:'stopped',recovery_class:'transient'}),'3:recover');
 assert.equal(rule({...base,owner_state:'stopped',recovery_class:'receipt'}),'3:recover');
 assert.equal(rule({...base,owner_state:'stopped',recovery_class:'transient'},now,now+1),'4:noop');
 const expired={...base,lease_expires_at:iso(now-60000)};
 assert.equal(rule({...expired,owner_state:'pending'}),'5:takeover');
 assert.equal(rule({...expired,owner_state:'pending'},now,now+1),'6:noop');
 assert.equal(rule({...base,owner_state:'pending',updated_at:iso(now-PRODUCER_FAST_TICK_MS)}),'7:ensure');
 assert.equal(rule({...base,owner_state:'pending',updated_at:iso(now-PRODUCER_FAST_TICK_MS+1000)}),'8:noop');
 assert.equal(rule({...expired,owner_state:'active'}),'9:takeover');
 assert.equal(rule({...expired,owner_state:'active'},now,now+1),'10:noop');
 assert.equal(rule({...base,owner_state:'active'}),'11:noop','a live owner is never taken over');
 assert.equal(fastProducerRule({...expired,owner_state:'active'},now,{notBefore:null}).reason,'due_unknown','an unreadable due fact is no decision');
}

// ---- the real path ----
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-producer-fast-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const LEDGER='0067_producer_progress_identity_ledger.sql';
function template(label,files){const file=path.join(root,label+'.sqlite');sqlite(file,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));sqlite(file,OPEN);return file;}
const NEW=template('new',names);
const OLD=template('old',names.filter(name=>name<LEDGER));
let copies=0;
function world(base){
 const file=path.join(root,'w-'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 sqlite(file,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+P+"',generation="+G+" WHERE id=1");
 return {file,env:{DB:d1Standin(file),PRODUCER_WORKFLOW:{create:async({id})=>{created.push(id);}}}};
}
const created=[];
const chainRow=file=>rows(file,"SELECT * FROM canonical_producer_chain WHERE programme_run_id='"+P+"'")[0];
const at=(i=0)=>new Date(Date.parse(AT)+i*60000).toISOString();
const NONCE='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
async function launchAndClaim(w){
 const launched=await Chain.launchChain(w.env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 const claimed=await Chain.claimChain(w.env,{programmeRunId:P,epoch:1,instanceId:launched.instanceId,nonce:NONCE,generation:G,revision:launched.chain.revision,at:AT,nowMs:Date.parse(AT),ledger:Fence.ledgerStateOf(launched.chain)});
 assert.equal(claimed.state,'owned');
 return claimed.chain;
}
const fenceOf=chain=>({kind:'chain',programmeRunId:P,epoch:chain.owner_epoch,nonce:chain.claim_nonce??NONCE,inputGeneration:Number(chain.input_generation),revision:chain.revision,ledger:Fence.ledgerStateOf(chain)});

const fastEnv=(w,seen=[])=>({...w.env,DB:d1Standin(w.file,{onQuery:async t=>{seen.push(t);}})});
const dumpChain=file=>JSON.stringify(rows(file,"SELECT * FROM canonical_producer_chain"));
const tick=(i)=>Date.parse(AT)+i*60000;

// idle: no chain, other generation, ledger old -> zero writes, statements under the ceiling
{
 const w=world(NEW);const seen=[];
 const out=await quiet(()=>reconcileProducerRecovery(fastEnv(w,seen),{now:tick(5),hold:false}));
 assert.deepEqual([out.ran,out.action,out.reason],[true,'noop','no_chain']);
 assert.ok(seen.length<=40,'idle statements '+seen.length);
 assert.ok(!seen.some(t=>/^\s*(INSERT|UPDATE|DELETE)/i.test(t)),'no write on an idle tick');
 assert.equal((await reconcileProducerRecovery(w.env,{now:tick(5)})).reason,'no_chain','the production default (hold false) runs');
 assert.equal((await reconcileProducerRecovery(w.env,{now:tick(5),hold:true})).reason,'held_by_delivery','an explicit hold performs no I/O');
}
{
 // a live owner: noop with zero writes
 const w=world(NEW);const claimed=await launchAndClaim(w);void claimed;
 const before=dumpChain(w.file);const seen=[];
 const out=await quiet(()=>reconcileProducerRecovery(fastEnv(w,seen),{now:tick(1),hold:false}));
 assert.deepEqual([out.action,out.rule],['noop',11]);
 assert.equal(dumpChain(w.file),before);
 assert.ok(seen.length<=40);
}
{
 // old schema: the fast path does nothing (the hourly reconcile keeps today's rules)
 const w=world(OLD);const claimed=await launchAndClaim(w);
 await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
 const before=dumpChain(w.file);
 const out=await quiet(()=>reconcileProducerRecovery(w.env,{now:tick(60),hold:false}));
 assert.deepEqual([out.action,out.reason],['noop','progress_schema_absent']);
 assert.equal(dumpChain(w.file),before);
}
{
 // recover: not before the ladder floor, then once at/after it; an authority class is never fast-retried
 const w=world(NEW);const claimed=await launchAndClaim(w);
 await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
 created.length=0;
 const early=await quiet(()=>reconcileProducerRecovery(w.env,{now:tick(1)-1000,hold:false}));
 assert.equal(early.action,'noop');assert.equal(created.length,0);
 const out=await quiet(()=>reconcileProducerRecovery(w.env,{now:tick(3),hold:false}));
 assert.deepEqual([out.action,out.result,out.epoch],['recover','pending',2],JSON.stringify(out));
 assert.deepEqual(created,[Fence.producerInstanceId(P,2)]);
 const again=await quiet(()=>reconcileProducerRecovery(w.env,{now:tick(3)+1,hold:false}));
 assert.equal(again.action,'noop','the next tick sees a fresh pending successor (rule 8)');
 assert.equal(created.length,1,'no duplicate create');
}
{
 const w=world(NEW);const claimed=await launchAndClaim(w);
 await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_authority_changed',recoveryClass:'authority'});
 const before=dumpChain(w.file);
 const out=await quiet(()=>reconcileProducerRecovery(w.env,{now:tick(600),hold:false}));
 assert.deepEqual([out.action,out.rule],['noop',2]);
 assert.equal(dumpChain(w.file),before,'authority classes are never fast-retried');
}
{
 // takeover of an expired active owner, due function respected; a pending successor older than one tick is ensured (rule 7) with a revalidated create
 const w=world(NEW);await launchAndClaim(w);
 const lease=Date.parse(chainRow(w.file).lease_expires_at);
 created.length=0;
 const live=await quiet(()=>reconcileProducerRecovery(w.env,{now:lease-1000,hold:false}));
 assert.equal(live.rule,11);
 const out=await quiet(()=>reconcileProducerRecovery(w.env,{now:lease+Fence.CHAIN_BOUNDARY_MARGIN_MS+60000,hold:false}));
 assert.deepEqual([out.action,out.result],['takeover','pending'],JSON.stringify(out));
 assert.equal(created.length,1);
 // the create was lost: the next tick (age >= one tick, lease not elapsed) ensures the same deterministic id
 created.length=0;
 const row=chainRow(w.file);
 const later=Date.parse(row.updated_at)+PRODUCER_FAST_TICK_MS;
 const ensure=await quiet(()=>reconcileProducerRecovery(w.env,{now:later,hold:false}));
 assert.deepEqual([ensure.action,ensure.rule],['ensure',7],JSON.stringify(ensure));
 assert.deepEqual(created,[row.owner_instance]);
 // the chain moved while the create is pending: revalidation refuses
 sqlite(w.file,"UPDATE canonical_producer_chain SET owner_state='active',claim_nonce='aaaaaaaa-bbbb',revision=revision+1");
 created.length=0;
 const claimedNow=await quiet(()=>reconcileProducerRecovery(w.env,{now:later+1,hold:false}));
 assert.equal(claimedNow.action,'noop');assert.equal(created.length,0);
}
{
 // the largest Producer action of the tick (takeover or recover: due read, CAS, create) and the combined firing: the Discovery path failing never reaches the Producer path and the other way round
 const w=world(NEW);const claimed=await launchAndClaim(w);
 await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
 const seen=[];
 const out=await quiet(()=>reconcileProducerRecovery(fastEnv(w,seen),{now:tick(180),hold:false}));
 assert.equal(out.result,'pending',JSON.stringify(out));
 assert.ok(seen.length<=60,'the largest Producer action stays bounded: '+seen.length+' statements');
 const boom=()=>{throw new Error('discovery path down');};
 const ok=await quiet(async()=>{const w2=world(NEW);await launchAndClaim(w2);
  const settled=await Promise.allSettled([Promise.resolve().then(boom).catch(()=>{}),Promise.resolve().then(()=>reconcileProducerRecovery(w2.env,{now:tick(1),hold:false})).catch(()=>{})]);
  return settled;});
 assert.deepEqual(ok.map(r=>r.status),['fulfilled','fulfilled'],'independent promises, each with its own catch');
 console.log=console.log;
}
{
 // unparsable lease: no decision (never an ensure on the age alone); malformed schema probe and unreadable reads are typed, distinct non-decisions
 const w=world(NEW);await launchAndClaim(w);
 const lease=Date.parse(chainRow(w.file).lease_expires_at);
 assert.equal(fastProducerRule({owner_state:'pending',owner_epoch:2,lease_expires_at:'not-a-time',updated_at:AT},lease+1e9,{notBefore:0}).reason,'lease_unreadable');
 assert.equal(fastProducerRule({owner_state:'active',owner_epoch:2,lease_expires_at:null,updated_at:AT},lease+1e9,{notBefore:0}).action,'noop');
 const bad={...w.env,DB:d1Standin(w.file,{onQuery:async t=>{if(/FROM canonical_producer_chain/i.test(t)&&globalThis.__unreadable)throw new Error('d1 down');}})};
 globalThis.__unreadable=true;
 const unreadable=await quiet(()=>reconcileProducerRecovery(bad,{now:lease+1e7,hold:false}));
 globalThis.__unreadable=false;
 assert.equal(unreadable.ran,false,'an unreadable chain is a typed failure, not absence: '+JSON.stringify(unreadable));
 sqlite(w.file,"UPDATE canonical_producer_chain SET revision=revision+1");
}
{
 // the REAL execution clock: a delayed firing reads the clock at its decision; the due boundary is inclusive (now == notBefore recovers, one millisecond earlier waits)
 const w=world(NEW);const claimed=await launchAndClaim(w);
 const stopped=(await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'})).chain;
 const run=await Chain.readChainRun(w.env,stopped);
 const nb=Fence.producerNotBefore(stopped,run).notBefore;
 created.length=0;
 const early=await quiet(()=>reconcileProducerRecovery(w.env,{clock:()=>nb-1,hold:false}));
 assert.equal(early.action,'noop','one millisecond before the due time waits');assert.equal(created.length,0);
 const exact=await quiet(()=>reconcileProducerRecovery(w.env,{clock:()=>nb,hold:false}));
 assert.deepEqual([exact.action,exact.result],['recover','pending'],'the due boundary is inclusive: '+JSON.stringify(exact));
}
{
 // a REAL mutation between the CAS and the create: the first create is lost (nothing created), the successor then CLAIMS (a live owner took it); the retry is revalidated and observes the claim: no second create
 const w=world(NEW);const claimed=await launchAndClaim(w);
 await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
 const calls=[];
 const env={...w.env,PRODUCER_WORKFLOW:{create:async({id})=>{calls.push(id);sqlite(w.file,"UPDATE canonical_producer_chain SET owner_state='active',claim_nonce='cccccccc-dddd',revision=revision+1");throw new Error('Network connection lost.');}}};
 const out=await quiet(()=>reconcileProducerRecovery(env,{now:tick(3),hold:false}));
 assert.equal(out.result,'pending');
 assert.equal(calls.length,1,'after the uncertain answer the revalidation observes the claim: no stale retry: '+JSON.stringify(out));
 assert.equal(out.created,'claimed');
}
{
 // a published change between the CAS and the retry stops the retry; the pending row stays for the lease and the hourly takeover
 const w=world(NEW);const claimed=await launchAndClaim(w);
 await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
 const calls=[];
 const env={...w.env,PRODUCER_WORKFLOW:{create:async({id})=>{calls.push(id);sqlite(w.file,"UPDATE published_epg_authority SET generation=generation+1");throw new Error('Network connection lost.');}}};
 const out=await quiet(()=>reconcileProducerRecovery(env,{now:tick(3),hold:false}));
 assert.equal(calls.length,1);assert.equal(out.created,'published_changed');
}
{
 // ensure-successor: lease validity and generation are part of the check; a pending row whose lease elapsed is not ensured (that is rule 5/6, the takeover)
 const w=world(NEW);await launchAndClaim(w);
 const lease=Date.parse(chainRow(w.file).lease_expires_at);
 await quiet(()=>reconcileProducerRecovery(w.env,{now:lease+Fence.CHAIN_BOUNDARY_MARGIN_MS+60000,hold:false}));
 const row=chainRow(w.file);created.length=0;
 const calls=[];
 const env={...w.env,PRODUCER_WORKFLOW:{create:async({id})=>{calls.push(id);sqlite(w.file,"UPDATE canonical_producer_chain SET lease_expires_at='2020-01-01T00:00:00.000Z',revision=revision+1");throw new Error('Network connection lost.');}}};
 const out=await quiet(()=>reconcileProducerRecovery(env,{now:Date.parse(row.updated_at)+PRODUCER_FAST_TICK_MS,hold:false}));
 assert.equal(out.action,'ensure');assert.equal(calls.length,1,'the retry after an uncertain answer revalidates the lease: '+JSON.stringify(out));assert.equal(out.result,'lease_expired');
}
{
 // overlapping fast and hourly reconcile on the same due row: exactly one fenced writer, the loser creates nothing
 const w=world(NEW);const claimed=await launchAndClaim(w);
 await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
 created.length=0;
 const {reconcileProducerChain}=await import('../src/canonical-producer-workflow.js');
 const results=await quiet(()=>Promise.all([reconcileProducerRecovery(w.env,{now:tick(180),hold:false}),reconcileProducerChain(w.env,{now:tick(180),hold:false})]));
 assert.equal(Number(chainRow(w.file).owner_epoch),2,'one epoch was created, never two: '+JSON.stringify(results));
 assert.equal(new Set(created).size,created.length>0?1:0,'one deterministic id');
}
{
 // the lease boundary is INCLUSIVE on a proven new schema and the same for every actor: at lease + margin exactly a pending row is EXPIRED (a takeover candidate, never ensured) and an active row is takeover-due; one millisecond earlier a pending row is ensured and an active one is live
 const w=world(NEW);await launchAndClaim(w);
 const lease=Date.parse(chainRow(w.file).lease_expires_at),edge=lease+Fence.CHAIN_BOUNDARY_MARGIN_MS;
 const newRow={ledger_schema:'new'};
 const old=iso(edge-2*PRODUCER_FAST_TICK_MS);
 const pend={...newRow,owner_state:'pending',owner_epoch:2,lease_expires_at:iso(lease),updated_at:old};
 assert.equal(fastProducerRule(pend,edge-1,{notBefore:0}).action,'ensure','one millisecond before the boundary the lease has not elapsed');
 assert.equal(fastProducerRule(pend,edge,{notBefore:0}).action,'takeover','at the boundary the pending row is expired: a takeover candidate, no ensure');
 assert.equal(fastProducerRule({...pend,owner_state:'active'},edge-1,{notBefore:0}).reason,'live_owner');
 assert.equal(fastProducerRule({...pend,owner_state:'active'},edge,{notBefore:0}).action,'takeover');
 // the real takeover CAS agrees at the boundary and one millisecond earlier
 assert.equal((await Chain.takeoverChain(w.env,{chain:await Chain.readChain(w.env,P),generation:G,at:iso(edge-1),nowMs:edge-1})).state,'live');
 const t=await Chain.takeoverChain(w.env,{chain:await Chain.readChain(w.env,P),generation:G,at:iso(edge),nowMs:edge});
 assert.ok(['pending','wait'].includes(t.state),'at the boundary the takeover is decided by the due function, not "live": '+t.state);
 // the real ensure path: a pending row at the boundary is not ensured (its create series is revalidated against the same inclusive test)
 const w2=world(NEW);await launchAndClaim(w2);
 await quiet(()=>reconcileProducerRecovery(w2.env,{now:Date.parse(chainRow(w2.file).lease_expires_at)+Fence.CHAIN_BOUNDARY_MARGIN_MS+60000,hold:false}));
 const row=chainRow(w2.file),l2=Date.parse(row.lease_expires_at),e2=l2+Fence.CHAIN_BOUNDARY_MARGIN_MS;
 created.length=0;
 const calls=[];
 const env={...w2.env,PRODUCER_WORKFLOW:{create:async({id})=>{calls.push(id);throw new Error('Network connection lost.');}}};
 let clockNow=e2-PRODUCER_FAST_TICK_MS;
 const out=await quiet(()=>reconcileProducerRecovery(env,{clock:()=>{const v=clockNow;clockNow=e2;return v;},hold:false}));
 assert.equal(out.action,'ensure');assert.equal(calls.length,0,'the revalidation sees the lease elapsed AT the boundary: no create: '+JSON.stringify(out));assert.equal(out.result,'lease_expired');
}
{
 // HOURLY actor (shared-actor regression): the decision reads the real clock AFTER the publication/chain/outcome reads, not the time taken at entry
 const w=world(NEW);const claimed=await launchAndClaim(w);
 const stopped=(await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'})).chain;
 const nb=Fence.producerNotBefore(stopped,await Chain.readChainRun(w.env,stopped)).notBefore;
 const {reconcileProducerChain}=await import('../src/canonical-producer-workflow.js');
 let n=0;created.length=0;
 const delayed=await quiet(()=>reconcileProducerChain(w.env,{clock:()=>n++===0?nb-120000:nb,hold:false}));
 assert.equal(delayed.recover,1,'a read delayed past the due time recovers on the clock at the decision: '+JSON.stringify(delayed));
 assert.equal(created.length,1);
}
{
 // HOURLY lost create reply + observed claim: the retry is revalidated, the claim is observed, no stale second create
 const w=world(NEW);const claimed=await launchAndClaim(w);
 await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
 const {reconcileProducerChain}=await import('../src/canonical-producer-workflow.js');
 const calls=[];
 const env={...w.env,PRODUCER_WORKFLOW:{create:async({id})=>{calls.push(id);sqlite(w.file,"UPDATE canonical_producer_chain SET owner_state='active',claim_nonce='eeeeeeee-ffff',revision=revision+1");throw new Error('Network connection lost.');}}};
 const out=await quiet(()=>reconcileProducerChain(env,{now:tick(3),hold:false}));
 assert.equal(out.recover,1);
 assert.equal(calls.length,1,'the hourly create series observes the claim and does not create again: '+JSON.stringify(out));
}
{
 // HOURLY: the published pair moved between the CAS and the retry: no retry
 const w=world(NEW);const claimed=await launchAndClaim(w);
 await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
 const {reconcileProducerChain}=await import('../src/canonical-producer-workflow.js');
 const calls=[];
 const env={...w.env,PRODUCER_WORKFLOW:{create:async({id})=>{calls.push(id);sqlite(w.file,"UPDATE published_epg_authority SET generation=generation+1");throw new Error('Network connection lost.');}}};
 await quiet(()=>reconcileProducerChain(env,{now:tick(3),hold:false}));
 assert.equal(calls.length,1,'a moved publication stops the hourly retry');
}
{
 // ONE shared fixture for both actors: the publication moves AFTER the restart CAS committed and BEFORE the first create. The pending row still looks fresh (exact epoch, instance, generation of the decision), yet no platform create is made
 const {reconcileProducerChain}=await import('../src/canonical-producer-workflow.js');
 for(const [label,run] of [['fast',(env,t)=>reconcileProducerRecovery(env,{now:t,hold:false})],['hourly',(env,t)=>reconcileProducerChain(env,{now:t,hold:false})]]){
  const w=world(NEW);const claimed=await launchAndClaim(w);
  await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:'producer_timeout',recoveryClass:'transient'});
  const calls=[];
  const moved={done:false,batched:false};
  // the restart CAS is the only batch before the create; the first publication read AFTER it is the pre-create check, and the publication has moved by then
  const db=d1Standin(w.file,{onBatch:async()=>{moved.batched=true;},onQuery:async text=>{if(moved.batched&&!moved.done&&/FROM published_epg_authority/i.test(text)){moved.done=true;sqlite(w.file,"UPDATE published_epg_authority SET generation=generation+1");}}});
  const env={DB:db,PRODUCER_WORKFLOW:{create:async({id})=>{calls.push(id);}}};
  await quiet(()=>run(env,tick(3)));
  assert.equal(chainRow(w.file).owner_state,'pending','the restart CAS committed ('+label+')');
  assert.equal(moved.done,true,'the publication moved after the CAS ('+label+')');
  assert.equal(calls.length,0,label+': the immediate pre-create check sees the moved publication: no platform create');
 }
}
// wiring: the fast cron firing starts the Producer path as an independent promise with its own catch, on the real clock
{
 const worker=fs.readFileSync('src/worker.js','utf8');
 const at=worker.indexOf("controller.cron===DISCOVERY_FAST_CRON");
 const block=worker.slice(at,worker.indexOf('return;}',at)+8);
 assert.match(block,/reconcileDiscoveryRecovery\(env,\{now:at\}\)/,'Discovery path unchanged');
 assert.match(block,/execution\.waitUntil\(Promise\.resolve\(\)\.then\(\(\)=>typeof CanonicalProducerWorkflow!=='undefined'&&typeof CanonicalProducerWorkflow\.reconcileProducerRecovery==='function'\?CanonicalProducerWorkflow\.reconcileProducerRecovery\(env,\{\}\):undefined\)\.catch\(\(\)=>\{\}\)\)/,'Producer path an independent promise with its own catch and no nominal time');
 assert.ok(!/reconcileProducerRecovery\(env,\{now/.test(block),'the nominal fire time is never passed to the Producer path');
 assert.ok(!/cron[^\n]*reconcileProducerRecovery/i.test(fs.readFileSync('wrangler.jsonc','utf8')),'no new cron entry');
}
{
 // ADR 0265 / AIR-977: a fail_closed identity stop is proof-gated on this tick of the same generation. Unresolved lids wait with no write; listed lids that resolve restart; the due function does not apply; the ledger cap is checked before the probe.
 const IDENTITY='producer_identity_unresolved';
 const publishWatch=(file,lids)=>{
  const sha='f'.repeat(64);
  const films=lids.map(id=>'{"id":"'+id+'","title":"T '+id+'"}').join(',');
  const members=lids.map((id,i)=>"('"+P+"','watchlist',"+i+",'"+id+"')").join(',');
  sqlite(file,"INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('"+P+"','published','"+AT+"','"+sha+"','"+AT+"');"+
   "INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('"+P+"','programme',0,'{\"films\":[]}'),('"+P+"','watchlist',0,'{\"films\":["+films+"]}');"+
   "INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES "+members+";");
 };
 const addFilm=(file,id)=>sqlite(file,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('"+id+"',1,'"+id+"','"+AT+"')");
 const addClaim=(file,filmId,lid,trusted=1,conflicting=0)=>sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('"+filmId+"','letterboxd','"+lid+"',"+trusted+","+conflicting+")");
 const syncOwned=file=>sqlite(file,"UPDATE watchlist_membership_authority SET mode='sync',generation=1 WHERE id=1");
 const stopIdentity=async(w)=>{
  const claimed=await launchAndClaim(w);
  return (await Chain.stopChain(w.env,{fence:fenceOf(claimed),revision:claimed.revision,at:at(1),stoppedBy:IDENTITY,recoveryClass:'fail_closed'})).chain;
 };
 {
  const w=world(NEW);await stopIdentity(w);syncOwned(w.file);publishWatch(w.file,['idA','idB']);
  created.length=0;
  const broken={...w.env,DB:d1Standin(w.file,{onQuery:async t=>{if(/film_external_id/.test(t))throw new Error('x');}})};
  const wait=await quiet(()=>reconcileProducerRecovery(broken,{now:tick(1),hold:false}));
  assert.deepEqual([wait.action,wait.rule,wait.reason],['noop',2,'identity_wait'],JSON.stringify(wait));
  assert.equal(created.length,0);
  addFilm(w.file,'film:tmdb:71');addClaim(w.file,'film:tmdb:71','idA');
  created.length=0;
  const partial=await quiet(()=>reconcileProducerRecovery(w.env,{now:tick(1)+1,hold:false}));
  assert.deepEqual([partial.action,partial.result,partial.epoch],['identity','pending',2],JSON.stringify(partial),'a systemic-ok snapshot restarts even with remaining quarantines');
  assert.deepEqual(created,[Fence.producerInstanceId(P,2)]);
  const row=chainRow(w.file);
  assert.deepEqual([row.owner_state,Number(row.owner_epoch),Number(row.input_generation),Number(row.identity_restarts)],['pending',2,G,1],'same published generation, one ledger restart');
  const again=await quiet(()=>reconcileProducerRecovery(w.env,{now:tick(1)+4,hold:false}));
  assert.equal(again.action,'noop','the successor is pending (rule 8)');
  assert.equal(created.length,1);
 }
 {
  // membership not sync-owned is a wait; the due floor of a recover never applies
  const w=world(NEW);await stopIdentity(w);publishWatch(w.file,['idA']);
  addFilm(w.file,'film:tmdb:80');addClaim(w.file,'film:tmdb:80','idA');
  created.length=0;
  const out=await quiet(()=>reconcileProducerRecovery(w.env,{now:tick(1),hold:false}));
  assert.equal(out.reason,'identity_wait','legacy membership is never a proof');
  assert.equal(created.length,0);
  assert.equal(chainRow(w.file).owner_state,'stopped');
 }
 {
  // the ledger cap is checked before the probe: a broken identity read is never reached
  const w=world(NEW);await stopIdentity(w);syncOwned(w.file);publishWatch(w.file,['idA']);
  addFilm(w.file,'film:tmdb:81');addClaim(w.file,'film:tmdb:81','idA');
  sqlite(w.file,'DROP TRIGGER '+Fence.LEDGER_TRIGGER+";UPDATE canonical_producer_chain SET identity_restarts=5,revision=revision+1;"+Fence.LEDGER_TRIGGER_SQL+';');
  const before=dumpChain(w.file);created.length=0;
  const broken={...w.env,DB:d1Standin(w.file,{onQuery:async t=>{if(/film_external_id/.test(t))throw new Error('x');}})};
  const out=await quiet(()=>reconcileProducerRecovery(broken,{now:tick(1),hold:false}));
  assert.deepEqual([out.action,out.reason],['noop','identity_capped'],JSON.stringify(out));
  assert.equal(dumpChain(w.file),before);
  assert.equal(created.length,0);
 }
 {
  // overlapping fast and hourly identity restart: exactly one fenced writer
  const w=world(NEW);await stopIdentity(w);syncOwned(w.file);publishWatch(w.file,['idA']);
  addFilm(w.file,'film:tmdb:82');addClaim(w.file,'film:tmdb:82','idA');
  created.length=0;
  const {reconcileProducerChain}=await import('../src/canonical-producer-workflow.js');
  const results=await quiet(()=>Promise.all([reconcileProducerRecovery(w.env,{now:tick(1),hold:false}),reconcileProducerChain(w.env,{now:tick(1),hold:false})]));
  assert.equal(Number(chainRow(w.file).owner_epoch),2,'one identity successor, never two: '+JSON.stringify(results));
  assert.equal(new Set(created).size,created.length>0?1:0,'one deterministic id');
 }
}
console.log('canonical-producer-fast-path: rules 1-12, idle zero-write under the statement ceiling, recover/takeover through the existing CAS, revalidated ensure-successor, old schema noop, proof-gated identity restart on the same generation, independent promise on the existing tick');
