import {installRawViewProjection} from './letterboxd-view-double.mjs';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,webcrypto} from 'node:crypto';
import fs from 'node:fs';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {crc32} from '../src/letterboxd-zip.js';
import {writeD1Input} from './view-index-d1-input.mjs';// AIR-558
import {DEFAULT_CHUNK_SIZE,LEGACY_CHUNK_SIZE,MAX_CHUNK_SIZE,loadVerifiedPlan,plan} from '../scripts/letterboxd-baseline-import.mjs';

// Chunking of the baseline import: bounded plan chunk sizes, the legacy 200-film plans, client-side network failures and
// resume from the Worker's intents. Invented films only, an in-memory bucket and the Worker module in a context of its own.
const sha256=value=>createHash('sha256').update(value).digest('hex');
function zip(files){
 const locals=[],centrals=[];let offset=0;
 for(const [name,text] of Object.entries(files)){
  const data=Buffer.from(text),nameBytes=Buffer.from(name),crc=crc32(data);
  const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);local.writeUInt32LE(crc,14);local.writeUInt32LE(data.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(nameBytes.length,26);
  const central=Buffer.alloc(46);central.writeUInt32LE(0x02014b50,0);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt32LE(crc,16);central.writeUInt32LE(data.length,20);central.writeUInt32LE(data.length,24);central.writeUInt16LE(nameBytes.length,28);central.writeUInt32LE(offset,42);
  locals.push(local,nameBytes,data);centrals.push(central,nameBytes);offset+=30+nameBytes.length+data.length;
 }
 const directory=Buffer.concat(centrals),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(Object.keys(files).length,8);end.writeUInt16LE(Object.keys(files).length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...locals,directory,end]);
}
// A CAS bucket whose puts can be made to fail while a predicate holds (a Worker cut off mid-chunk).
function bucket(){
 const records=new Map(),etags=new Map();let revision=0,puts=0,fail=null;
 return {records,get puts(){return puts;},failWhile(predicate){fail=predicate;},
  async get(key){return records.has(key)?{etag:etags.get(key),json:async()=>structuredClone(records.get(key))}:null;},
  async put(key,value,options={}){if(fail&&fail(key))throw new Error('injected failure');const c=options.onlyIf||{};if(c.etagDoesNotMatch==='*'&&records.has(key)||c.etagMatches&&c.etagMatches!==etags.get(key))return null;records.set(key,JSON.parse(value));etags.set(key,String(++revision));puts++;return {etag:etags.get(key)};}};
}
const ctx=vm.createContext({crypto:webcrypto,TextEncoder,console,Date,JSON,Map,Set,Response,Request,URL});
const F=vm.runInContext(fs.readFileSync('src/letterboxd-facts.js','utf8')+';LetterboxdFacts',ctx);installRawViewProjection(ctx); // AIR-558
const handle=(env,url,init)=>F.handleBaselineRequest(new Request(url,init),env,new URL(url).pathname);
const workerFetch=(env,seen=[])=>async(url,init)=>{const body=JSON.parse(init.body);seen.push(body.chunk);const response=await handle(env,url,init);return {ok:response.ok,status:response.status,json:()=>response.json()};};
const gates=b=>({BUCKET:b});
const endpoint='https://site.example',now=Date.parse('2026-10-27T00:00:00Z');

