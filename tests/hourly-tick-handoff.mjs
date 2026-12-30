// ADR 0331: the `8 * * * *` cron hands its firing to the placed `fetch` handler of the same Worker; nothing outside the binding can start it.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';

// The Worker is built here: a test shard starts without dist/, and no other file is sure to have built it first.
execFileSync(process.execPath,['build.mjs'],{stdio:'pipe'});
const {default:worker}=await import('../dist/server/index.js');

const run=async(cron,env)=>{const pending=[];await worker.scheduled({cron,scheduledTime:Date.parse('2026-12-30T17:08:00Z')},env,{waitUntil:p=>pending.push(p)});for(let i=0;i<pending.length;i++)await pending[i].catch(()=>{});};
// An env that records every binding the code asks for.
const watched=extra=>{const asked=new Set();return {asked,env:new Proxy(extra,{get:(target,key)=>{if(typeof key==='string')asked.add(key);return target[key];}})};};
const lines=[];const log=console.log;console.log=line=>lines.push(String(line));
const handoffs=()=>lines.map(line=>{try{return JSON.parse(line);}catch{return {};}}).filter(line=>line.event==='hourly_tick_handoff');
try{
 // The hourly cron makes one call through the binding and does none of the work itself.
 const calls=[];
 const hourly=watched({SELF:{fetch:async(url,init)=>{calls.push({url,init});return new Response(null,{status:204});}}});
 await run('8 * * * *',hourly.env);
 assert.equal(calls.length,1);assert.deepEqual([...hourly.asked],['SELF']);
 assert.equal(handoffs().at(-1).outcome,'done');
 // A refused or broken handoff is logged and the tick is not repeated in the cron.
 for(const fetchImpl of [async()=>new Response(null,{status:500}),async()=>{throw new Error('unreachable');}]){
  const broken=watched({SELF:{fetch:fetchImpl}});await run('8 * * * *',broken.env);
  assert.deepEqual([...broken.asked],['SELF']);assert.equal(handoffs().at(-1).outcome,'failed');
 }
 // The other crons run where they start.
 for(const cron of ['1-59/2 * * * *','30 * * * *','11-59/15 * * * *']){const other=[];await run(cron,{SELF:{fetch:async()=>{other.push(1);return new Response(null,{status:204});}}});assert.equal(other.length,0,cron);}
 // The placed side runs the tick and answers only after its background work has finished.
 let release,answered=false,reads=0;const gate=new Promise(resolve=>{release=resolve;});
 const placed={BUCKET:{get:async()=>{reads++;await gate;return null;},head:async()=>null,list:async()=>({objects:[]}),put:async()=>null}};
 const pending=[];
 const inner=worker.fetch(new Request(calls[0].url,calls[0].init),placed,{waitUntil:p=>pending.push(p)}).then(response=>{answered=true;return response;});
 await new Promise(resolve=>setTimeout(resolve,50));
 assert.ok(reads>0,'the tick started');assert.equal(answered,false,'the answer waits for the tick');
 release();
 assert.equal((await inner).status,204);
 // The work is also registered with the runtime, and none of it is still running at the answer.
 const open={};assert.ok(pending.length>0);
 assert.deepEqual(await Promise.all(pending.map(p=>Promise.race([p.then(()=>'done',()=>'done'),new Promise(resolve=>setImmediate(()=>resolve(open)))]))),pending.map(()=>'done'),'nothing is left to the 30-second tail of a fetch handler');
 // A body that is not the hourly firing starts nothing.
 const idle=watched({});
 for(const init of [{method:'GET'},{method:'POST',body:'{}'},{method:'POST',body:'no'},{method:'POST',body:JSON.stringify({cron:'30 * * * *',scheduledTime:1})}])assert.equal((await worker.fetch(new Request(calls[0].url,init),idle.env,{waitUntil(){}})).status,404);
 assert.deepEqual([...idle.asked],[]);
 // The same path on a public host is an ordinary request and never starts the tick.
 let started=false;
 await worker.fetch(new Request('https://iptv.vladimino.workers.dev/scheduled',{method:'POST',body:calls[0].init.body}),{BUCKET:{get:async()=>{started=true;return null;},head:async()=>null,list:async()=>({objects:[]})}},{waitUntil(){}}).catch(()=>{});
 assert.equal(started,false);
}finally{console.log=log;}
console.log('Hourly tick handoff (ADR 0331): one call through the binding, waits for the work, unreachable from a public host — passed');
