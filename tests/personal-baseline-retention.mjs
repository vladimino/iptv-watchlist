import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-903: the one-off retention of the AIR-902 recovery capture. Synthetic data; the REAL shared S3 store over an in-memory fake bucket (no network, no credentials).
//   usage and local checks precede any request; one conditional create and one exact readback; no retry, no overwrite, no foreign key; unknown/conflict/mismatch stop; --verify reconciles read-only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runRetention,RETENTION_KEY,RETENTION_BUCKET} from '../scripts/personal-baseline-retention.mjs';
import {PRODUCTION_ACCOUNT_ID} from '../scripts/metadata-cache-production.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const ENV={R2_INSTALL_ACCESS_KEY_ID:'AKIA_FAKE',R2_INSTALL_SECRET_ACCESS_KEY:'fake-secret',R2_INSTALL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID};
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'personal-retention-'));
const capture={kind:'recovery_capture',tables:{personal_fact:[{film_id:'film:secret-a',kind:'rating',value:4}]},evidence:{kind:'recovered_baseline_evidence',packageDigest:'x'}};
const file=path.join(dir,'capture.json');
fs.writeFileSync(file,JSON.stringify(capture)+'\n',{mode:0o600});
const bytes=fs.readFileSync(file),PIN=sha(bytes);

// an in-memory bucket speaking just enough of the S3 API: GET, HEAD, PUT with If-None-Match
function bucket({failPut=false,corruptGet=false,preload=null}={}){
 const objects=new Map(preload?[[preload.key,Buffer.from(preload.body)]]:[]);
 const log=[];
 const fetchImpl=async(url,init)=>{
  const u=new URL(url),method=init.method,key=decodeURIComponent(u.pathname.split('/').slice(2).join('/')),headers=Object.fromEntries(Object.entries(init.headers).map(([k,v])=>[k.toLowerCase(),v]));
  assert.equal(u.pathname.split('/')[1],RETENTION_BUCKET,'only the iptv bucket');
  log.push({method,key,ifNoneMatch:headers['if-none-match']??null});
  if(method==='PUT'){
   if(failPut)throw new Error('connection reset');
   if(headers['if-none-match']==='*'&&objects.has(key))return new Response(null,{status:412});
   objects.set(key,Buffer.from(init.body));
   return new Response(null,{status:200,headers:{etag:'"'+sha(init.body).slice(0,32)+'"'}});
  }
  const body=objects.get(key);
  if(!body)return new Response(null,{status:404});
  const out=corruptGet&&method==='GET'?Buffer.concat([body.subarray(0,body.length-2),Buffer.from('X\n')]):body;
  return new Response(method==='HEAD'?null:out,{status:200,headers:{etag:'"'+sha(body).slice(0,32)+'"','content-length':String(out.length)}});
 };
 return {fetchImpl,objects,log};
}
const argv=(...a)=>['node','op',...a];
const RETAIN=['--retain','--file',file,'--sha256',PIN,'--key',RETENTION_KEY,'--confirm','retain'];
const VERIFY=['--verify','--file',file,'--sha256',PIN,'--key',RETENTION_KEY];
const run=(list,deps={})=>runRetention({argv:argv(...list),env:ENV,...deps});
const without=(list,flag)=>{const i=list.indexOf(flag);return [...list.slice(0,i),...list.slice(i+2)];};
const noRequest=()=>{const b=bucket();return {b,deps:{fetchImpl:b.fetchImpl}};};

