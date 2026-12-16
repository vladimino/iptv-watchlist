#!/usr/bin/env node
// AIR-903 (ADR 0246 G3 input). DORMANT, PREPARED OFFLINE: the one-off durable RETENTION of the recovery capture of the AIR-902 baseline. Merging it authorizes nothing: the run
// needs its own reviewed envelope and owner GO (the combined L0 D1 read + this one R2 write/read), and the credential it reads is never assumed to be allowed for this scope.
// The AIR-902 private files were lost with an ephemeral environment; this exists so the one successful capture is stored once, verifiably, before anything else uses it.
//   --retain --file <capture.json> --sha256 <captureSha256> --key <the one named key> --confirm retain
//        ONE conditional create (If-None-Match: *) of exactly that key, then ONE GET read back and compared byte for byte. No retry, no overwrite, no other key.
//   --verify --file <capture.json> --sha256 <captureSha256> --key <the one named key>
//        read-only reconciliation: ONE GET of the key compared with the local file (the way out of an unknown write outcome or a conflict).
// Local checks precede every request: the file is a private (no group/other bits) regular file, its SHA-256 equals the pin, it parses as a `recovery_capture`, the key is the exact reviewed
// key and the bucket is `iptv`. The credential comes from the environment only (R2_INSTALL_*), and is never printed. Reports carry keys, sizes, ETags and digests, never the payload.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createS3Store,InstallError,readInstallCredentials} from './r2-s3-store.mjs';
import {PRODUCTION_ACCOUNT_ID} from './metadata-cache-production.mjs';

export const RETENTION_KEY='recovery-artifacts/air-903/air-902-baseline-capture.json';
export const RETENTION_BUCKET='iptv';
const PRODUCTION_R2_ENDPOINT='https://'+PRODUCTION_ACCOUNT_ID+'.r2.cloudflarestorage.com';
const MAX_BYTES=64*1024*1024;
const sha256=value=>createHash('sha256').update(value).digest('hex');
class Stop extends Error{constructor(reason,exit=3,details={}){super(reason);this.reason=reason;this.exit=exit;this.details=details;}}
const OPTIONS={'--file':'file','--sha256':'sha256','--key':'key','--confirm':'confirm'};
const COMMANDS=['--retain','--verify'];

export function parseArgs(argv){
 const args=argv.slice(2),commands=args.filter(a=>COMMANDS.includes(a));
 if(commands.length!==1)throw new Stop('usage',2);
 const parsed={};
 for(let i=0;i<args.length;i++){
  const arg=args[i];
  if(COMMANDS.includes(arg))continue;
  if(!OPTIONS[arg])throw new Stop('usage',2);
  const next=args[i+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)throw new Stop('usage',2);
  parsed[OPTIONS[arg]]=next;i++;
 }
 const command=commands[0].slice(2);
 const allowed=command==='retain'?['file','sha256','key','confirm']:['file','sha256','key'];
 if(Object.keys(parsed).some(k=>!allowed.includes(k))||allowed.some(k=>parsed[k]===undefined))throw new Stop('usage',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.sha256))throw new Stop('usage',2);
 if(command==='retain'&&parsed.confirm!=='retain')throw new Stop('confirm',2);
 if(parsed.key!==RETENTION_KEY)throw new Stop('key_not_allowed',2);
 return {command,params:parsed};
}
function readCapture(file,pin){
 let stat;
 try{stat=fs.lstatSync(file);}catch{throw new Stop('input_unreadable',2);}
 if(!stat.isFile())throw new Stop('input_invalid',2);
 if(stat.mode&0o077)throw new Stop('file_not_private',2);
 if(stat.size<1||stat.size>MAX_BYTES)throw new Stop('input_invalid',2);
 const bytes=fs.readFileSync(file);
 if(sha256(bytes)!==pin)throw new Stop('sha256_mismatch',2);
 let value;try{value=JSON.parse(bytes.toString('utf8'));}catch{throw new Stop('input_invalid',2);}
 if(!value||value.kind!=='recovery_capture'||!value.tables||typeof value.tables!=='object'||value.evidence?.kind!=='recovered_baseline_evidence')throw new Stop('file_not_capture',2);
 return bytes;
}
const read=async(store,key,bytes)=>{
 const object=await store.get(key);
 if(!object)return {state:'absent'};
 const remote=Buffer.from(await object.arrayBuffer());
 return {state:remote.length===bytes.length&&sha256(remote)===sha256(bytes)&&remote.equals(bytes)?'equal':'different',etag:object.etag,bytes:remote.length};
};

