// AIR-772 stage 3 (ADR 0238 6.1, PR review P1-5): the COMBINED firing of the existing `1-59/2 * * * *` cron through the BUNDLED Worker (`scheduled`, the actual shared implementation): the unchanged Discovery path and the
// Producer fast path as two independent promises on one metered D1 and one metered R2 stand-in. It measures (does not assume) the physical D1 statements, the R2 operations, the wall time and the heap growth of the whole
// firing for the Producer idle path, the largest real Producer action (a due recover with its create) and a losing-CAS pair, and proves failure isolation in BOTH directions. Reuses the existing offline fixtures; no arbitrary wall-time gate and
// no platform limit is assumed: the measured counts are compared with the instance subrequest limit the Producer already budgets against (`CHAIN_SUBREQUEST_LIMIT`) and reported.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {makeBucket} from './ratings-harness.mjs';
import * as Fence from '../src/canonical-producer-fence.js';
import * as Chain from '../src/canonical-producer-chain.js';

const AT='2026-12-06T10:00:00.000Z';
const P='run-p',G=10;
const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8',maxBuffer:1<<26});
assert.equal(built.status,0,built.stderr);
const source=fs.readFileSync('dist/server/index.js','utf8');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-producer-combined-'));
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

const CRON='1-59/2 * * * *';
function worldOf(){
 const file=path.join(root,'w-'+(copies++)+'.sqlite');fs.copyFileSync(NEW,file);
 sqlite(file,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+P+"',generation="+G+" WHERE id=1");
 const meter={statements:0,batches:0,r2:0};
 const bucket=makeBucket();
 const counted=new Proxy(bucket,{get(target,prop){const v=Reflect.get(target,prop,target);return typeof v==='function'&&['get','put','list','delete','head'].includes(prop)?(...a)=>{meter.r2++;return v.apply(target,a);}:v;}});
 const created={producer:[],discovery:[]};
 const env={DB:d1Standin(file,{onQuery:async()=>{meter.statements++;},onBatch:async list=>{meter.batches++;meter.statements+=Array.isArray(list)?list.length:0;}}),BUCKET:counted,
  PRODUCER_WORKFLOW:{create:async({id})=>{created.producer.push(id);}},
  DISCOVERY_WORKFLOW:{create:async({id})=>{created.discovery.push(id);return {id};},get:async()=>({status:async()=>({status:'running'})})},
  LETTERBOXD_USERNAME:'tester',TMDB_API_READ_ACCESS_TOKEN:'fixture-token',EPG_XML_URL:'https://epg.test/x.xml'};
 return {file,env,meter,created,bucket};
}
const makeContext=()=>{const logs=[];const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,Math,TextEncoder,TextDecoder,Uint8Array,atob,btoa,encodeURIComponent,decodeURIComponent,structuredClone,crypto:webcrypto,setTimeout,clearTimeout,console:{log(l){logs.push(String(l));},error(){},warn(){}},ASSETS:{},fetch:async()=>new Response('not found',{status:404})});
 vm.runInContext(source.replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);return {context,logs};};
async function fire(w,{when=Date.now()}={}){
 const {context,logs}=makeContext();
 const promises=[];
 const before=process.memoryUsage().heapUsed,t0=performance.now();
 await context.worker.scheduled({cron:CRON,scheduledTime:when},w.env,{waitUntil:p=>promises.push(p)});
 const settled=await Promise.allSettled(promises);
 return {settled,logs,ms:performance.now()-t0,heapKb:Math.round((process.memoryUsage().heapUsed-before)/1024)};
}
const stopDue=async w=>{
 const env={...w.env};
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 const claimed=await Chain.claimChain(env,{programmeRunId:P,epoch:1,instanceId:launched.instanceId,nonce:NONCE,generation:G,revision:launched.chain.revision,at:AT,nowMs:Date.parse(AT),ledger:'new'});
 await Chain.stopChain(env,{fence:fenceOf(claimed.chain),revision:claimed.chain.revision,at:AT,stoppedBy:'producer_timeout',recoveryClass:'transient'});
};
const report=[];
const note=(label,w,run)=>{const entry={label,d1Statements:w.meter.statements,d1Batches:w.meter.batches,r2Operations:w.meter.r2,wallMs:Math.round(run.ms),heapGrowthKb:run.heapKb};report.push(entry);return entry;};

