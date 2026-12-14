// Local HTTP only. Observes sockets used by the W2 adapter. No Cloudflare.
import assert from 'node:assert/strict';
import http from 'node:http';
import {createW2Adapter,W2AdapterError} from '../scripts/film-search-w2-adapter.mjs';

const UUID='11111111-2222-4333-8444-555555555555';
const NAMES=['film_search_term','film_search_term_by_film','film_search_sort','film_search_sort_order'];
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function d1(){
 return JSON.stringify({success:true,result:[{success:true,results:NAMES.map(name=>({name})),meta:{rows_read:4,rows_written:0,duration:1}}]});
}

function listen({keepAliveTimeout=60_000,answer=true}={}){
 const ports=[];
 const bodies=[];
 const server=http.createServer((request,response)=>{
  ports.push(request.socket.remotePort);
  const chunks=[];
  request.on('data',chunk=>chunks.push(chunk));
  request.on('end',()=>{
   bodies.push(Buffer.concat(chunks).toString('utf8'));
   if(!answer)return;
   response.writeHead(200,{'content-type':'application/json'});
   response.end(d1());
  });
 });
 server.keepAliveTimeout=keepAliveTimeout;
 server.requestTimeout=0;
 return new Promise(resolve=>{
  server.listen(0,'127.0.0.1',()=>resolve({
   server,ports,bodies,
   origin:'http://127.0.0.1:'+server.address().port,
  }));
 });
}

function adapter(origin,{timeoutMs=1000}={}){
 return createW2Adapter({
  target:{accountId:'a'.repeat(32),apiToken:'local',endpoint:origin},
  databaseId:UUID,timeoutMs,fetchImpl:fetch,
 });
}

async function schemaSelect(w2){
 return w2.db.prepare('SELECT name FROM sqlite_master WHERE name IN (?,?,?,?)').bind(...NAMES).all();
}

const reuse=await listen();
const first=adapter(reuse.origin);
await schemaSelect(first);
await schemaSelect(first);
assert.equal(reuse.ports.length,2);
assert.equal(reuse.bodies.length,2);
assert.ok(reuse.bodies[1].includes('sqlite_master'));
for(const name of NAMES)assert.ok(reuse.bodies[1].includes(name));
reuse.server.closeAllConnections();
reuse.server.close();

const shared=await listen();
await schemaSelect(adapter(shared.origin));
await schemaSelect(adapter(shared.origin));
assert.equal(shared.ports.length,2);
shared.server.closeAllConnections();
shared.server.close();

const idle=await listen({keepAliveTimeout:50});
const paused=adapter(idle.origin,{timeoutMs:1000});
await schemaSelect(paused);
await sleep(200);
await schemaSelect(paused);
assert.equal(idle.ports.length,2);
idle.server.closeAllConnections();
idle.server.close();

const stuck=await listen({answer:false});
const hanging=adapter(stuck.origin,{timeoutMs:300});
const started=Date.now();
await assert.rejects(()=>schemaSelect(hanging),error=>error instanceof W2AdapterError&&error.code==='provider_network');
const elapsed=Date.now()-started;
assert.ok(elapsed<1000,'the unanswered request stops at the adapter timeout and is not retried');
assert.equal(stuck.ports.length,1);
stuck.server.closeAllConnections();
stuck.server.close();

console.log(JSON.stringify({
 immediateSecondSocketReused:reuse.ports[0]===reuse.ports[1],
 secondAdapterReused:shared.ports[0]===shared.ports[1],
 afterIdleReused:idle.ports[0]===idle.ports[1],
}));
console.log('ok film-search-w2-connection');