export async function runRetention({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch}={}){
 try{
  const {command,params}=parseArgs(argv);
  const bytes=readCapture(params.file,params.sha256);
  let credentials;
  try{credentials=readInstallCredentials(env);}catch{throw new Stop('configuration',2);}
  if(credentials.bucket!==RETENTION_BUCKET)throw new Stop('bucket_invalid',2);
  // the destination is pinned for retain AND verify, before any request: the production account and its canonical endpoint only. An account override, a wrong account or an endpoint override is refused,
  // so the private capture can never reach, or be 'verified' against, a same-named bucket elsewhere.
  const accountId=credentials.accountId||env.R2_SNAPSHOT_ACCOUNT_ID;
  if(accountId!==PRODUCTION_ACCOUNT_ID)throw new Stop('account_invalid',2);
  if(credentials.endpoint!==PRODUCTION_R2_ENDPOINT||credentials.endpointOverride)throw new Stop('endpoint_refused',2);
  // retries 0: a read is not retried either, and a write never is. The only key a write may name is the reviewed one.
  const store=createS3Store({credentials,fetchImpl,allowedWrites:command==='retain'?new Set([RETENTION_KEY]):null,retries:0});
  const base={command,key:RETENTION_KEY,bucket:RETENTION_BUCKET,bytes:bytes.length,sha256:params.sha256};
  if(command==='verify'){
   let seen;try{seen=await read(store,RETENTION_KEY,bytes);}catch(error){throw new Stop('retention_unknown',3,{message:String(error.message).slice(0,200)});}
   if(seen.state==='absent')throw new Stop('retention_absent',3,base);
   if(seen.state==='different')throw new Stop('retention_mismatch',3,{...base,remoteBytes:seen.bytes,etag:seen.etag});
   return {exit:0,result:{...base,verified:true,etag:seen.etag,readOnly:true,calls:{...store.calls}}};
  }
  let created;
  try{created=await store.put(RETENTION_KEY,bytes.toString('utf8'),{onlyIf:{etagDoesNotMatch:'*'}});}
  catch(error){throw new Stop('retention_unknown',3,{...base,message:String(error.message).slice(0,200),next:'run --verify once; never retry the write'});}
  if(created===null){
   // the key exists (precondition failed): nothing was written. Report its identity read-only; never overwrite.
   let existing=null;try{existing=await store.head(RETENTION_KEY);}catch{existing=null;}
   throw new Stop('retention_conflict',3,{...base,existing,next:'reconcile with --verify; never overwrite'});
  }
  let seen;try{seen=await read(store,RETENTION_KEY,bytes);}catch(error){throw new Stop('retention_readback_failed',3,{...base,etag:created.etag,message:String(error.message).slice(0,200),next:'run --verify once'});}
  if(seen.state!=='equal')throw new Stop('retention_readback_mismatch',3,{...base,etag:created.etag,readback:seen.state});
  return {exit:0,result:{...base,retained:true,etag:created.etag,readback:'exact',calls:{...store.calls},writes:store.writes.length}};
 }catch(error){
  const stop=error instanceof Stop?error:error instanceof InstallError?new Stop('retention_failed',error.exitCode===3?3:3,{message:String(error.message).slice(0,200)}):new Stop('retention_failed',3);
  return {exit:stop.exit,result:{reason:stop.reason,...stop.details}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runRetention();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
