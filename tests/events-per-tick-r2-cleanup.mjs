import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-928: the exact R2 cleanup tool over an in-memory bucket. Offline; no network, no credentials.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {run,manifestDigest,retainedDigest,CleanupRefused} from '../scripts/events-per-tick-r2-cleanup.mjs';
import {createS3Store} from '../scripts/r2-s3-store.mjs';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cleanup-test-'));
const mk=(n,tag,off=0)=>Array.from({length:n},(_,i)=>({key:`events/items/${String(9999999999999-i-off).padStart(13,'0')}-${tag}${i}.json`,etag:`e${tag}${i}`,size:10+i,sha256:`s${tag}${i}`}));
const doomed=mk(5,'t'),kept=mk(3,'x',5000);
const sortK=r=>[...r].sort((a,b)=>a.key<b.key?-1:1);
const D=manifestDigest(sortK(doomed)),R=retainedDigest(sortK(kept)),A='a'.repeat(64);
const bucket=()=>new Map([...doomed,...kept].map(r=>[r.key,{etag:r.etag,size:r.size}]));
function store(b,{allowed,hooks={}}={}){
 const log={deletes:[]};
 return {log,
  async listStrict({prefix}){hooks.onList?.(b);return {objects:[...b].filter(([k])=>k.startsWith(prefix)).map(([key,v])=>({key,...v})),pages:1};},
  async head(k){hooks.beforeHead?.(k,b);return b.has(k)?{...b.get(k)}:null;},
  async delete(k){if(!allowed.has(k))throw new Error('refused');hooks.onDelete?.(k,b);if(hooks.unknown)throw new Error('socket');log.deletes.push(k);if(!hooks.keep)b.delete(k);}};
}
let n=0;
const write=(rows=doomed,ret=kept)=>{const f=path.join(tmp,`m${n++}.json`);fs.writeFileSync(f,JSON.stringify({digest:manifestDigest(sortK(rows)),retainedDigest:retainedDigest(sortK(ret)),rows,retained:ret}));return f;};
const m=write();
const args=(extra=[],o={})=>['--manifest',o.m??m,'--expect-digest',o.d??D,'--expect-count',String(o.c??5),'--expect-retained',String(o.r??3),'--expect-retained-digest',o.rd??R,'--expect-account-sha256',A,'--report-file',o.rep??path.join(tmp,`rep${n++}.json`),...extra];
const go=async(argv,b,hooks,opts={})=>{let s;const out=[];const rep=await run(argv,{storeFactory:(ap,man)=>s=store(b,{allowed:new Set(ap?man.rows.map(r=>r.key):[]),hooks}),out:t=>out.push(t),...opts});return {rep,s,out};};
const refused=async(p,code)=>{try{await p;}catch(e){assert.ok(e instanceof CleanupRefused,String(e));assert.equal(e.code,code,e.message);return e;}assert.fail('expected '+code);};
const receipt=f=>JSON.parse(fs.readFileSync(f,'utf8'));

