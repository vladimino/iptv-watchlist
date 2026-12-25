// AIR-1061: an in-memory stand-in of the D1 Discovery archive head for offline tests, benchmarks and rehearsals that run the Worker's own planner over a
// bucket with no D1. The Worker itself has no other pointer than the D1 head; this file replaces the three functions of that seam (src/discovery.js)
// in a loaded Worker context. OFFLINE ONLY: nothing in `src/` imports it.
//
// The head is kept per bucket object. The first read of a bucket adopts what an offline fixture or split plan installed as
// `epg/discovery-archive/v1/current.json` (no object: a proven empty archive); after that the object is neither read nor written.
// `persist` keeps the head in the bucket too, for a harness that loads a new Worker context over the same stored files.
import {createHash} from 'node:crypto';

export const OFFLINE_HEAD='offline/discovery-archive-head.json';
const POINTER='epg/discovery-archive/v1/current.json',MANIFESTS='epg/discovery-archive/v1/manifests/',PUBLISHED='epg/published-generation.json';

export function installArchiveHeadStandin(context,{persist=false}={}){
 const heads=new WeakMap();
 const read=async bucket=>{
  if(!heads.has(bucket)&&persist){
   const stored=await bucket.get(OFFLINE_HEAD);
   if(stored)heads.set(bucket,await stored.json());
  }
  if(!heads.has(bucket)){
   const pointer=await bucket.get(POINTER),manifestId=pointer?(await pointer.json()).manifestId:null;
   const manifest=manifestId?await bucket.get(MANIFESTS+manifestId+'.json'):null;
   const sha256=manifest?createHash('sha256').update(new Uint8Array(await manifest.arrayBuffer())).digest('hex'):manifestId?'0'.repeat(64):null;
   heads.set(bucket,{state:'d1',manifestId,sha256,revision:0});
  }
  return heads.get(bucket);
 };
 context.discoveryArchiveHead=async env=>({...await read(env.BUCKET)});
 // A harness with its own published-EPG authority keeps it; where that answers nothing, the R2 published-generation object is the fence.
 const published=context.discoveryArchivePublication;
 context.discoveryArchivePublication=async env=>await published(env)??{programmeRunId:null,generation:0,fence:(await env.BUCKET.get(PUBLISHED))?.etag??null};
 const standin={onAdvance:null};
 context.advanceDiscoveryArchiveHead=async(env,{expectedRevision,manifestId,manifestSha})=>{
  if(standin.onAdvance)await standin.onAdvance(env.BUCKET);
  const head=await read(env.BUCKET);
  if(head.revision!==expectedRevision)throw Object.assign(new Error('Discovery archive fence lost: archive head changed'),{code:'archive_head_fence'});
  const next={state:'d1',manifestId,sha256:manifestSha,revision:expectedRevision+1};
  heads.set(env.BUCKET,next);
  if(persist)await env.BUCKET.put(OFFLINE_HEAD,JSON.stringify(next));
 };
 return Object.assign(standin,{
  head:async bucket=>({...await read(bucket)}),
  set:(bucket,head)=>heads.set(bucket,{state:'d1',manifestId:null,sha256:null,revision:0,...head}),
  // A copy of a store carries the head of its source.
  copy:(from,to)=>{if(heads.has(from))heads.set(to,{...heads.get(from)});},
 });
}
