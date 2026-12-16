// AIR-720 G3: the fixed-key read-only removal-queue fetch of the Events history import operator, offline (fake R2 read client, fake D1 reads). No provider, no credential.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {REMOVAL_QUEUE_KEY,fetchRemovalQueue,parseArgs,runEventsHistoryImportProduction} from '../scripts/events-history-import-production.mjs';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'air720-rq-'));
const doc={schemaVersion:2,films:{a1:{legacy:true,state:'rated',rating:4,refs:[]},b2:{legacy:true,state:'pending'},c3:{legacy:true,state:'rated',rating:3.5,legacyLink:{done:true}}}};
const bytesOf=value=>Buffer.from(typeof value==='string'?value:JSON.stringify(value));
const streamOf=(buffer,chunk=7)=>new ReadableStream({start(c){for(let i=0;i<buffer.length;i+=chunk)c.enqueue(new Uint8Array(buffer.subarray(i,i+chunk)));c.close();}});
function client({buffer=bytesOf(doc),etag='E1',key=REMOVAL_QUEUE_KEY,headEtag=etag,sizeOverride=null,absent=false,headAbsent=false,headThrows=null}={}){
 const calls=[];
 return {calls,
  async get(k,opts){calls.push(['get',k,opts]);if(absent)return null;return {key,size:sizeOverride??buffer.length,etag,lastModified:'Wed, 16 Dec 2026 07:00:00 GMT',body:streamOf(buffer)};},
  async head(k,opts){calls.push(['head',k,opts]);if(headThrows)throw headThrows;if(headAbsent)return null;return {key:k,size:buffer.length,etag:headEtag};},
 };
}
const dbWith=({table=false,stageRows=[],throwOn=null}={})=>({DB:{prepare(sql){return {bind(){return {async all(){
 if(throwOn&&sql.includes(throwOn))throw new Error('boom');
 if(sql.includes('sqlite_master'))return {results:table?[{name:'personal_stage'}]:[]};
 if(sql.includes('FROM personal_stage'))return {results:stageRows};
 throw new Error('unexpected SQL '+sql);
}};}};}}});
const stops=async(fn,reason)=>assert.rejects(fn,error=>error.reason===reason,reason);