// usage and local checks: exit 2, never a request
{
 const {b,deps}=noRequest();
 for(const list of [[],['--retain'],['--retain','--verify'],without(RETAIN,'--confirm'),[...without(RETAIN,'--confirm'),'--confirm','verify'],without(RETAIN,'--sha256'),[...RETAIN,'--extra','1'],
  [...without(VERIFY,'--key'),'--key','recovery-artifacts/air-903/other.json'],[...without(RETAIN,'--key'),'--key','sync.json'],[...without(RETAIN,'--sha256'),'--sha256','abc'],[...VERIFY,'--confirm','retain']]){
  const r=await run(list,deps);assert.equal(r.exit,2,list.join(' ')+' -> '+r.result.reason);
 }
 assert.equal((await run([...without(RETAIN,'--key'),'--key','x/../y'],deps)).result.reason,'key_not_allowed');
 const bad=path.join(dir,'open.json');fs.writeFileSync(bad,bytes,{mode:0o644});
 assert.equal((await run(['--retain','--file',bad,'--sha256',PIN,'--key',RETENTION_KEY,'--confirm','retain'],deps)).result.reason,'file_not_private');
 assert.equal((await run(without(RETAIN,'--sha256').concat(['--sha256',sha('other')]),deps)).result.reason,'sha256_mismatch');
 const notCapture=path.join(dir,'x.json');fs.writeFileSync(notCapture,'{"a":1}\n',{mode:0o600});
 assert.equal((await run(['--retain','--file',notCapture,'--sha256',sha(fs.readFileSync(notCapture)),'--key',RETENTION_KEY,'--confirm','retain'],deps)).result.reason,'file_not_capture');
 const link=path.join(dir,'link.json');fs.symlinkSync(file,link);
 assert.equal((await run(['--retain','--file',link,'--sha256',PIN,'--key',RETENTION_KEY,'--confirm','retain'],deps)).result.reason,'input_invalid','a symlink is refused');
 assert.equal((await run(['--retain','--file',path.join(dir,'nope.json'),'--sha256',PIN,'--key',RETENTION_KEY,'--confirm','retain'],deps)).result.reason,'input_unreadable');
 assert.equal((await runRetention({argv:argv(...RETAIN),env:{},fetchImpl:b.fetchImpl})).result.reason,'configuration');
 assert.equal((await runRetention({argv:argv(...RETAIN),env:{...ENV,R2_SNAPSHOT_BUCKET:'other'},fetchImpl:b.fetchImpl})).result.reason,'bucket_invalid');
 assert.equal(b.log.length,0,'no local refusal reached the network');
}
// the destination is pinned for retain AND verify: wrong account, a missing account and any endpoint override are refused before a single request
{
 const b=bucket();
 const cases={
  wrong_account:[{R2_INSTALL_ACCOUNT_ID:'0123456789abcdef0123456789abcdef'},'account_invalid'],
  missing_account:[{R2_INSTALL_ACCOUNT_ID:'',R2_SNAPSHOT_ACCOUNT_ID:''},'configuration'],
  snapshot_account_wrong:[{R2_INSTALL_ACCOUNT_ID:'',R2_SNAPSHOT_ACCOUNT_ID:'0123456789abcdef0123456789abcdef'},'account_invalid'],
  endpoint_override:[{R2_SNAPSHOT_ENDPOINT:'https://evil.example.com'},'endpoint_refused'],
  endpoint_override_same_value:[{R2_SNAPSHOT_ENDPOINT:'https://'+PRODUCTION_ACCOUNT_ID+'.r2.cloudflarestorage.com'},'endpoint_refused'],
 };
 for(const [name,[extra,reason]] of Object.entries(cases))for(const list of [RETAIN,VERIFY]){
  const r=await runRetention({argv:argv(...list),env:{...ENV,...extra},fetchImpl:b.fetchImpl});
  assert.equal(r.exit,2,name);assert.equal(r.result.reason,reason,name);
 }
 assert.equal(b.log.length,0,'a wrong destination never reached the network');
}
// success: one conditional create of the one key, one exact readback, nothing else
{
 const b=bucket(),r=await run(RETAIN,{fetchImpl:b.fetchImpl});
 assert.equal(r.exit,0,JSON.stringify(r.result));assert.equal(r.result.retained,true);assert.equal(r.result.readback,'exact');assert.equal(r.result.key,RETENTION_KEY);
 assert.deepEqual(b.log.map(x=>x.method+' '+x.key),['PUT '+RETENTION_KEY,'GET '+RETENTION_KEY]);assert.equal(b.log[0].ifNoneMatch,'*');
 assert.ok(b.objects.get(RETENTION_KEY).equals(bytes));assert.equal(r.result.writes,1);
 assert.ok(!JSON.stringify(r.result).includes('secret-a')&&!JSON.stringify(r.result).includes('AKIA'),'no payload and no credential in the report');
 // a second run never overwrites: the precondition fails, the identity is reported, the object is unchanged
 const again=await run(RETAIN,{fetchImpl:b.fetchImpl});
 assert.equal(again.exit,3);assert.equal(again.result.reason,'retention_conflict');assert.ok(again.result.existing.etag);
 assert.equal(b.log.filter(x=>x.method==='PUT').length,2,'one attempt per run, no retry');assert.ok(b.objects.get(RETENTION_KEY).equals(bytes));
 // read-only reconciliation
 const v=await run(VERIFY,{fetchImpl:b.fetchImpl});assert.equal(v.exit,0);assert.equal(v.result.verified,true);assert.equal(v.result.readOnly,true);
 assert.equal(b.log.filter(x=>x.method==='PUT').length,2,'verify never writes');
}
// verify: absent and different
{
 const b=bucket();assert.equal((await run(VERIFY,{fetchImpl:b.fetchImpl})).result.reason,'retention_absent');
 const d=bucket({preload:{key:RETENTION_KEY,body:'{"other":true}\n'}});
 const r=await run(VERIFY,{fetchImpl:d.fetchImpl});assert.equal(r.exit,3);assert.equal(r.result.reason,'retention_mismatch');
 const c=await run(RETAIN,{fetchImpl:d.fetchImpl});assert.equal(c.result.reason,'retention_conflict');assert.equal(d.objects.get(RETENTION_KEY).toString(),'{"other":true}\n','a foreign object is never overwritten');
}
// an unknown write outcome stops without a retry; a readback that differs stops
{
 const b=bucket({failPut:true}),r=await run(RETAIN,{fetchImpl:b.fetchImpl});
 assert.equal(r.exit,3);assert.equal(r.result.reason,'retention_unknown');
 assert.deepEqual(b.log.map(x=>x.method),['PUT'],'one write attempt, no retry, no readback guess');
 const c=bucket({corruptGet:true}),m=await run(RETAIN,{fetchImpl:c.fetchImpl});
 assert.equal(m.exit,3);assert.equal(m.result.reason,'retention_readback_mismatch');assert.equal(c.log.filter(x=>x.method==='PUT').length,1);
}
fs.rmSync(dir,{recursive:true,force:true});
console.log('personal-baseline-retention: ok');
