// AIR-630: live set INSIDE the catalog read of a queue rebuild, and the synchronous boundaries of the queue encoding. The projection hook of `readCatalog` runs once per parsed row, so it is a sampling point inside otherwise synchronous code.
// Usage: node --expose-gc scripts/prediction-readcatalog-live-set.mjs natural|forced   (13,500 films, D1 prediction and auxiliary authority, `queue/reconcile`). MiB of heapUsed + external; `forced` runs gc() at each point.
// The harness's sqlite stand-in materializes the result rows itself, so the absolute numbers include it. Not a workerd measurement, not the batch_start path, not a published-generation fixture.
// The probe fails unless the reconcile answered 200, the stored queue is the expected population, and the catalog was read as whole passes from `discovery_admission`.
import assert from 'node:assert/strict';
import {flowWorld} from '../tests/prediction-d1-flow-lib.mjs';
import {sqliteSync} from '../tests/sqlite-session.mjs';
const FILMS=13500,EVERY=1500,BIG=100000;
const T=Date.now();
const rich=n=>({genres:['Drama','Crime','Thriller'],actors:Array.from({length:12},(_,i)=>'Actor Name '+n+' '+i),directors:['Director '+n],overview:'x'.repeat(600),shows:Array.from({length:6},(_,i)=>({start:T+(n%9-3)*36e5*(i+1),end:T+i*36e5+72e5,channel:'Channel '+i,channelId:'ch'+i,title:'Film title '+n,programmeId:'prog'+n+'_'+i}))});
const w=await flowWorld({films:FILMS,extra:rich,aux:'d1'});
const mode=process.argv[2];if(!['natural','forced'].includes(mode)||typeof gc!=='function')throw new Error('run with --expose-gc and natural|forced');const forced=mode==='forced';
const mib=()=>{if(forced)gc();const m=process.memoryUsage();return Math.round((m.heapUsed+m.external)/1048576);};
let k=0;const pts=[];const orig=w.ctx.queueFilmProjection;
w.ctx.queueFilmProjection=f=>{if(k++%EVERY===0)pts.push([k,mib()]);return orig(f);};
let catalogReads=0;const prev=w.hooks.query;w.hooks.query=text=>{if(/FROM discovery_admission WHERE state='current' ORDER BY film_id/.test(text))catalogReads++;if(prev)return prev(text);};
// Large JSON calls are the encoding's synchronous boundaries (plain stringify, parse of the plain document, encoded stringify, decode round trip). Recorded with the live set at entry and the text size at exit.
const events=[];const {parse,stringify}=JSON;
JSON.parse=function(text,...r){const big=typeof text==='string'&&text.length>BIG;const at=big?mib():0;const out=parse.call(this,text,...r);if(big)events.push({op:'parse',chars:text.length,mibAtEntry:at});return out;};
JSON.stringify=function(...a){const at=mib();const out=stringify.apply(this,a);if(typeof out==='string'&&out.length>BIG)events.push({op:'stringify',chars:out.length,bytes:Buffer.byteLength(out),mibAtEntry:at});return out;};
const log=console.log;console.log=()=>{};
gc();const base=mib();
const res=await w.api('queue/reconcile',{});
console.log=log;JSON.parse=parse;JSON.stringify=stringify;
assert.equal(res.status,200,'reconcile status '+res.status);
assert.ok(k>0&&k%FILMS===0,'projection calls '+k+' are whole catalog passes of '+FILMS);
assert.equal(catalogReads,k/FILMS,'one discovery_admission read per projected pass');
assert.ok(res.data.pendingCount>0&&res.data.pendingCount<=FILMS&&res.data.profileVersion,'a populated queue');
const stored=JSON.parse(sqliteSync(['-json','-bail',w.file],{input:"SELECT count(*) AS pieces, sum(length(chunk_text)) AS chars FROM prediction_queue;"}).stdout)[0];
assert.ok(stored.pieces>0&&stored.chars>0,'a stored queue');
const end=mib();
console.log(JSON.stringify({mode,base,projectionCalls:k,passes:k/FILMS,samples:pts,afterReconcile:end,pendingCount:res.data.pendingCount,storedQueueChars:stored.chars,storedPieces:stored.pieces,encodingBoundaries:events}));
