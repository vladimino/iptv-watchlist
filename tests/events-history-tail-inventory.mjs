// AIR-720: the read-only TAIL INVENTORY of the Events history import operator, offline (fake R2 list client). No provider, no credential, no D1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {TAIL_MAX_PAGES,TAIL_PREFIXES,parseArgs,runEventsHistoryImportProduction,tailInventory} from '../scripts/events-history-import-production.mjs';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'air720-tail-'));
const [ITEMS,PUB]=TAIL_PREFIXES;
const obj=(prefix,n,etag='e',size=10)=>({key:prefix+String(n).padStart(6,'0')+'.json',etag:etag+n,size});
// a fake client over a mutable corpus: pages of `pageSize`, cursor = index; `mutate` hooks emulate faults
function client(corpus,{pageSize=2,badCursor=false,truncateForever=false,unordered=false,outside=false,throwList=null}={}){
 const calls=[];
 return {calls,async list(cursor,prefix){
  calls.push([cursor,prefix]);
  if(throwList)throw throwList;
  const all=(corpus[prefix]||[]).slice();
  if(unordered)all.reverse();
  const start=cursor?Number(cursor):0;
  const objects=all.slice(start,start+pageSize);
  if(outside&&start===0)objects.push({key:'other/x.json',etag:'z',size:1});
  const next=start+pageSize;
  const truncated=truncateForever||next<all.length;
  return {objects,truncated,nextCursor:truncated?(badCursor||truncateForever?String(start):String(next)):null};
 }};
}
const corpus=()=>({[ITEMS]:[1,2,3,4,5].map(n=>obj(ITEMS,n)),[PUB]:[1,2,3].map(n=>obj(PUB,n,'p'))});
const stops=async(fn,reason)=>assert.rejects(fn,error=>error.reason===reason,reason);