const scratch=await mkdtemp(path.join(os.tmpdir(),'iptv-lb-chunks-'));
try{
 // n invented films, all watched, every third rated and every fourth on the watchlist; ids equal codes and the stored title
 // and year corroborate them, so every film is accepted. A snapshot storing fewer films (stored < n) accepts fewer.
 const lid=i=>'F'+String(i).padStart(4,'0');
 async function fixture(n,stored=n){
  const dir=path.join(scratch,'fixture-'+n+'-'+stored);await mkdir(path.join(dir,'snapshot','objects'),{recursive:true});
  const csv=(header,rows)=>header+'\n'+rows.map(row=>row.join(',')).join('\n')+'\n',films=Array.from({length:n},(_,i)=>i);
  const files={
   'watched.csv':csv('Date,Name,Year,Letterboxd URI',films.map(i=>['2024-05-01','Invented Film '+i,'2000','https://boxd.it/'+lid(i)])),
   'ratings.csv':csv('Date,Name,Year,Letterboxd URI,Rating',films.filter(i=>i%3===0).map(i=>['2024-05-02','Invented Film '+i,'2000','https://boxd.it/'+lid(i),String(1+i%5)])),
   'watchlist.csv':csv('Date,Name,Year,Letterboxd URI',films.filter(i=>i%4===0).map(i=>['2024-01-01','Invented Film '+i,'2000','https://boxd.it/'+lid(i)])),
   'diary.csv':csv('Date,Name,Year,Letterboxd URI,Rating,Watched Date',[]),
  };
  const zipPath=path.join(dir,'letterboxd-demo-user-2026-10-26-13-48-utc.zip');await writeFile(zipPath,zip(files));
  const watchlist={films:films.slice(0,stored).map(i=>({id:lid(i),title:'Invented Film '+i,original:'Invented Film '+i,year:2000}))},bytes=Buffer.from(JSON.stringify(watchlist)),file='objects/'+sha256(Buffer.from('watchlist.json'))+'.bin';
  await writeFile(path.join(dir,'snapshot',file),bytes);
  await writeFile(path.join(dir,'snapshot','manifest.json'),JSON.stringify({schemaVersion:1,source:{kind:'cloudflare-r2-s3',bucket:'iptv',readOnly:true},status:'consistent_fenced',noGoReasons:[],fence:{ok:true,keys:[]},changes:[],baselineIdentity:{programmeRunId:'run-test'},objects:[{key:'watchlist.json',file,size:bytes.length,sha256:sha256(bytes)}]}));
  const viewIndexFile=await writeD1Input(path.join(dir,'d1-input'),{});// AIR-558: the snapshot holds no raw view-index; the D1 input is the empty index
  return {zip:zipPath,snapshot:path.join(dir,'snapshot'),viewIndexFile};
 }
 const out=name=>path.join(scratch,'out-'+name);
 const chunkSizes=async output=>(await loadVerifiedPlan({zip:fx.zip,output,now})).chunks.map(items=>items.length);
 let fx;

 // Chunk size: the default and the bound; the remote steps take the size from origin.json only.
 assert.ok(DEFAULT_CHUNK_SIZE<=MAX_CHUNK_SIZE&&MAX_CHUNK_SIZE<LEGACY_CHUNK_SIZE);
 fx=await fixture(7);
 for(const bad of [0,MAX_CHUNK_SIZE+1,LEGACY_CHUNK_SIZE,1.5,'3'])await assert.rejects(plan({...fx,output:out('bad'),chunkSize:bad,now}),/--chunk-size must be an integer 1\.\.100/);
 assert.equal(fs.existsSync(out('bad')),false,'a refused plan writes nothing');
 const cli=args=>spawnSync(process.execPath,['scripts/letterboxd-baseline-import.mjs',...args],{encoding:'utf8'});
 let run=cli(['commit','--zip',fx.zip,'--output',out('cli'),'--endpoint',endpoint,'--chunk-size','10']);
 assert.equal(run.status,2);assert.match(run.stderr,/retired/);
 run=cli(['plan','--zip',fx.zip,'--snapshot',fx.snapshot,'--view-index-d1',fx.viewIndexFile,'--output',out('cli'),'--chunk-size','101']);
 assert.equal(run.status,2);assert.match(run.stderr,/1\.\.100/);
 run=cli(['plan','--zip',fx.zip,'--snapshot',fx.snapshot,'--view-index-d1',fx.viewIndexFile,'--output',out('cli'),'--chunk-size','3']);
 assert.equal(run.status,0,run.stderr);assert.equal(JSON.parse(run.stdout).chunkSize,3);assert.equal(JSON.parse(run.stdout).planned.chunks,3);

 // Boundaries: N = k·size, k·size − 1 and k·size + 1 films; order and identity of the films survive chunking.
 for(const [n,expected] of [[6,[3,3]],[5,[3,2]],[7,[3,3,1]]]){
  fx=await fixture(n);const output=out('boundary-'+n);
  const report=await plan({...fx,output,chunkSize:3,now});assert.equal(report.planned.chunks,expected.length);assert.equal(report.chunkSize,3);
  const origin=JSON.parse(fs.readFileSync(path.join(output,'origin.json'),'utf8'));assert.deepEqual([origin.schemaVersion,origin.chunkSize,origin.chunks],[2,3,expected.length]);
  assert.deepEqual(await chunkSizes(output),expected,'chunk sizes for '+n);
  assert.deepEqual((await loadVerifiedPlan({zip:fx.zip,output,now})).chunks.flat().map(item=>item.lid),Array.from({length:n},(_,i)=>lid(i)),'one sorted order across chunks');
 }
 // The default size: 2·50 and 2·50 + 1 films.
 for(const [n,expected] of [[100,[50,50]],[101,[50,50,1]]]){fx=await fixture(n);await plan({...fx,output:out('default-'+n),now});assert.deepEqual(await chunkSizes(out('default-'+n)),expected);}
 // A plan is deterministic: the same archive, snapshot and size give the same files in two new empty directories.
 fx=await fixture(7);
 await plan({...fx,output:out('again-1'),chunkSize:3,now});await plan({...fx,output:out('again-2'),chunkSize:3,now});
 for(const name of ['origin.json','plan.jsonl','report.json'])assert.equal(fs.readFileSync(path.join(out('again-2'),name),'utf8'),fs.readFileSync(path.join(out('again-1'),name),'utf8'),name);
 // A directory holds one plan for good: no re-plan over it, whatever the archive, size or snapshot, and whatever it holds.
 {
  const output=out('occupied');await plan({...fx,output,chunkSize:3,now});
  await writeFile(path.join(output,'commit.json'),'{}\n');await writeFile(path.join(output,'validate.json'),'{}\n');
  const names=['origin.json','plan.jsonl','report.json','commit.json','validate.json'],before=Object.fromEntries(names.map(name=>[name,fs.readFileSync(path.join(output,name),'utf8')]));
  const fewer=await fixture(7,5);// the same archive bytes, a snapshot that accepts five films
  assert.equal(sha256(fs.readFileSync(fewer.zip)),sha256(fs.readFileSync(fx.zip)));
  for(const attempt of [{...fewer,chunkSize:3},{...fx,chunkSize:3},{...fx,chunkSize:4},{...(await fixture(6)),chunkSize:3}])
   await assert.rejects(plan({...attempt,output,now}),/already holds a plan or its results \(origin\.json\)/);
  for(const name of names)assert.equal(fs.readFileSync(path.join(output,name),'utf8'),before[name],name+' is untouched');
  assert.deepEqual(await chunkSizes(output),[3,3,1],'the original plan still loads');
  // The plan of the other snapshot goes to its own new directory and differs.
  await plan({...fewer,output:out('fewer'),chunkSize:3,now});assert.deepEqual((await loadVerifiedPlan({zip:fewer.zip,output:out('fewer'),now})).chunks.map(items=>items.length),[3,2]);
  // A directory holding only a result file, or a stray plan file, is occupied too.
  for(const name of ['validate.json','plan.jsonl']){const dir=out('stray-'+name);await mkdir(dir);await writeFile(path.join(dir,name),'{}');await assert.rejects(plan({...fx,output:dir,chunkSize:3,now}),new RegExp('\\('+name.replace('.','\\.')+'\\)'));assert.equal(fs.existsSync(path.join(dir,'origin.json')),false);}
  run=cli(['plan','--zip',fewer.zip,'--snapshot',fewer.snapshot,'--view-index-d1',fewer.viewIndexFile,'--output',output,'--chunk-size','3']);
  assert.equal(run.status,2);assert.match(run.stderr,/plan into a new empty directory/);
 }

 // One plan never mixes sizes: lines moved to other chunks (with a matching plan hash) or a forged size are refused.
 {
  const output=out('mixed');await plan({...fx,output,chunkSize:3,now});
  const originPath=path.join(output,'origin.json'),planPath=path.join(output,'plan.jsonl'),origin=JSON.parse(fs.readFileSync(originPath,'utf8'));
  const rewrite=(lines,changes)=>{const text=lines.map(line=>JSON.stringify(line)).join('\n')+'\n';fs.writeFileSync(planPath,text);fs.writeFileSync(originPath,JSON.stringify({...origin,planSha256:sha256(text),...changes}));};
  const lines=fs.readFileSync(planPath,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
  rewrite(lines.map((line,i)=>({...line,chunk:i<4?0:1})),{chunks:2});await assert.rejects(loadVerifiedPlan({zip:fx.zip,output,now}),/chunking differs/);
  rewrite(lines,{chunks:2});await assert.rejects(loadVerifiedPlan({zip:fx.zip,output,now}),/chunk count differs/);
  rewrite(lines,{chunkSize:LEGACY_CHUNK_SIZE});await assert.rejects(loadVerifiedPlan({zip:fx.zip,output,now}),/unknown schema or chunk size/);
  rewrite(lines,{schemaVersion:1});await assert.rejects(loadVerifiedPlan({zip:fx.zip,output,now}),/unknown schema or chunk size/);
  rewrite(lines,{});assert.deepEqual(await chunkSizes(output),[3,3,1]);
 }

 // ADR 0258: remote validate/commit are retired. A duplicate film is still refused by the shared writer.
 {
  const output=out('writer');await plan({...fx,output,chunkSize:3,now});
  const loaded=await loadVerifiedPlan({zip:fx.zip,output,now});
  const origin=JSON.parse(fs.readFileSync(path.join(output,'origin.json'),'utf8'));
  const b=bucket(),env=gates(b);
  const request={origin:{archiveSha256:origin.archiveSha256,generatedAt:origin.generatedAt,generatedAtSource:origin.generatedAtSource},chunk:0,items:loaded.chunks[0]};
  const first=await F.commitBaselineChunk(env,request);
  assert.equal(first.replay,false);assert.equal(first.films,3);
  const again=await F.commitBaselineChunk(env,request);
  assert.equal(again.replay,true);
  await assert.rejects(()=>F.commitBaselineChunk(env,{...request,items:[request.items[0],request.items[0]]}),error=>error.code==='invalid_request');
  run=cli(['validate','--zip',fx.zip,'--output',output,'--endpoint',endpoint]);
  assert.equal(run.status,2);assert.match(run.stderr,/retired/);
 }
}finally{await rm(scratch,{recursive:true,force:true});}
console.log('Letterboxd baseline chunks: bounded plan chunk size, one plan per directory, shared writer replay, retired remote steps passed');
