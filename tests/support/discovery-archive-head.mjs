// AIR-870. Offline reference model of the proposed D1 ownership of the Discovery archive pointer
// (docs/reference/data/discovery-archive-head.md). It is test support only: nothing in src/ imports it and no runtime
// path uses it. Its DDL is the body of migrations/0097_discovery_archive_head.sql. AIR-1059 ported it into src/ (tests/discovery-archive-head-writer.mjs exercises that code).
import {createHash} from 'node:crypto';

export const POINTER='epg/discovery-archive/v1/current.json';
export const manifestKey=id=>'epg/discovery-archive/v1/manifests/'+id+'.json';
export const TOMBSTONE_MANIFEST='retired-d1-head';

// Additive columns on the existing Discovery authority row, the same statements as the numbered 0097 file.
export const PROPOSED_DDL=`
ALTER TABLE discovery_authority ADD COLUMN archive_head_state TEXT NOT NULL DEFAULT 'r2' CHECK (archive_head_state IN ('r2','held','d1'));
ALTER TABLE discovery_authority ADD COLUMN archive_manifest_id TEXT CHECK (archive_manifest_id IS NULL OR length(archive_manifest_id) BETWEEN 1 AND 80);
ALTER TABLE discovery_authority ADD COLUMN archive_manifest_sha256 TEXT CHECK ((archive_manifest_sha256 IS NULL) = (archive_manifest_id IS NULL) AND (archive_manifest_sha256 IS NULL OR (length(archive_manifest_sha256) = 64 AND archive_manifest_sha256 NOT GLOB '*[^0-9a-f]*')));
ALTER TABLE discovery_authority ADD COLUMN archive_revision INTEGER NOT NULL DEFAULT 0 CHECK (archive_revision >= 0);
`;

export const sha256=text=>createHash('sha256').update(text).digest('hex');
const fail=code=>Object.assign(new Error(code),{code});
const quote=value=>value===null||value===undefined?'NULL':"'"+String(value).replaceAll("'","''")+"'";

export async function readHead(db){
 const row=await db.prepare('SELECT archive_head_state AS state, archive_manifest_id AS manifestId, archive_manifest_sha256 AS sha256, archive_revision AS revision FROM discovery_authority WHERE id=1').first();
 if(!row)throw fail('archive_head_unavailable');
 return row;
}

// The verified bytes of one immutable object. An absent object and a digest mismatch are failures, never an empty result.
async function verified(bucket,key,sha,missing,corrupt){
 const object=await bucket.get(key);
 if(!object)throw fail(missing);
 const value=await object.json();
 if(sha!==null&&sha256(JSON.stringify(value))!==sha)throw fail(corrupt);
 return value;
}

// The manifest the head names and every segment it names, each checked against its recorded digest.
export async function readVerifiedArchive(db,bucket){
 const head=await readHead(db);
 if(head.state!=='d1')throw fail('archive_head_not_owned');
 if(head.manifestId===null)return {head,manifest:null,items:new Map()};
 const manifest=await verified(bucket,manifestKey(head.manifestId),head.sha256,'archive_manifest_missing','archive_manifest_corrupt');
 return {head,manifest,items:await readSegments(bucket,manifest)};
}

export async function readSegments(bucket,manifest){
 const items=new Map();
 for(const entry of manifest.segments){
  if(!entry.object)continue;
  const segment=await verified(bucket,entry.object,entry.sha256,'archive_segment_missing','archive_segment_corrupt');
  for(const [key,record] of Object.entries(segment.items))items.set(key,record);
 }
 return items;
}

const commit=async(db,statements)=>db.batch(statements.map(sql=>db.prepare(sql).bind()));
const FENCE='UPDATE discovery_cas SET ok=changes() WHERE id=1';

// The one writer of the head after cutover. `fence` = {leaseId, publishedGeneration, programmeRunId}. The revision, the
// live lease and the published generation are checked in the same statement that moves the pointer.
export async function advanceHead(db,bucket,{expectedRevision,manifestId,manifestSha,fence,now=Date.now()}){
 await verified(bucket,manifestKey(manifestId),manifestSha,'archive_manifest_missing','archive_manifest_corrupt');
 const update="UPDATE discovery_authority SET archive_manifest_id="+quote(manifestId)+", archive_manifest_sha256="+quote(manifestSha)+", archive_revision=archive_revision+1"
  +" WHERE id=1 AND mode='d1' AND cutover='open' AND archive_head_state='d1' AND archive_revision="+Number(expectedRevision)
  +" AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id="+quote(fence.leaseId)+" AND expires_at>"+Number(now)+")"
  +" AND EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation="+Number(fence.publishedGeneration)+" AND programme_run_id IS "+quote(fence.programmeRunId)+")";
 try{await commit(db,[update,FENCE]);}
 catch(error){
  // A lost response and a refused statement look alike to the caller: only the row says which happened.
  const head=await readHead(db);
  if(head.manifestId===manifestId&&head.revision===expectedRevision+1)return {advanced:true,recovered:true};
  if(/CHECK constraint/i.test(String(error.message)))throw fail('archive_head_fence');
  throw fail('archive_head_unknown');
 }
 return {advanced:true,recovered:false};
}

// Cutover, one resumable step per call. Between any two steps every writer fails closed.
//  r2   -> held : D1 records the manifest the R2 pointer names, after the whole chain head is verified.
//  held -> tombstone : compare-and-swap of current.json to a manifest id that does not exist. It excludes old writers.
//  held -> d1   : only once the tombstone is read back.
export async function cutoverStep(db,bucket){
 const head=await readHead(db);
 if(head.state==='d1')return 'done';
 const pointer=await bucket.get(POINTER),body=pointer?await pointer.json():null;
 if(head.state==='r2'){
  if(pointer&&(typeof body?.manifestId!=='string'||!body.manifestId||body.manifestId===TOMBSTONE_MANIFEST))throw fail('archive_pointer_unreadable');
  let id=null,sha=null;
  if(pointer){
   id=body.manifestId;
   const manifest=await verified(bucket,manifestKey(id),null,'archive_manifest_missing','archive_manifest_corrupt');
   await readSegments(bucket,manifest);
   sha=sha256(JSON.stringify(manifest));
  }
  await commit(db,["UPDATE discovery_authority SET archive_head_state='held', archive_manifest_id="+quote(id)+", archive_manifest_sha256="+quote(sha)+" WHERE id=1 AND mode='d1' AND cutover='open' AND archive_head_state='r2'",FENCE]);
  return 'held';
 }
 if(body?.manifestId!==TOMBSTONE_MANIFEST){
  if((body?.manifestId??null)!==head.manifestId){
   // A writer moved the R2 pointer between the baseline and the tombstone: start the baseline again.
   await commit(db,["UPDATE discovery_authority SET archive_head_state='r2', archive_manifest_id=NULL, archive_manifest_sha256=NULL WHERE id=1 AND archive_head_state='held' AND archive_revision=0",FENCE]);
   return 'released';
  }
  const saved=await bucket.put(POINTER,JSON.stringify({manifestId:TOMBSTONE_MANIFEST}),{onlyIf:pointer?{etagMatches:pointer.etag}:{etagDoesNotMatch:'*'}});
  return saved===null?'conflict':'tombstoned';
 }
 await commit(db,["UPDATE discovery_authority SET archive_head_state='d1', archive_revision=archive_revision+1 WHERE id=1 AND mode='d1' AND cutover='open' AND archive_head_state='held'",FENCE]);
 return 'activated';
}
