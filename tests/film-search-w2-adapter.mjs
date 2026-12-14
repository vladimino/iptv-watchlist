// AIR-878 S5b W2: the thin prepare/bind/batch wiring (scripts/film-search-w2-adapter.mjs) exercised
// OFFLINE against mocked D1 responses only — no network, no database. Covered: parameter rendering,
// first/all/run shapes, one provider request per batch with every statement proved, raw meta recorded
// (never defaulted), exportRead refusing missing meta or written rows, read-only instance refusing
// writes before sending, batch limits refused before sending, and exactly one attempt on failure.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createW2Adapter,W2AdapterError} from '../scripts/film-search-w2-adapter.mjs';

const target={accountId:'a'.repeat(32),apiToken:'test-token',endpoint:'https://api.cloudflare.com/client/v4'};
const UUID='3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';
const resp=(payload,status=200)=>({ok:status>=200&&status<300,status,json:async()=>payload});
function mockFetch(handler){
 const calls=[];
 const fetchImpl=async(url,opts)=>{
  calls.push({url,method:opts.method,body:opts.body?JSON.parse(opts.body):null});
  return handler(url,opts,calls.length);
 };
 return {fetchImpl,calls};
}
const one=(results,meta={rows_read:1,rows_written:0,duration:3})=>resp({success:true,result:[{success:true,results,meta}]});

// prepare/bind/first/all/run: rendered SQL, shapes, single attempts, recorded meta.
{
 const {fetchImpl,calls}=mockFetch(()=>one([{id:1}]));
 const w2=createW2Adapter({target,databaseId:UUID,fetchImpl});
 const row=await w2.db.prepare("SELECT * FROM t WHERE name=? AND n=? AND x=?").bind("o'clock",3,null).first();
 assert.deepEqual(row,{id:1});
 assert.equal(calls.length,1);
 assert.equal(calls[0].body.sql,"SELECT * FROM t WHERE name='o''clock' AND n=3 AND x=NULL");
 const all=await w2.db.prepare('SELECT id FROM t').bind().all();
 assert.deepEqual(all,{results:[{id:1}]});
 const ran=await w2.db.prepare('UPDATE t SET n=?').bind(4).run();
 assert.deepEqual(ran.meta,{rows_read:1,rows_written:0,duration:3});
 assert.equal(calls.length,3);
 assert.equal(w2.requests.length,3);
 assert.deepEqual(w2.requests[0].metas,[{rows_read:1,rows_written:0,duration:3}]);
 assert.equal(w2.requests[0].statements[0].binds,3);
}