// capture: complete, both prefixes, paged, deterministic digest, no body reads
{
 const c=client(corpus());
 const out=await tailInventory({client:c,now:()=>new Date('2026-12-16T09:00:00.000Z')});
 assert.equal(out.summary.prefixes[ITEMS].count,5);assert.equal(out.summary.prefixes[PUB].count,3);
 assert.equal(out.summary.prefixes[ITEMS].pages,3);assert.equal(out.summary.prefixes[ITEMS].bytes,50);
 assert.equal(out.summary.ok,undefined,'a capture states no verdict');
 assert.deepEqual(out.detail.prefixes[ITEMS].entries[0],[ITEMS+'000001.json','e1',10]);
 assert.deepEqual([...new Set(c.calls.map(call=>call[1]))],[ITEMS,PUB]);
 const again=await tailInventory({client:client(corpus())});
 assert.equal(again.summary.prefixes[ITEMS].sha256,out.summary.prefixes[ITEMS].sha256,'deterministic');
 // empty prefix is complete with zero keys
 const empty=await tailInventory({client:client({[ITEMS]:[],[PUB]:[]})});
 assert.equal(empty.summary.prefixes[PUB].count,0);
}
// compare: identical corpus is ok; added / removed / changed on EITHER prefix (events/pub included) are all reported and fail
{
 const base=await tailInventory({client:client(corpus())});
 const wrap={command:'tail-inventory',summary:base.summary,detail:base.detail};
 const same=await tailInventory({client:client(corpus()),baseline:wrap});
 assert.equal(same.summary.ok,true);
 const added=corpus();added[PUB].push(obj(PUB,9,'p'));
 const a=await tailInventory({client:client(added),baseline:wrap});
 assert.equal(a.summary.ok,false);assert.equal(a.summary.comparedToBaseline.added[PUB],1);assert.deepEqual(a.detail.differences[PUB].added,[PUB+'000009.json']);
 const removed=corpus();removed[ITEMS].splice(1,1);
 const r=await tailInventory({client:client(removed),baseline:wrap});assert.equal(r.summary.ok,false);assert.equal(r.summary.comparedToBaseline.removed[ITEMS],1);
 const changed=corpus();changed[ITEMS][0]={...changed[ITEMS][0],etag:'other'};changed[PUB][2]={...changed[PUB][2],size:99};
 const ch=await tailInventory({client:client(changed),baseline:wrap});
 assert.equal(ch.summary.ok,false);assert.equal(ch.summary.comparedToBaseline.changed[ITEMS],1);assert.equal(ch.summary.comparedToBaseline.changed[PUB],1);
 // a tampered, incomplete or differently shaped baseline is refused, never trusted
 const tampered=JSON.parse(JSON.stringify(wrap));tampered.detail.prefixes[ITEMS].entries.pop();
 await stops(()=>tailInventory({client:client(corpus()),baseline:tampered}),'tail_baseline_invalid');
 const lying=JSON.parse(JSON.stringify(wrap));lying.detail.prefixes[PUB].sha256='0'.repeat(64);
 await stops(()=>tailInventory({client:client(corpus()),baseline:lying}),'tail_baseline_invalid');
 const half=JSON.parse(JSON.stringify(wrap));delete half.detail.prefixes[PUB];
 await stops(()=>tailInventory({client:client(corpus()),baseline:half}),'tail_baseline_invalid');
 await stops(()=>tailInventory({client:client(corpus()),baseline:{command:'status',detail:{}}}),'tail_baseline_invalid');
 await stops(()=>tailInventory({client:client(corpus()),baseline:{command:'tail-inventory',summary:{},detail:{...wrap.detail,differences:{}}}}),'tail_baseline_invalid','a compared result is not a baseline');
}
// completeness is explicit: every defect is a stop, never a partial inventory
{
 await assert.rejects(()=>tailInventory({client:client(corpus(),{badCursor:true})}),error=>['tail_listing_incomplete','tail_listing_order'].includes(error.reason),'a cursor that does not advance repeats keys or the cursor: either way a stop');
 await assert.rejects(()=>tailInventory({client:client(corpus(),{truncateForever:true,pageSize:1})}),error=>['tail_listing_incomplete','tail_listing_order'].includes(error.reason));
 // a listing that keeps returning NEW keys with new cursors forever hits the page cap
 let n=0;await stops(()=>tailInventory({client:{async list(cursor,prefix){n++;return {objects:[{key:prefix+String(n).padStart(8,'0'),etag:'e',size:1}],truncated:true,nextCursor:'c'+n};}}}),'tail_listing_incomplete');
 await stops(()=>tailInventory({client:client(corpus(),{unordered:true})}),'tail_listing_order');
 await stops(()=>tailInventory({client:client(corpus(),{outside:true})}),'tail_listing_invalid');
 await stops(()=>tailInventory({client:{list:async()=>null}}),'tail_listing_invalid');
 await assert.rejects(()=>tailInventory({client:client(corpus(),{throwList:Object.assign(new Error('x'),{reason:'network'})})}),error=>error.reason==='network');
 await stops(()=>tailInventory({client:null}),'tail_inventory_wiring');
 assert.ok(TAIL_MAX_PAGES>=1000);
}
// CLI: out-file required, baseline only for this command, private exclusive files, stdout aggregates only, no D1 binding needed
{
 assert.throws(()=>parseArgs(['--tail-inventory']),error=>error.reason==='out_file_required');
 assert.equal(parseArgs(['--tail-inventory','--out-file','x','--baseline-file','b']).baselineFile,'b');
 assert.throws(()=>parseArgs(['--parity','--baseline-file','b']),error=>error.reason==='usage');
 const baseFile=path.join(tmp,'baseline.json');let printed='';
 const s1=await runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',baseFile],source:client(corpus()),out:t=>{printed+=t;}});
 assert.equal(s1.prefixes[ITEMS].count,5);assert.equal(fs.statSync(baseFile).mode&0o777,0o600);
 assert.ok(!printed.includes('000001.json'),'stdout never lists keys');
 const afterFile=path.join(tmp,'after.json');printed='';
 const s2=await runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',afterFile,'--baseline-file',baseFile],source:client(corpus()),out:t=>{printed+=t;}});
 assert.equal(s2.ok,true);assert.ok(JSON.parse(printed).ok);
 await assert.rejects(()=>runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',baseFile],source:client(corpus()),out:()=>{}}),()=>true,'never overwritten');
 const leak=corpus();leak[PUB].push(obj(PUB,7,'p'));
 const bad=await runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',path.join(tmp,'leak.json'),'--baseline-file',baseFile],source:client(leak),out:()=>{}});
 assert.equal(bad.ok,false);
}
fs.rmSync(tmp,{recursive:true,force:true});
console.log('events history tail inventory ok');
