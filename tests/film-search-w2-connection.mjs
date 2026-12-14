// Local HTTP only. Observes socket identity and close events for the W2 adapter. No Cloudflare.
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {Agent} from 'undici';
import {createW2Adapter,W2AdapterError} from '../scripts/film-search-w2-adapter.mjs';
import {openTraversalSession,traversalDbFromW2Adapter,createBudget} from '../scripts/film-search-r2-harness.mjs';

const UUID='11111111-2222-4333-8444-555555555555';
const NAMES=['film_search_term','film_search_term_by_film','film_search_sort','film_search_sort_order'];
const ACCOUNT='a'.repeat(32);

function d1(){
 return JSON.stringify({success:true,result:[{success:true,results:NAMES.map(name=>({name})),meta:{rows_read:4,rows_written:0,duration:1}}]});
}

function listen({answer=true}={}){
 const hits=[];
 const sockets=new Map();
 let seq=0;
 const server=http.createServer((request,response)=>{
  const socket=request.socket;
  if(socket._fx==null){
   socket._fx=++seq;
   const record={id:socket._fx,closed:false,socket};
   socket.on('close',()=>{record.closed=true;});
   sockets.set(record.id,record);
  }
  const record=sockets.get(socket._fx);
  hits.push({id:record.id,closed:record.closed});
  const chunks=[];
  request.on('data',chunk=>chunks.push(chunk));
  request.on('end',()=>{
   if(!answer)return;
   response.writeHead(200,{'content-type':'application/json'});
   response.end(d1());
  });
 });
 server.keepAliveTimeout=60_000;
 server.requestTimeout=0;
 server.unref();
 return new Promise(resolve=>{
  server.listen(0,'127.0.0.1',()=>resolve({
   server,hits,sockets,
   origin:'http://127.0.0.1:'+server.address().port,
  }));
 });
}

function pool(){
 return new Agent({connections:1,pipelining:1,keepAliveTimeout:60_000,keepAliveMaxTimeout:60_000,connect:{timeout:500}});
}

function bound(agent){
 return (url,init)=>fetch(url,{...init,dispatcher:agent});
}

function adapter(origin,fetchImpl,{timeoutMs=2000}={}){
 return createW2Adapter({
  target:{accountId:ACCOUNT,apiToken:'local',endpoint:origin},
  databaseId:UUID,timeoutMs,fetchImpl,
 });
}

function schemaSelect(w2){
 return w2.db.prepare('SELECT name FROM sqlite_master WHERE name IN (?,?,?,?)').bind(...NAMES).all();
}

function closeServer(fixture){
 for(const record of fixture.sockets.values())record.socket.destroy();
 fixture.server.closeAllConnections();
 return new Promise(resolve=>fixture.server.close(resolve));
}

function childSelect(origin){
 const adapterUrl=new URL('../scripts/film-search-w2-adapter.mjs',import.meta.url).href;
 const code=`
  import {createW2Adapter} from ${JSON.stringify(adapterUrl)};
  const w2=createW2Adapter({target:{accountId:${JSON.stringify(ACCOUNT)},apiToken:'local',endpoint:process.argv[1]},databaseId:${JSON.stringify(UUID)},timeoutMs:2000,fetchImpl:fetch});
  await w2.db.prepare('SELECT name FROM sqlite_master WHERE name IN (?,?,?,?)').bind(${NAMES.map(name=>JSON.stringify(name)).join(',')}).all();
 `;
 return new Promise((resolve,reject)=>{
 const child=spawn(process.execPath,['--input-type=module','-e',code,origin],{stdio:'ignore'});
 child.on('exit',code=>code===0?resolve():reject(new Error('child exited '+code)));
 });
}

