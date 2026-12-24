// AIR-1059 / ADR 0034 amendment point 6: after the archive cutover the snapshot fence follows the D1 head revision. Fake S3 bucket and a stubbed D1 HTTP API only.
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fakeBucket,envFor} from './r2-fake-bucket-lib.mjs';
import {NoGo,STATUS_CONSISTENT,exportProductionSnapshot,readCredentials} from '../scripts/r2-snapshot-export.mjs';
import {archiveHeadReader} from '../scripts/r2-snapshot-export-archive-head.mjs';

const POINTER='epg/discovery-archive/v1/current.json',directories=[];
const temporary=async()=>{const directory=await mkdtemp(path.join(os.tmpdir(),'iptv-r2-head-'));directories.push(directory);return directory;};
async function run(pointer,heads){
 const bucket=fakeBucket({'sync.json':'{}',[POINTER]:JSON.stringify({manifestId:pointer})},{pageSize:10});const endpoint=await bucket.start();
 let reads=0;const readArchiveHead=heads?async()=>heads[reads++]:null;
 try{return {result:await exportProductionSnapshot({directory:await temporary(),credentials:readCredentials(envFor(endpoint)),sleep:async()=>{},readArchiveHead}),reads};}
 catch(error){if(!(error instanceof NoGo))throw error;return {reasons:error.reasons,reads};}
 finally{await bucket.stop();}
}
const d1=revision=>({state:'d1',manifestId:'m'+revision,revision});
try{
 // Before the cutover nothing changes: no head is needed, and a head in `r2` passes.
 {const {result}=await run('m1',null);assert.equal(result.status,STATUS_CONSISTENT);assert.equal(result.fence.archiveHead,undefined);}
 {const r2={state:'r2',manifestId:null,revision:0};assert.equal((await run('m1',[r2,r2])).result.status,STATUS_CONSISTENT);}
 assert.deepEqual((await run('retired-d1-head',null)).reasons,['archive_head_unverified']);
 {const {result,reads}=await run('retired-d1-head',[d1(3),d1(3)]);assert.equal(result.status,STATUS_CONSISTENT);assert.equal(reads,2);assert.deepEqual(result.fence.archiveHead,{opening:d1(3),closing:d1(3)});}
 assert.deepEqual((await run('retired-d1-head',[d1(3),d1(4)])).reasons,['archive_head_changed']);
 {const held={state:'held',manifestId:'m1',revision:0};assert.deepEqual((await run('retired-d1-head',[held,held])).reasons,['archive_head_not_owned']);}
 assert.deepEqual((await run('m1',[d1(3),d1(3)])).reasons,['archive_head_not_owned']);
}finally{for(const directory of directories)await rm(directory,{recursive:true,force:true});}

// The reader sends one fixed SELECT and fails closed.
{
 assert.throws(()=>archiveHeadReader({}),error=>error.kind==='configuration');
 const env={D1_BACKFILL_ACCOUNT_ID:'a'.repeat(32),D1_BACKFILL_API_TOKEN:'token',D1_DATABASE_ID:'00000000-0000-4000-8000-000000000000'},sent=[];
 const answer=body=>async(url,init)=>{sent.push(JSON.parse(init.body));return new Response(JSON.stringify(body),{status:200});};
 const ok={success:true,result:[{success:true,results:[{state:'d1',manifestId:'m2',revision:2}],meta:{}}]};
 assert.deepEqual(await archiveHeadReader(env,{fetchImpl:answer(ok)})(),{state:'d1',manifestId:'m2',revision:2});
 assert.equal(sent.length,1);assert.match(sent[0].sql,/^SELECT archive_head_state/);
 await assert.rejects(archiveHeadReader(env,{fetchImpl:answer({success:false,errors:[{message:'no'}]})})(),error=>error.kind==='network'||error.kind==='integrity');
}
console.log('r2 snapshot export archive head: ok');