{ // dry-run changes nothing, prints no key, writes a 0600 receipt
 const b=bucket(),rep=path.join(tmp,'dry.json'),{rep:r,s,out}=await go(args([],{rep}),b);
 assert.equal(r.mode,'dry-run');assert.equal(b.size,8);assert.equal(s.log.deletes.length,0);
 assert.ok(!out.join('').includes('events/items/'));assert.equal(fs.statSync(rep).mode&0o777,0o600);
}
{ // apply deletes exactly the manifest; a legitimate addition is counted and kept; receipt says complete
 const b=bucket();b.set('events/items/9999999990000-late.json',{etag:'n',size:1});
 const rep=path.join(tmp,'ap.json'),{rep:r}=await go(args(['--apply','--confirm',D],{rep}),b);
 assert.equal(r.deleted,5);assert.equal(r.additions,1);assert.equal(r.remaining,4);assert.equal(receipt(rep).state,'complete');
 assert.deepEqual([...b.keys()].sort(),[...kept.map(x=>x.key),'events/items/9999999990000-late.json'].sort());
}
// refusals before any change
await refused(go(args(['--apply']),bucket()),'confirm_mismatch');
await refused(go(args(['--apply','--confirm','0'.repeat(64)]),bucket()),'confirm_mismatch');
await refused(go(args([],{d:'0'.repeat(64)}),bucket()),'digest_mismatch');
await refused(go(args([],{c:4}),bucket()),'count_mismatch');
await refused(go(args([],{r:2}),bucket()),'retained_count_mismatch');
await refused(go(args([],{rd:'0'.repeat(64)}),bucket()),'retained_digest_mismatch');
await refused(go(args(['--apply','--reconcile','--confirm',D]),bucket()),'usage');
await refused(go(['--manifest',m],bucket()),'usage');
await refused(go(['--bogus'],bucket()),'usage');
{ const b=bucket();b.set('events/pub/x.json',{etag:'p',size:1});await refused(go(args(),b),'pub_not_empty'); }
{ const b=bucket();b.set(doomed[0].key,{etag:'other',size:1});await refused(go(args(),b),'manifest_drift');assert.equal(b.size,8); }
{ const b=bucket();b.delete(doomed[0].key);await refused(go(args(),b),'manifest_drift'); }
// P1.1: the retained set is bound by identity, not by count
{ const b=bucket();b.set(kept[0].key,{etag:'drift',size:kept[0].size});await refused(go(args(),b),'retained_drift'); }
{ const b=bucket();b.delete(kept[0].key);b.set('events/items/9999999990001-other.json',{etag:'o',size:3});await refused(go(args(),b),'retained_drift'); } // same count, replaced object
// retained pin or deletion overlap
{ const bad=write(doomed,[...kept,doomed[0]]);await refused(go(args([],{m:bad,r:4,rd:retainedDigest(sortK([...kept,doomed[0]]))}),bucket()),'manifest_overlap'); }
{ const bad=write([{...doomed[0],key:'events/items/'}]);await refused(go(args([],{m:bad,c:1,d:manifestDigest([{...doomed[0],key:'events/items/'}])}),bucket()),'manifest_row'); }
{ const f=path.join(path.resolve('.'),'zz-manifest.json');fs.writeFileSync(f,'{}');try{await refused(go(args([],{m:f}),bucket()),'manifest_in_repo');}finally{fs.unlinkSync(f);} }
await refused(go(args([],{rep:path.join(path.resolve('.'),'zz-report.json')}),bucket()),'report_in_repo');
// STOP cases: nothing further is deleted, a private receipt records state and manifest INDEX only
{ const b=bucket(),rep=path.join(tmp,'s1.json');let c=0;
 await refused(go(args(['--apply','--confirm',D],{rep}),b,{beforeHead:(k,bb)=>{if(++c===5)bb.set(k,{etag:'swapped',size:1});}}),'changed_before_delete');
 const r=receipt(rep);assert.equal(r.state,'stopped_before_delete');assert.equal(typeof r.index,'number');assert.ok(!JSON.stringify(r).includes('events/items/'));assert.ok(b.size>=5&&b.size<8); }
{ const b=bucket(),rep=path.join(tmp,'s2.json');await refused(go(args(['--apply','--confirm',D],{rep}),b,{keep:true}),'still_present');assert.equal(receipt(rep).state,'delete_unverified'); }
{ const b=bucket(),rep=path.join(tmp,'s3.json'),{}=0;const e=await refused(go(args(['--apply','--confirm',D],{rep}),b,{unknown:true}),'delete_outcome_unknown');assert.equal(receipt(rep).state,'delete_outcome_unknown');assert.equal(e.progress.deleted,0); }
{ const b=bucket(),rep=path.join(tmp,'s4.json');await refused(go(args(['--apply','--confirm',D],{rep}),b,{onDelete:(k,bb)=>{if(k===sortK(doomed).at(-1).key)bb.set(kept[0].key,{etag:'zz',size:1});}}),'readback_failed');assert.equal(receipt(rep).state,'readback_failed'); }
{ const b=bucket(),rep=path.join(tmp,'s5.json');let l=0; // an addition that is altered during the run fails the readback
 b.set('events/items/9999999990000-late.json',{etag:'n',size:1});
 await refused(go(args(['--apply','--confirm',D],{rep}),b,{onList:bb=>{if(++l>2)bb.set('events/items/9999999990000-late.json',{etag:'changed',size:1});}}),'readback_failed'); }