// batch: ONE provider request carrying the whole atomic batch, every statement proved.
{
 const {fetchImpl,calls}=mockFetch(()=>resp({success:true,result:[
  {success:true,results:[],meta:{rows_read:0,rows_written:1,duration:2}},
  {success:true,results:[],meta:{rows_read:0,rows_written:1,duration:4}},
 ]}));
 const w2=createW2Adapter({target,databaseId:UUID,fetchImpl});
 const out=await w2.db.batch([w2.db.prepare('INSERT INTO t VALUES (?)').bind(1),w2.db.prepare('UPDATE t SET n=?').bind(2)]);
 assert.equal(out.length,2);
 assert.equal(calls.length,1,'one provider request for the whole batch');
 assert.ok(calls[0].url.endsWith('/query'),'batches post to the query endpoint, not a separate /batch route');
 assert.deepEqual(calls[0].body,{batch:[{sql:'INSERT INTO t VALUES (1)'},{sql:'UPDATE t SET n=2'}]});
 assert.equal(w2.requests.length,1);
 assert.equal(w2.requests[0].kind,'batch');
 assert.equal(w2.requests[0].metas.reduce((s,m)=>s+m.rows_written,0),2);
}
// batch refusal: thrown, exactly one attempt, recorded.
{
 const {fetchImpl,calls}=mockFetch(()=>resp({success:true,result:[
  {success:true,results:[],meta:{rows_read:0,rows_written:1,duration:1}},
  {success:false,error:'CHECK constraint failed'},
 ]}));
 const w2=createW2Adapter({target,databaseId:UUID,fetchImpl});
 await assert.rejects(()=>w2.db.batch([w2.db.prepare('INSERT INTO t VALUES (1)').bind(),w2.db.prepare('INSERT INTO t VALUES (2)').bind()]),e=>e instanceof W2AdapterError&&e.code==='batch_refused');
 assert.equal(calls.length,1,'a refused batch is not retried or split');
}
// limits refused BEFORE sending.
{
 const {fetchImpl,calls}=mockFetch(()=>one([]));
 const w2=createW2Adapter({target:{...target,maxBatchStatements:1},databaseId:UUID,fetchImpl});
 await assert.rejects(()=>w2.db.batch([w2.db.prepare('SELECT 1').bind(),w2.db.prepare('SELECT 2').bind()]),e=>e.code==='batch_too_large');
 assert.equal(calls.length,0);
}
// network failure: one attempt, typed error.
{
 const {fetchImpl,calls}=mockFetch(()=>{throw new Error('socket reset');});
 const w2=createW2Adapter({target,databaseId:UUID,fetchImpl});
 await assert.rejects(()=>w2.db.prepare('SELECT 1').bind().all(),e=>e instanceof W2AdapterError&&e.code==='provider_network');
 assert.equal(calls.length,1,'no automatic retry');
}
// read-only production instance: prepare itself is refused, writes refused, unapproved SQL never sent.
{
 const {fetchImpl,calls}=mockFetch(()=>one([{version:69}]));
 const w2=createW2Adapter({target,databaseId:UUID,fetchImpl,readOnly:true});
 assert.throws(()=>w2.db.prepare('SELECT 1'),e=>e instanceof W2AdapterError&&e.code==='read_only_instance');
 await assert.rejects(()=>w2.exportRead('DELETE FROM t'),/read-only SELECT/);
 await assert.rejects(()=>w2.exportRead('SELECT 1; SELECT 2'),/read-only SELECT/);
 await assert.rejects(()=>w2.exportRead("UPDATE t SET x='DELETE'"),/read-only SELECT/);
 assert.equal(calls.length,0,'zero provider requests for unapproved SQL');
 const out=await w2.exportRead('SELECT version FROM schema_contract WHERE id = 1');
 assert.deepEqual(out.rows,[{version:69}]);
 assert.deepEqual(out.meta,{rows_read:1,rows_written:0,duration:3});
 assert.equal(calls.length,1);
 assert.ok(calls[0].url.endsWith('/query'));
}
// Result-shape strictness: multiple results or a missing rows array refuse, never first-of-many.
{
 const multi=createW2Adapter({target,databaseId:UUID,readOnly:true,fetchImpl:mockFetch(()=>resp({success:true,result:[{success:true,results:[{a:1}],meta:{rows_read:1,rows_written:0,duration:1}},{success:true,results:[],meta:{rows_read:1,rows_written:0,duration:1}}]})).fetchImpl});
 await assert.rejects(()=>multi.exportRead('SELECT 1'),e=>e.code==='provider_shape');
 const noRows=createW2Adapter({target,databaseId:UUID,readOnly:true,fetchImpl:mockFetch(()=>resp({success:true,result:[{success:true,meta:{rows_read:1,rows_written:0,duration:1}}]})).fetchImpl});
 await assert.rejects(()=>noRows.exportRead('SELECT 1'),e=>e.code==='provider_shape');
 const negative=createW2Adapter({target,databaseId:UUID,readOnly:true,fetchImpl:mockFetch(()=>one([],{rows_read:1,rows_written:0,duration:-1})).fetchImpl});
 await assert.rejects(()=>negative.exportRead('SELECT 1'),e=>e.code==='export_meta_invalid');
}
// exportRead: missing meta is refused (never defaulted to zero); written rows are refused.
{
 const missing=createW2Adapter({target,databaseId:UUID,fetchImpl:mockFetch(()=>resp({success:true,result:[{success:true,results:[],meta:{rows_read:1,rows_written:0}}]})).fetchImpl,readOnly:true});
 await assert.rejects(()=>missing.exportRead('SELECT 1'),e=>e.code==='export_meta_invalid');
 const wrote=createW2Adapter({target,databaseId:UUID,fetchImpl:mockFetch(()=>one([],{rows_read:1,rows_written:2,duration:1})).fetchImpl,readOnly:true});
 await assert.rejects(()=>wrote.exportRead('SELECT 1'),e=>e.code==='export_wrote_rows');
}
// describe: identity readback shape.
{
 const {fetchImpl}=mockFetch(()=>resp({success:true,result:{uuid:UUID,name:'iptv'}}));
 const w2=createW2Adapter({target,databaseId:UUID,fetchImpl});
 assert.deepEqual(await w2.describe(),{uuid:UUID,name:'iptv'});
}
// Dormancy: operator module only — never bundled, never imported by the Worker entry.
{
 const text=fs.readFileSync(path.join('scripts','film-search-w2-adapter.mjs'),'utf8');
 assert.ok(!fs.readFileSync('build.mjs','utf8').includes('film-search-w2-adapter'),'not bundled');
 assert.ok(!fs.readFileSync('src/worker.js','utf8').includes('film-search-w2-adapter'),'Worker entry does not name it');
 assert.ok(!text.includes('d1-migration-window-production'),'does not route through the production-pinned operator');
}
{
 const sql="SELECT '?' AS q";
 const {fetchImpl,calls}=mockFetch(()=>one([{q:'?'}]));
 const w2=createW2Adapter({target,databaseId:UUID,fetchImpl});
 await w2.rawBatch([sql]);
 assert.equal(calls[0].body.batch[0].sql,sql);
 await assert.rejects(()=>createW2Adapter({target,databaseId:UUID,fetchImpl,readOnly:true}).rawBatch([sql]),e=>e.code==='read_only_instance');
}
{
 const seen=[];
 const fetchImpl=async(url,opts)=>{
  seen.push(opts.dispatcher??null);
  return one([{ok:1}]);
 };
 const w2=createW2Adapter({target,databaseId:UUID,fetchImpl});
 const marker={pool:'traversal'};
 const session=w2.bindFetch(init=>({...init,dispatcher:marker}));
 await w2.db.prepare('SELECT 1').bind().all();
 await session.db.prepare('SELECT 1').bind().all();
 assert.equal(seen[0],null);
 assert.equal(seen[1],marker);
 assert.equal(session.requests,w2.requests);
 assert.equal(w2.requests.length,2);
}
console.log('ok film-search-w2-adapter');