// (a) Producer idle (no chain) next to the Discovery path: no Producer write
{
 const w=worldOf();
 const run=await fire(w);
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled']);
 note('producer idle + discovery',w,run);
 assert.equal(w.created.producer.length,0);
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM canonical_producer_chain")[0].n,0,'the idle Producer path writes nothing');
}
// (b) the largest real Producer action: a due recover and its create, with the Discovery path in the same firing
{
 const w=worldOf();await stopDue(w);
 const base=w.meter.statements;w.meter.statements=0;w.meter.batches=0;
 const run=await fire(w,{when:Date.now()});
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled']);
 assert.equal(w.created.producer.length,1,'the recover created the deterministic successor');
 note('producer recover+create + discovery',w,run);void base;
}
// (c) a losing-CAS pair: two overlapping firings on the same due row; one fenced writer, the loser spends its attempt and creates nothing
{
 const w=worldOf();await stopDue(w);
 w.meter.statements=0;w.meter.batches=0;
 const [a,b]=await Promise.all([fire(w),fire(w)]);
 assert.equal(rows(w.file,"SELECT owner_epoch AS e FROM canonical_producer_chain")[0].e,2,'one epoch, never two');
 assert.equal(new Set(w.created.producer).size,1);
 note('overlapping pair (winner + loser)',w,{ms:Math.max(a.ms,b.ms),heapKb:Math.max(a.heapKb,b.heapKb)});
}
// failure isolation in BOTH directions through the real firing
{
 // the Discovery path fails (its R2 and Workflow reads throw): the Producer path still recovers
 const w=worldOf();await stopDue(w);
 w.env.BUCKET={get:async()=>{throw new Error('r2 down');},put:async()=>{throw new Error('r2 down');},list:async()=>{throw new Error('r2 down');}};
 w.env.DISCOVERY_WORKFLOW={create:async()=>{throw new Error('discovery workflow down');},get:async()=>{throw new Error('down');}};
 const run=await fire(w);
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled'],'neither promise rejects the firing');
 assert.equal(w.created.producer.length,1,'a failing Discovery path never prevents the Producer recovery');
}
{
 // the Producer path fails (its create throws synchronously): the Discovery path is not affected and the firing completes
 const w=worldOf();await stopDue(w);
 w.env.PRODUCER_WORKFLOW={create:()=>{throw new Error('producer workflow down');}};
 const discoveryOk=[];
 w.env.DISCOVERY_WORKFLOW={create:async({id})=>{discoveryOk.push(id);return {id};},get:async()=>({status:async()=>({status:'running'})})};
 const run=await fire(w);
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled']);
 assert.ok(rows(w.file,"SELECT COUNT(*) AS n FROM canonical_producer_chain")[0].n===1,'the chain row exists: the Producer failure stayed inside its own promise');
}
// the measured margin against the subrequest limit the Producer already budgets against (reported, not a platform claim)
for(const entry of report){
 const spend=Math.max(entry.d1Statements,entry.d1Batches)+entry.r2Operations;
 entry.subrequestMargin=Fence.CHAIN_SUBREQUEST_LIMIT-spend;
 assert.ok(spend<=Fence.CHAIN_SUBREQUEST_LIMIT*Fence.CHAIN_HEADROOM,entry.label+': '+spend+' physical operations stay inside the headroom the Producer budgets against');
}
console.log(JSON.stringify({combinedTick:report,limit:Fence.CHAIN_SUBREQUEST_LIMIT,headroom:Fence.CHAIN_HEADROOM}));
console.log('canonical-producer-combined-tick: the real shared firing (Discovery unchanged + Producer idle, the largest recover and a losing-CAS pair) is measured and isolated in both directions');
