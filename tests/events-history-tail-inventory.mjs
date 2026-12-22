import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720: the read-only TAIL INVENTORY of the Events history import operator, offline (fake R2 list client). No provider, no credential, no D1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {TAIL_DEFAULT_DEADLINE_MS,TAIL_DEFAULT_PAGES,TAIL_HARD_DEADLINE_MS,TAIL_HARD_PAGES,TAIL_PREFIXES,createTailBudget,createTailDeadlineFetch,parseArgs,runEventsHistoryImportProduction,tailInventory} from '../scripts/events-history-import-production.mjs';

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
 assert.ok(TAIL_DEFAULT_PAGES<TAIL_HARD_PAGES&&TAIL_DEFAULT_DEADLINE_MS<TAIL_HARD_DEADLINE_MS,'defaults are lower than the hard ceilings');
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
// ---- adversarial baselines: every defect is tail_baseline_invalid even when the local digest is made to match ----
{
 const {createHash}=await import('node:crypto');
 const line=entry=>JSON.stringify(entry)+'\n';
 const digestOf=entries=>{const h=createHash('sha256');for(const e of entries)h.update(line(e));return h.digest('hex');};
 const honest=await tailInventory({client:client(corpus())});
 const make=mutate=>{const baseline=JSON.parse(JSON.stringify({command:'tail-inventory',summary:honest.summary,detail:honest.detail}));mutate(baseline.detail.prefixes);return baseline;};
 // re-seal: recompute count, bytes and digest so ONLY the structural defect remains
 const reseal=(item)=>{item.count=item.entries.length;item.bytes=item.entries.reduce((sum,e)=>sum+(Number.isSafeInteger(e?.[2])?e[2]:0),0);item.sha256=digestOf(item.entries);};
 const refuse=async(label,mutate,{seal=true}={})=>{
  const baseline=make(p=>{mutate(p);if(seal)for(const prefix of TAIL_PREFIXES)reseal(p[prefix]);});
  await stops(()=>tailInventory({client:client(corpus()),baseline}),'tail_baseline_invalid');
 };
 await refuse('duplicate key',p=>p[ITEMS].entries.splice(2,0,[...p[ITEMS].entries[1]]));
 await refuse('unordered',p=>p[ITEMS].entries.reverse());
 await refuse('out of prefix',p=>p[PUB].entries.push(['events/items/zzz.json','e',1]));
 await refuse('wrong tuple length',p=>p[ITEMS].entries[0].push('extra'));
 await refuse('object tuple',p=>{p[ITEMS].entries[0]={key:'x'};});
 await refuse('non-string etag',p=>{p[ITEMS].entries[0][1]=5;});
 await refuse('empty etag',p=>{p[ITEMS].entries[0][1]='';});
 await refuse('negative size',p=>{p[ITEMS].entries[0][2]=-1;});
 await refuse('fractional size',p=>{p[ITEMS].entries[0][2]=1.5;});
 await refuse('string size',p=>{p[ITEMS].entries[0][2]='10';});
 await refuse('oversized key',p=>{p[ITEMS].entries[0][0]=ITEMS+'x'.repeat(2000);});
 await refuse('complete not boolean true',p=>{p[ITEMS].complete='true';});
 await refuse('complete false',p=>{p[PUB].complete=false;});
 await refuse('pages zero',p=>{p[ITEMS].pages=0;});
 await refuse('pages not integer',p=>{p[ITEMS].pages='3';});
 await refuse('count mismatch',p=>{p[ITEMS].count=99;},{seal:false});
 await refuse('bytes mismatch',p=>{p[ITEMS].bytes=1;},{seal:false});
 await refuse('digest mismatch',p=>{p[ITEMS].sha256='0'.repeat(64);},{seal:false});
 await refuse('prefix field mismatch',p=>{p[ITEMS].prefix=PUB;});
 await refuse('extra prefix',p=>{p['events/other/']={...p[ITEMS],prefix:'events/other/'};},{seal:false});
 await refuse('missing prefix',p=>{delete p[PUB];},{seal:false});
 await refuse('entries not an array',p=>{p[ITEMS].entries={};},{seal:false});
 // a duplicate that the old Map-based comparison would have collapsed into ok
 const dup=make(p=>{p[ITEMS].entries.push([...p[ITEMS].entries[4]]);for(const prefix of TAIL_PREFIXES)reseal(p[prefix]);});
 await stops(()=>tailInventory({client:client(corpus()),baseline:dup}),'tail_baseline_invalid');
 // canonical encoding: a key or etag with the old tab/newline separators cannot collide with another tuple
 const a=await tailInventory({client:client({[ITEMS]:[{key:ITEMS+'a',etag:'b\tc',size:1}],[PUB]:[]})});
 const b=await tailInventory({client:client({[ITEMS]:[{key:ITEMS+'a\tb',etag:'c',size:1}],[PUB]:[]})});
 assert.notEqual(a.summary.prefixes[ITEMS].sha256,b.summary.prefixes[ITEMS].sha256,'the encoding is unambiguous');
}
// ---- the budget: a lowered total page cap and a real deadline, terminal incomplete refusal, no retry ----
{
 // 5 + 3 keys at 2 per page = 3 + 2 pages: a cap of 4 refuses, a cap of 5 passes and the page accounting is exact
 const c=client(corpus());
 await stops(()=>tailInventory({client:c,budget:createTailBudget({maxPages:4})}),'tail_listing_incomplete');
 assert.equal(c.calls.length,4,'no request after the cap and no retry');
 const ok=await tailInventory({client:client(corpus()),budget:createTailBudget({maxPages:5})});
 assert.equal(ok.summary.budget.pagesUsed,5);assert.equal(ok.summary.budget.maxPages,5);
 // the deadline: a fake clock that advances per request; the budget refuses the next page once expired
 let t=0;const slow={calls:0,async list(cursor,prefix){this.calls++;t+=400;return client(corpus()).list(cursor,prefix);}};
 await stops(()=>tailInventory({client:slow,budget:createTailBudget({maxPages:100,deadlineMs:1000,now:()=>t})}),'tail_listing_incomplete');
 assert.equal(slow.calls,3,'400+400+400 passes the 1000 ms deadline: no fourth request');
 // a request aborted by the clamped signal after the deadline is the same terminal refusal, not a generic network stop
 let u=0;const aborting={async list(){u=2000;throw Object.assign(new Error('aborted'),{reason:'network'});}};
 await stops(()=>tailInventory({client:aborting,budget:createTailBudget({deadlineMs:1000,now:()=>u})}),'tail_listing_incomplete');
 // the transport clamps every request to what is left of the budget and refuses after it
 let clock=0;const budget=createTailBudget({deadlineMs:1000,now:()=>clock});const asked=[];
 const real=AbortSignal.timeout;AbortSignal.timeout=ms=>{asked.push(ms);return real.call(AbortSignal,ms);};
 try{
  const f=createTailDeadlineFetch(async()=>new Response('x'),budget);
  await f('https://x/1',{});clock=900;await f('https://x/2',{});clock=1000;
  await stops(()=>f('https://x/3',{}),'tail_listing_incomplete');
  assert.deepEqual(asked,[1000,100],'the last request is clamped to the 100 ms that remain, never the 30 s default');
 }finally{AbortSignal.timeout=real;}
 // a final page of the SECOND prefix that returns (is processed) after the deadline is not accepted, even though every earlier check passed
 let late=0;const lateFinal={calls:0,async list(cursor,prefix){this.calls++;const page=await client(corpus()).list(cursor,prefix);if(prefix===PUB&&!page.truncated)late=5000;return page;}};
 await stops(()=>tailInventory({client:lateFinal,budget:createTailBudget({maxPages:100,deadlineMs:1000,now:()=>late})}),'tail_listing_incomplete');
 assert.equal(lateFinal.calls,5,'all five pages were fetched; the late last one is refused, not accepted');
 // digest/comparison spend the same budget: a complete listing whose acceptance check lands after the deadline is refused (the clock is read through a counter, so it flips AFTER the last page is accepted)
 let expiredChecks=0;const lastPageOk=createTailBudget({maxPages:100,deadlineMs:1000,now:()=>0});
 const pageChecks=5*2;lastPageOk.expired=()=>++expiredChecks>pageChecks;
 await stops(()=>tailInventory({client:client(corpus()),budget:lastPageOk}),'tail_listing_incomplete');
 assert.equal(expiredChecks,pageChecks+1,'the final acceptance check is the one that refused');
 // an aggregate byte sum beyond the safe integer range is refused, never emitted as a baseline the validator would reject
 const huge={async list(){return {objects:[{key:ITEMS+'a',etag:'e',size:Number.MAX_SAFE_INTEGER},{key:ITEMS+'b',etag:'e',size:Number.MAX_SAFE_INTEGER}],truncated:false,nextCursor:null};}};
 await stops(()=>tailInventory({client:huge}),'tail_listing_invalid');
 // CLI: lowerable with hard ceilings, distinct from the defaults
 assert.equal(parseArgs(['--tail-inventory','--out-file','x']).maxPages,TAIL_DEFAULT_PAGES);
 assert.equal(parseArgs(['--tail-inventory','--out-file','x','--max-pages','7','--tail-deadline-ms','2000']).tailDeadlineMs,2000);
 for(const bad of [['--max-pages','0'],['--max-pages',String(TAIL_HARD_PAGES+1)],['--tail-deadline-ms','0'],['--tail-deadline-ms',String(TAIL_HARD_DEADLINE_MS+1)],['--tail-deadline-ms','1.5']])assert.throws(()=>parseArgs(['--tail-inventory','--out-file','x',...bad]),()=>true,bad.join(' '));
 assert.throws(()=>parseArgs(['--parity','--tail-deadline-ms','5']),error=>error.reason==='usage');
}
// ---- the listing helper fails closed without an explicit boolean completeness flag ----
{
 await stops(()=>tailInventory({client:{async list(){return {objects:[],nextCursor:null};}}}),'tail_listing_invalid');
 await stops(()=>tailInventory({client:{async list(){return {objects:[],truncated:'false'};}}}),'tail_listing_invalid');
 await stops(()=>tailInventory({client:{async list(){return {objects:[],truncated:true,nextCursor:''};}}}),'tail_listing_incomplete');
}
// ---- production wiring: the real createReadOnlyClient strict parser, signing and transport behind runEventsHistoryImportProduction over a fake S3 endpoint ----
{
 const {PRODUCTION_ACCOUNT_ID}=await import('../scripts/published-epg-production.mjs');
 const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'SECRET-TOKEN-VALUE',R2_SNAPSHOT_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,R2_SNAPSHOT_ACCESS_KEY_ID:'AKID',R2_SNAPSHOT_SECRET_ACCESS_KEY:'SECRET-R2-VALUE'};
 const log={requests:[],writes:0,signals:[]};
 const s3=(data,{pageSize=2,slowMs=0,onRequest=null}={})=>async(url,init={})=>{
  const target=new URL(String(url));
  assert.ok(target.hostname.endsWith('.r2.cloudflarestorage.com'),'only R2: '+target.hostname);
  log.requests.push(init.method+' '+target.search);log.signals.push(init.signal);
  if(init.method!=='GET')log.writes++;
  if(onRequest)onRequest(log.requests.length);
  const prefix=target.searchParams.get('prefix')||'';const token=target.searchParams.get('continuation-token');
  const all=(data[prefix]||[]);const start=token?Number(token):0;const page=all.slice(start,start+pageSize);const more=start+pageSize<all.length;
  const xml='<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>iptv</Name><Prefix>'+prefix+'</Prefix><KeyCount>'+page.length+'</KeyCount><MaxKeys>1000</MaxKeys>'+(token?'<ContinuationToken>'+token+'</ContinuationToken>':'')+'<IsTruncated>'+more+'</IsTruncated>'+(more?'<NextContinuationToken>'+(start+pageSize)+'</NextContinuationToken>':'')+page.map(o=>'<Contents><Key>'+o.key+'</Key><LastModified>2026-12-16T08:00:00.000Z</LastModified><ETag>&quot;'+o.etag+'&quot;</ETag><Size>'+o.size+'</Size><StorageClass>STANDARD</StorageClass></Contents>').join('')+'</ListBucketResult>';
  return new Response(xml,{status:200});
 };
 const wireCorpus={[ITEMS]:corpus()[ITEMS],[PUB]:corpus()[PUB]};
 const baseFile=path.join(tmp,'wire-base.json');
 const cap=await runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',baseFile,'--max-pages','5'],env:ENV,fetchImpl:s3(wireCorpus),out:()=>{}});
 assert.equal(cap.prefixes[ITEMS].count,5);assert.equal(cap.budget.pagesUsed,5);assert.equal(log.writes,0,'GET only');
 assert.ok(log.signals.every(signal=>signal instanceof AbortSignal),'every request carries the clamped signal');
 const same=await runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',path.join(tmp,'wire-same.json'),'--baseline-file',baseFile],env:ENV,fetchImpl:s3(wireCorpus),out:()=>{}});
 assert.equal(same.ok,true);
 const leaked={[ITEMS]:wireCorpus[ITEMS],[PUB]:[...wireCorpus[PUB],obj(PUB,9,'p')]};
 const diff=await runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',path.join(tmp,'wire-diff.json'),'--baseline-file',baseFile],env:ENV,fetchImpl:s3(leaked),out:()=>{}});
 assert.equal(diff.ok,false);assert.equal(diff.comparedToBaseline.added[PUB],1);
 // a lowered cap through the CLI is a terminal refusal with NO output file, and the next page is never requested
 const before=log.requests.length;
 await assert.rejects(()=>runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',path.join(tmp,'wire-cap.json'),'--max-pages','2'],env:ENV,fetchImpl:s3(wireCorpus),out:()=>{}}),error=>error.reason==='tail_listing_incomplete');
 assert.equal(log.requests.length-before,2);assert.ok(!fs.existsSync(path.join(tmp,'wire-cap.json')),'no partial evidence file');
 // a lowered deadline through the CLI: a fake clock that jumps on the second request refuses the third
 let clock=0;const bef=log.requests.length;
 await assert.rejects(()=>runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',path.join(tmp,'wire-dl.json'),'--tail-deadline-ms','1000'],env:ENV,fetchImpl:s3(wireCorpus,{onRequest:n=>{if(n-bef===2)clock=5000;}}),tailNow:()=>clock,out:()=>{}}),error=>error.reason==='tail_listing_incomplete');
 assert.equal(log.requests.length-bef,2,'nothing is dispatched after the deadline');
 // CLI: the FINAL request (second prefix, last page) returns after the deadline: terminal incomplete, no evidence file, nothing dispatched after it
 let clockLate=0;const befLate=log.requests.length;
 await assert.rejects(()=>runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',path.join(tmp,'wire-late.json'),'--tail-deadline-ms','1000'],env:ENV,fetchImpl:s3(wireCorpus,{onRequest:n=>{if(n-befLate===5)clockLate=5000;}}),tailNow:()=>clockLate,out:()=>{}}),error=>error.reason==='tail_listing_incomplete');
 assert.equal(log.requests.length-befLate,5,'the final page was requested; none after it');assert.ok(!fs.existsSync(path.join(tmp,'wire-late.json')),'no successful evidence on expiry');
 // an oversized baseline file is refused before it is parsed
 const hugeFile=path.join(tmp,'huge.json');fs.writeFileSync(hugeFile,'{}');fs.truncateSync(hugeFile,257*1024*1024);
 await assert.rejects(()=>runEventsHistoryImportProduction({argv:['--tail-inventory','--out-file',path.join(tmp,'wire-huge.json'),'--baseline-file',hugeFile],env:ENV,fetchImpl:s3(wireCorpus),out:()=>{}}),error=>error.reason==='tail_baseline_invalid');
 fs.rmSync(hugeFile);
}
fs.rmSync(tmp,{recursive:true,force:true});
console.log('events history tail inventory ok');