// the good path: identity, hash, counts, the document is the detail, the head re-verification is conditional on the read etag
{
 const c=client();
 const out=await fetchRemovalQueue({client:c,env:dbWith(),now:()=>new Date('2026-12-16T09:00:00.000Z')});
 assert.equal(out.summary.sha256,createHash('sha256').update(bytesOf(doc)).digest('hex'));
 assert.equal(out.summary.size,bytesOf(doc).length);assert.equal(out.summary.etag,'E1');assert.equal(out.summary.films,3);assert.equal(out.summary.legacyLinkCandidates,1);
 assert.equal(out.summary.fetchedAt,'2026-12-16T09:00:00.000Z');assert.equal(out.summary.identityVerifiedAfterRead,true);
 assert.deepEqual(out.detail,doc);
 assert.deepEqual(c.calls.map(call=>call[0]),['get','head']);assert.equal(c.calls[0][1],REMOVAL_QUEUE_KEY);assert.deepEqual(c.calls[1][2],{ifMatch:'E1'});
 // authority probe present and not flipped is still fine
 await fetchRemovalQueue({client:client(),env:dbWith({table:true,stageRows:[{stage:'B',flip_generation:null}]})});
}
// authority: a recorded stage-B flip retires the document; an unreadable probe stops; no R2 call happens before the probe passes
{
 const c=client();
 await stops(()=>fetchRemovalQueue({client:c,env:dbWith({table:true,stageRows:[{stage:'B',flip_generation:3}]})}),'removal_queue_authority_moved');
 await stops(()=>fetchRemovalQueue({client:c,env:dbWith({throwOn:'sqlite_master'})}),'removal_queue_authority_unreadable');
 await stops(()=>fetchRemovalQueue({client:c,env:dbWith({table:true,throwOn:'FROM personal_stage'})}),'removal_queue_authority_unreadable');
 assert.equal(c.calls.length,0,'no R2 request before the authority proof');
}
// identity and bounds
{
 await stops(()=>fetchRemovalQueue({client:client({absent:true}),env:dbWith()}),'removal_queue_absent');
 await stops(()=>fetchRemovalQueue({client:client({key:'enrichment/other.json'}),env:dbWith()}),'removal_queue_identity');
 await stops(()=>fetchRemovalQueue({client:client({sizeOverride:20*1024*1024}),env:dbWith()}),'removal_queue_too_large');
 await stops(()=>fetchRemovalQueue({client:client({sizeOverride:bytesOf(doc).length-3}),env:dbWith()}),'removal_queue_too_large','a body longer than the stated size');
 await stops(()=>fetchRemovalQueue({client:client({sizeOverride:bytesOf(doc).length+3}),env:dbWith()}),'removal_queue_size_mismatch');
 await stops(()=>fetchRemovalQueue({client:client({headEtag:'E2'}),env:dbWith()}),'removal_queue_changed');
 await stops(()=>fetchRemovalQueue({client:client({headAbsent:true}),env:dbWith()}),'removal_queue_absent');
 await assert.rejects(()=>fetchRemovalQueue({client:client({headThrows:Object.assign(new Error('x'),{reason:'source_changed'})}),env:dbWith()}),error=>error.reason==='source_changed'||error.message==='x');
 await stops(()=>fetchRemovalQueue({client:null,env:dbWith()}),'removal_queue_wiring');
}
// strict validation
{
 for(const bad of ['{',' ','[]','null','{"films":[]}','{"films":null}','{"schemaVersion":9,"films":{}}','{"films":{"a b":{}}}','{"films":{"a":null}}','{"films":{"a":[]}}','{"films":{"a":1}}']){
  await stops(()=>fetchRemovalQueue({client:client({buffer:bytesOf(bad)}),env:dbWith()}),'removal_queue_invalid');
 }
 const ok=await fetchRemovalQueue({client:client({buffer:bytesOf({films:{}})}),env:dbWith()});
 assert.equal(ok.summary.films,0);assert.equal(ok.summary.schemaVersion,null);
}
// CLI: --out-file required, no other flag combination, private exclusive file, summary only on stdout, the file is consumable by --legacy-link
{
 assert.throws(()=>parseArgs(['--fetch-removal-queue']),error=>error.reason==='out_file_required');
 assert.equal(parseArgs(['--fetch-removal-queue','--out-file','x']).command,'fetch-removal-queue');
 assert.throws(()=>parseArgs(['--fetch-removal-queue','--out-file','x','--key','events/items/y.json']),error=>error.reason==='usage','the key is never an argument');
 const file=path.join(tmp,'queue.json');let printed='';
 const summary=await runEventsHistoryImportProduction({argv:['--fetch-removal-queue','--out-file',file],binding:dbWith().DB,source:client(),out:text=>{printed+=text;}});
 assert.equal(summary.films,3);
 const mode=fs.statSync(file).mode&0o777;assert.equal(mode,0o600,'private file');
 const written=JSON.parse(fs.readFileSync(file,'utf8'));assert.deepEqual(written.detail,doc);assert.equal(written.summary.etag,'E1');
 assert.ok(!printed.includes('"a1"')&&!printed.includes('rated'),'stdout carries aggregates and identity only, never the document');
 await assert.rejects(()=>runEventsHistoryImportProduction({argv:['--fetch-removal-queue','--out-file',file],binding:dbWith().DB,source:client(),out:()=>{}}),()=>true,'an existing file is never overwritten');
 assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).detail,doc,'the earlier evidence is intact');
}
fs.rmSync(tmp,{recursive:true,force:true});
console.log('events history removal queue fetch ok');
