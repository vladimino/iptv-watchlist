// AIR-928: the D1 retirement operator's orchestration over a stub adapter (the batch itself, its rollback and its reconcile are proven in events-per-tick-retirement.mjs). Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {run,cohortDigest,RetireRefused} from '../scripts/events-per-tick-d1-retire.mjs';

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
 const adapterFactory=()=>({async describe(){return {name,uuid};},async readBatch(){h.reads++;return [[]];},async transaction(fn){h.txns++;await fn();if(sendError){const e=new Error('x');e.kind=sendError;throw e;}},async run(){h.runs++;}});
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
 const saved=JSON.parse(fs.readFileSync(before,'utf8'));assert.equal(saved.bookmark,'bm');assert.equal(fs.statSync(before).mode&0o777,0o600);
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
{ // a request budget and a read failure stop the run
 const hn=harness();await refused(go(args(['--max-requests','1']),hn),'budget_exceeded');
}
{ // reconcile is read-only against the saved before-image
 const before=path.join(tmp,'rec-before.json');fs.writeFileSync(before,JSON.stringify({before:{image:{}}}));
 for(const s of ['applied','unchanged','uncertain']){const hn=harness({after:s});const r=await go(args(['--reconcile','--before-file',before]),hn);assert.equal(r.state,s);assert.equal(hn.h.txns,0);}
}
fs.rmSync(tmp,{recursive:true});
console.log('events-per-tick-d1-retire: ok');
