import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-928: the D1 retirement operator's orchestration over a stub adapter (the batch itself, its rollback and its reconcile are proven in events-per-tick-retirement.mjs). Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {run,cohortDigest,RetireRefused,accountedFetch} from '../scripts/events-per-tick-d1-retire.mjs';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'d1-retire-test-'));
const UUID='3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';
const cohort=Array.from({length:3},(_,i)=>({id:'cet-'+i,key:`events/items/${String(9999999999999-i).padStart(13,'0')}-cet-${i}.json`,etag:'e'+i,digest:String(i).repeat(64).slice(0,64)}));
const D=cohortDigest(cohort);
const cf=path.join(tmp,'cohort.json');fs.writeFileSync(cf,JSON.stringify(cohort));
let n=0;
const args=(extra=[],o={})=>['--cohort-file',cf,'--expect-cohort-digest',o.d??D,'--expect-count',String(o.c??3),'--expect-database-uuid',UUID,'--receipt-file',path.join(tmp,`rc${n++}.json`),...extra];
const mode=(extra=[],o={})=>args([...extra,...(extra.includes('--apply')||extra.includes('--reconcile')?['--before-file',o.before??path.join(tmp,`b${n++}.json`)]:[])],o);
const refused=async(p,code)=>{try{await p;}catch(e){assert.ok(e instanceof RetireRefused,String(e));assert.equal(e.code,code,e.message);return e;}assert.fail('expected '+code);};
function harness({name='iptv',uuid=UUID,sendError=null,after='applied',bookmark='bm'}={}){
 const h={txns:0,runs:0,captures:0,reads:0};
 const adapterFactory=(_env,_fetch)=>({async describe(){return {name,uuid};},async readBatch(){h.reads++;return [[]];},async transaction(fn){h.txns++;await fn();if(sendError){const e=new Error('x');e.kind=sendError;throw e;}},async run(){h.runs++;}});
 const deps={async captureState(query){h.captures++;await query('SELECT 1');return {authority:{mode:'r2',generation:0},schemaVersion:73,totals:{records:9},cohort:{records:3},objects:1,image:{}};},
  retirementBatch(){return {statements:[{sql:'DROP TRIGGER a',params:[]},{sql:'DELETE FROM t WHERE id IN (SELECT json_extract(value,\'$.id\') FROM json_each(?))',params:['[]']}]};},
  reconcile(){return {state:typeof after==='function'?after():after,diffs:[]};}};
 return {h,opts:{adapterFactory,deps,bookmark:async()=>bookmark,out:()=>{}}};
}
const go=(argv,hn,o)=>run(argv,{...hn.opts,...o});