const warm=await listen();
const shared=pool();
const separate=pool();
try{
 const w2=adapter(warm.origin,bound(shared));
 await schemaSelect(w2);
 await schemaSelect(w2);
 assert.equal(warm.hits.length,2);
 assert.equal(warm.hits[0].id,warm.hits[1].id,'a one-connection pool reuses the open socket');
 const first=warm.sockets.get(warm.hits[0].id);
 assert.equal(first.closed,false,'the reused socket has not closed');

 await schemaSelect(adapter(warm.origin,bound(separate)));
 assert.equal(warm.hits.length,3);
 assert.notEqual(warm.hits[2].id,first.id,'a second pool uses its own socket while the first stays open');
 assert.equal(first.closed,false);

 const beforeChild=warm.hits.length;
 await childSelect(warm.origin);
 assert.equal(warm.hits.length,beforeChild+1);
 assert.notEqual(warm.hits.at(-1).id,first.id,'a child process uses its own socket');
 assert.equal(first.closed,false);

 first.socket.end();
 await new Promise(resolve=>{
  if(first.closed)resolve();
  else first.socket.once('close',resolve);
 });
 assert.equal(first.closed,true,'the warm socket close was observed before the next request');
 await schemaSelect(w2);
 assert.notEqual(warm.hits.at(-1).id,first.id,'after the observed close the next request opens another socket');
}finally{
 await shared.destroy();
 await separate.destroy();
 await closeServer(warm);
}

const stuck=await listen({answer:false});
const stuckPool=pool();
try{
 let hung;
 const outcome=await Promise.race([
  schemaSelect(adapter(stuck.origin,bound(stuckPool),{timeoutMs:400})).then(()=>'answered',error=>error),
  new Promise(resolve=>{hung=setTimeout(()=>resolve('hung'),10_000);}),
 ]);
 clearTimeout(hung);
 assert.ok(outcome instanceof W2AdapterError&&outcome.code==='provider_network');
 assert.equal(stuck.hits.length,1,'the unanswered request is not sent again');
}finally{
 await stuckPool.destroy();
 await closeServer(stuck);
}

function gap(){
 return {pool:'undici_agent',readbackMark:process.hrtime.bigint(),deriveDoneMark:process.hrtime.bigint(),firstRequestMs:null,msReadbackToFirstRequest:null,firstRequestOrdinal:null};
}

const isolated=await listen();
const load=adapter(isolated.origin,fetch);
try{
 await schemaSelect(load);
 const session=openTraversalSession(load);
 const budget=createBudget();
 budget.preTraversal=gap();
 const db=traversalDbFromW2Adapter(session.adapter,budget);
 await db.prepare('SELECT name FROM sqlite_master WHERE name IN (?,?,?,?)').bind(...NAMES).all();
 assert.equal(isolated.hits.length,2);
 assert.notEqual(isolated.hits[0].id,isolated.hits[1].id,'openTraversalSession does not reuse the load socket');
 assert.equal(isolated.sockets.get(isolated.hits[0].id).closed,false);
 await session.close();
 await assert.rejects(()=>db.prepare('SELECT 1').bind().all());
 assert.equal(isolated.hits.length,2,'closing the session does not send another request');
}finally{
 await closeServer(isolated);
}

const isolatedStop=await listen({answer:false});
const stopLoad=adapter(isolatedStop.origin,fetch,{timeoutMs:400});
const stopSession=openTraversalSession(stopLoad);
try{
 const budget=createBudget();
 budget.preTraversal=gap();
 const db=traversalDbFromW2Adapter(stopSession.adapter,budget);
 let hung;
 const outcome=await Promise.race([
  db.prepare('SELECT 1').bind().all().then(()=>'answered',error=>error),
  new Promise(resolve=>{hung=setTimeout(()=>resolve('hung'),10_000);}),
 ]);
 clearTimeout(hung);
 assert.equal(outcome?.code,'stop');
 assert.equal(isolatedStop.hits.length,1);
}finally{
 await stopSession.close();
 closeServer(isolatedStop);
}

console.log('ok film-search-w2-connection');