// P1.2: bounds
{ const b=bucket(),rep=path.join(tmp,'bud.json');await refused(go(args(['--apply','--confirm',D,'--max-requests','8'],{rep}),b),'budget_exceeded');assert.ok(b.size<8&&b.size>=3); assert.equal(receipt(rep).state,'stopped_between_keys'); }
{ const b=bucket(),rep=path.join(tmp,'dur.json');let t=0;await refused(go(args(['--apply','--confirm',D,'--max-minutes','1'],{rep}),b,{},{now:()=>(t+=40000)}),'duration_exceeded');assert.equal(receipt(rep).state,'stopped_between_keys'); }
// reconcile: read-only classification after a partial run
{ const b=bucket();b.delete(sortK(doomed)[0].key);b.delete(sortK(doomed)[1].key);
 const {rep:r,s}=await go(args(['--reconcile']),b);assert.equal(r.verdict,'partial');assert.equal(r.deletionAbsent,2);assert.equal(r.deletionExact,3);assert.equal(s.log.deletes.length,0); }
{ const {rep:r}=await go(args(['--reconcile']),bucket());assert.equal(r.verdict,'untouched'); }
{ const b=bucket();for(const x of doomed)b.delete(x.key);const {rep:r}=await go(args(['--reconcile']),b);assert.equal(r.verdict,'complete'); }
{ const b=bucket();b.delete(kept[0].key);const {rep:r}=await go(args(['--reconcile']),b);assert.equal(r.verdict,'drift');assert.equal(r.retainedMissing,1); }
// production pins (the real credential path never runs offline; the pin is asserted through a fetch stub)
{ const env={R2_SNAPSHOT_ACCOUNT_ID:'b'.repeat(32),R2_SNAPSHOT_ACCESS_KEY_ID:'k',R2_SNAPSHOT_SECRET_ACCESS_KEY:'s'};
 const call=(extra={})=>run(args(),{env:{...env,...extra},out:()=>{}});
 await refused(call(),'account_pin');
 await refused(call({R2_SNAPSHOT_BUCKET:'other'}),'bucket_pin');
 await refused(call({R2_SNAPSHOT_BUCKET:'iptv',R2_SNAPSHOT_ENDPOINT:'https://example.invalid'}),'endpoint_pin'); }
// strict listing: truncated without cursor, repeated cursor and a wrong-prefix page refuse
{ const page=(o,{trunc=false,token=null,prefix='events/pub/'}={})=>`<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>iptv</Name><Prefix>${prefix}</Prefix><KeyCount>${o}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>${trunc}</IsTruncated>${token?`<NextContinuationToken>${token}</NextContinuationToken>`:''}${'<Contents><Key>events/pub/a.json</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>"e"</ETag><Size>1</Size><StorageClass>STANDARD</StorageClass></Contents>'.repeat(o)}</ListBucketResult>`;
 const mkStore=(...bodies)=>{let i=0;return createS3Store({credentials:{accountId:'c'.repeat(32),accessKeyId:'k',secretAccessKey:'s',bucket:'iptv',endpoint:'https://x.r2.cloudflarestorage.com'},retries:0,fetchImpl:async()=>new Response(bodies[Math.min(i++,bodies.length-1)],{status:200})});};
 await assert.rejects(mkStore(page(1,{trunc:true})).listStrict({prefix:'events/pub/'}));
 await assert.rejects(mkStore(page(1,{trunc:true,token:'T'}),page(1,{trunc:true,token:'T'})).listStrict({prefix:'events/pub/'}),/repeated|cursor|continuation/i);
 await assert.rejects(mkStore(page(1,{prefix:'events/items/'})).listStrict({prefix:'events/pub/'}));
 const ok=await mkStore(page(1)).listStrict({prefix:'events/pub/'});assert.equal(ok.objects.length,1);assert.equal(ok.pages,1); }
fs.rmSync(tmp,{recursive:true});
console.log('events-per-tick-r2-cleanup: ok');