{ // dry-run sends nothing and writes no before-image
 const hn=harness();const r=await go(args(),hn);
 assert.equal(r.state,'dry_run_ok');assert.equal(hn.h.txns,0);assert.equal(r.batch.statements,2);assert.ok(r.batch.bodyBytes>0);assert.equal(r.cohortCount,3);
}
{ // apply: before-image + bookmark saved first, ONE transaction, read back applied
 const hn=harness(),before=path.join(tmp,'ok-before.json');
 const r=await go(mode(['--apply','--confirm',D],{before}),hn);
 assert.equal(r.state,'applied');assert.equal(hn.h.txns,1);assert.equal(hn.h.runs,2);
 const saved=JSON.parse(fs.readFileSync(before,'utf8'));assert.equal(saved.bookmark,'bm');assert.equal(saved.cohortDigest,D);assert.equal(saved.databaseId,UUID);assert.equal(fs.statSync(before).mode&0o777,0o600);
 await refused(go(mode(['--apply','--confirm',D],{before}),harness()),'before_file_exists'); // evidence is never overwritten
}
{ // a statement error is classified by the readback and stops (no second send)
 const hn=harness({sendError:'statement',after:'unchanged'});const e=await refused(go(mode(['--apply','--confirm',D]),hn),'not_applied');
 assert.equal(hn.h.txns,1);assert.equal(e.detail.state,'unchanged');
}
{ // a lost response that did commit is attributed applied by the readback, not retried
 const hn=harness({sendError:'write_uncertain',after:'applied'});const r=await go(mode(['--apply','--confirm',D]),hn);
 assert.equal(r.state,'applied');assert.equal(hn.h.txns,1);
}
{ const hn=harness({sendError:'write_uncertain',after:'uncertain'});await refused(go(mode(['--apply','--confirm',D]),hn),'not_applied');assert.equal(hn.h.txns,1); }
{ // no bookmark, wrong database, wrong pins: nothing is sent
 for(const [hn,argv,code] of [[harness({bookmark:null}),mode(['--apply','--confirm',D]),'no_bookmark'],[harness({name:'iptv-air703-scratch'}),args(),'database_pin'],[harness({uuid:'1d1c7828-5d97-4feb-8f24-d02ceb5da86a'}),args(),'database_pin'],
  [harness(),mode(['--apply']),'confirm_mismatch'],[harness(),args([],{d:'0'.repeat(64)}),'digest_mismatch'],[harness(),args([],{c:4}),'count_mismatch'],[harness(),args(['--apply','--reconcile']),'usage'],[harness(),['--bogus'],'usage']]){
  await refused(go(argv,hn),code);assert.equal(hn.h.txns,0,code);
 }
 const inRepo=path.join(path.resolve('.'),'zz-cohort.json');fs.writeFileSync(inRepo,JSON.stringify(cohort));
 try{await refused(go(['--cohort-file',inRepo,...args().slice(2)],harness()),'cohort_file_in_repo');}finally{fs.unlinkSync(inRepo);}
}
const outcome=async p=>{try{await p;return null;}catch(e){return e;}};
{ // malformed limits are refused before anything runs
 for(const bad of ['NaN','-1','0','Infinity','abc','99999'])for(const f of ['--max-requests','--max-minutes'])await refused(go(args([f,bad]),harness()),'usage');
}
{ // P1.1: the write was sent but the read-back fails -> one dispatch, durable uncertain receipt, a refusal (CLI exits nonzero), never a success
 const hn=harness();let calls=0;const cd=hn.opts.deps.captureState;hn.opts.deps.captureState=async q=>{if(++calls>1)throw Object.assign(new Error('boom'),{code:'network'});return cd(q);};
 const a=mode(['--apply','--confirm',D]);const e=await refused(go(a,hn),'readback_failed');
 assert.equal(hn.h.txns,1);assert.equal(e.detail.state,'uncertain');
 const rc=JSON.parse(fs.readFileSync(a[a.indexOf('--receipt-file')+1],'utf8'));assert.equal(rc.state,'uncertain');assert.equal(rc.verdict,'uncertain_stop');
}
{ // P1.2: the accounted transport itself
 let t=0;const sent=[];const f=(o={})=>accountedFetch({fetchImpl:async(u,i)=>{sent.push([u,i]);return {ok:true};},maxRequests:3,deadlineAt:1e6,now:()=>t,...o});
 let a=f();await a.fetch('https://x/a',{method:'GET'});await a.fetch('https://x/b',{method:'GET'});await a.fetch('https://x/c',{method:'GET'});
 assert.equal(a.state.requests,3);assert.equal((await outcome(a.fetch('https://x/d',{method:'GET'}))).code,'budget_exceeded');assert.equal(sent.length,3);
 a=f();a.state.reserve=2; // the write needs room for its read-back
 await a.fetch('https://x/a',{method:'GET'});assert.equal((await outcome(a.fetch('https://x/query',{method:'POST',body:'{"sql":"x"}'}))).code,'budget_exceeded');
 a=f();t=1e6;assert.equal((await outcome(a.fetch('https://x/a',{method:'GET'}))).code,'duration_exceeded'); // deadline reached immediately before dispatch
 t=0;a=f({maxBodyBytes:10});assert.equal((await outcome(a.fetch('https://x/query',{method:'POST',body:'x'.repeat(11)}))).code,'request_too_large');
 t=1e6-100;sent.length=0;a=f();await a.fetch('https://x/a',{method:'GET'});assert.ok(sent[0][1].signal.aborted===false); // timeout is clamped to the 100 ms left
}
{ // the real adapter over an offline fetch: every request (describe, reads, bookmark, write) is accounted; sizes are the real body
 const calls=[];const prod=UUID,acct='8d9331889a693d328ef306692adf9d24';
 const fetchImpl=async(url,init)=>{calls.push([init.method,url,init.body]);const json=b=>({ok:true,status:200,json:async()=>b});
  if(url.endsWith('/time_travel/bookmark'))return json({success:true,result:{bookmark:'bm'}});
  if(init.method==='GET')return json({success:true,result:{uuid:prod,name:'iptv'}});
  const body=JSON.parse(init.body);const n=body.batch?body.batch.length:body.sql.split('\n').length;
  return json({success:true,result:Array.from({length:n},()=>({success:true,results:[],meta:{rows_written:0,changes:0}}))});};
 const env={D1_BACKFILL_ACCOUNT_ID:acct,D1_BACKFILL_API_TOKEN:'tok'};
 const hn=harness();const a=mode(['--apply','--confirm',D]);
 const r=await run(a,{env,fetchImpl,deps:hn.opts.deps,out:()=>{}});
 assert.equal(r.state,'applied');assert.equal(r.requests,calls.length);assert.ok(r.requests<=400);
 assert.equal(calls.filter(c=>c[0]==='POST'&&c[2]&&JSON.parse(c[2]).sql).length,1);
 const dry=await run(args(),{env,fetchImpl,deps:harness().opts.deps,out:()=>{}});
 const sendBody=calls.filter(c=>c[0]==='POST'&&JSON.parse(c[2]).sql).map(c=>Buffer.byteLength(c[2]))[0];assert.equal(dry.batch.bodyBytes,sendBody); // reported size == what is really sent
 await refused(run(args(),{env:{...env,D1_BACKFILL_ENDPOINT:'http://127.0.0.1:9'},fetchImpl,deps:hn.opts.deps,out:()=>{}}),'endpoint_pin');
 await refused(run(args(),{env:{...env,D1_BACKFILL_ACCOUNT_ID:'1'.repeat(32)},fetchImpl,deps:hn.opts.deps,out:()=>{}}),'account_pin');
}
{ // P1.2a: exact-fit budget through the real adapter; {batch} reads never carry the read-back reservation; the time reserve is checked at the actual write dispatch
 const acct='8d9331889a693d328ef306692adf9d24';let clock=0,skew=0,writes=0;
 const mkFetch=()=>async(url,init)=>{const json=b=>({ok:true,status:200,json:async()=>b});
  if(url.endsWith('/time_travel/bookmark')){clock+=skew;return json({success:true,result:{bookmark:'bm'}});}
  if(init.method==='GET')return json({success:true,result:{uuid:UUID,name:'iptv'}});
  const body=JSON.parse(init.body);if(body.sql)writes++;
  const n=body.batch?body.batch.length:body.sql.split('\n').length;
  return json({success:true,result:Array.from({length:n},()=>({success:true,results:[],meta:{rows_written:0,changes:0}}))});};
 const env={D1_BACKFILL_ACCOUNT_ID:acct,D1_BACKFILL_API_TOKEN:'tok'};
 const go2=(extra,o={})=>run(mode(['--apply','--confirm',D,...extra]),{env,fetchImpl:mkFetch(),deps:harness().opts.deps,out:()=>{},now:()=>clock,...o});
 // describe 1 + capture 1 + bookmark 1 + write 1 + read-back 1 = 5
 writes=0;const ok=await go2(['--max-requests','5']);assert.equal(ok.state,'applied');assert.equal(ok.requests,5);assert.equal(writes,1);
 writes=0;await refused(go2(['--max-requests','4']),'budget_exceeded');assert.equal(writes,0);
 writes=0;skew=15*60000-1000;await refused(go2(['--max-requests','5']),'duration_exceeded');assert.equal(writes,0); // bookmark/evidence preparation ate the time reserved for the read-back
 skew=0;
}
{ // P1.3a: an existing receipt (even a hardlink to the cohort) is never opened or truncated
 const link=path.join(tmp,'receipt-hardlink.json');fs.linkSync(cf,link);const before=fs.readFileSync(cf,'utf8');
 const a=['--cohort-file',cf,'--expect-cohort-digest',D,'--expect-count','3','--expect-database-uuid',UUID,'--receipt-file',link];
 const hn=harness();await refused(go(a,hn),'receipt_file_exists');assert.equal(fs.readFileSync(cf,'utf8'),before);assert.equal(hn.h.txns+hn.h.reads,0);
 const fresh=path.join(tmp,'fresh-receipt.json');await go(a.slice(0,-1).concat(fresh),harness());assert.equal(fs.statSync(fresh).mode&0o777,0o600);
 await refused(go(a.slice(0,-1).concat(fresh),harness()),'receipt_file_exists'); // reuse is refused
}
{ // P1.3: evidence paths must be distinct, private and outside the repository; saved evidence is bound to the cohort and the database
 const mk=(file,o={})=>['--cohort-file',o.cohort??cf,'--expect-cohort-digest',D,'--expect-count','3','--expect-database-uuid',UUID,'--receipt-file',o.receipt??path.join(tmp,'r-'+(n++)+'.json'),...(file?['--before-file',file]:[])];
 const b1=path.join(tmp,'collide-before.json');
 await refused(go(mk(b1,{receipt:b1}).concat(['--apply','--confirm',D]),harness()),'paths_not_distinct');assert.equal(fs.existsSync(b1),false);
 fs.writeFileSync(b1,'evidence');await refused(go(mk(b1,{receipt:b1}),harness()),'paths_not_distinct');assert.equal(fs.readFileSync(b1,'utf8'),'evidence');
 await refused(go(mk(null,{receipt:cf}),harness()),'paths_not_distinct'); // receipt == cohort
 const alias=path.join(tmp,'alias.json');fs.symlinkSync(b1,alias);
 await refused(go(mk(b1,{receipt:alias}).concat(['--apply','--confirm',D]),harness()),'paths_not_distinct');assert.equal(fs.readFileSync(b1,'utf8'),'evidence');
 const planted=path.join(tmp,'planted.json');fs.symlinkSync(path.join(tmp,'victim.json'),planted);
 await refused(go(mk(planted).concat(['--apply','--confirm',D]),harness()),'before_file_exists');assert.equal(fs.existsSync(path.join(tmp,'victim.json')),false);
 const bind=(patch)=>{const f=path.join(tmp,'bind-'+(n++)+'.json');fs.writeFileSync(f,JSON.stringify({cohortDigest:D,cohortCount:3,databaseId:UUID,databaseName:'iptv',before:{image:{}},...patch}));return f;};
 assert.equal((await go(mk(bind({}),{}).concat(['--reconcile']),harness({after:'applied'}))).state,'applied');
 for(const patch of [{cohortDigest:'0'.repeat(64)},{cohortCount:4},{databaseId:'1d1c7828-5d97-4feb-8f24-d02ceb5da86a'},{databaseName:'other'}])await refused(go(mk(bind(patch)).concat(['--reconcile']),harness()),'evidence_mismatch');
}
{ // reconcile is read-only against the saved before-image
 const before=path.join(tmp,'rec-before.json');fs.writeFileSync(before,JSON.stringify({cohortDigest:D,cohortCount:3,databaseId:UUID,databaseName:'iptv',before:{image:{}}}));
 for(const s of ['applied','unchanged','uncertain']){const hn=harness({after:s});const r=await go(args(['--reconcile','--before-file',before]),hn);assert.equal(r.state,s);assert.equal(hn.h.txns,0);}
}
fs.rmSync(tmp,{recursive:true});
console.log('events-per-tick-d1-retire: ok');
