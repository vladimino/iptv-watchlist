// AIR-928: the exact R2 cleanup tool over an in-memory bucket. Offline; no network, no credentials.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {run,manifestDigest,CleanupRefused} from '../scripts/events-per-tick-r2-cleanup.mjs';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cleanup-test-'));
const mk=(n,tag)=>Array.from({length:n},(_,i)=>({key:`events/items/${String(9999999999999-i-(tag==='x'?5000:0)).padStart(13,'0')}-${tag}${i}.json`,etag:`e${tag}${i}`,size:10+i,sha256:`s${tag}${i}`}));
const doomed=mk(5,'t'),kept=mk(3,'x');
const bucket=()=>new Map([...doomed,...kept].map(r=>[r.key,{etag:r.etag,size:r.size}]));
function store(b,{allowed,hooks={}}={}){
 const log={deletes:[]};
 return {log,
  async list({prefix}){return {objects:[...b].filter(([k])=>k.startsWith(prefix)).map(([key,v])=>({key,...v}))};},
  async head(k){hooks.beforeHead?.(k,b);return b.has(k)?{...b.get(k)}:null;},
  async delete(k){if(!allowed.has(k))throw new Error('refused');hooks.onDelete?.(k,b);log.deletes.push(k);if(!hooks.keep)b.delete(k);}};
}
const write=(rows,digest)=>{const f=path.join(tmp,`m${Math.random()}.json`);fs.writeFileSync(f,JSON.stringify({digest:digest??manifestDigest([...rows].sort((a,b)=>a.key<b.key?-1:1)),count:rows.length,rows}));return f;};
const D=manifestDigest([...doomed].sort((a,b)=>a.key<b.key?-1:1));
const args=(f,extra=[],d=D,c=5,r=3)=>['--manifest',f,'--expect-digest',d,'--expect-count',String(c),'--expect-retained',String(r),...extra];
const go=async(argv,b,hooks)=>{let s;const out=[];const rep=await run(argv,{storeFactory:(ap,m)=>s=store(b,{allowed:new Set(ap?m.rows.map(r=>r.key):[]),hooks}),out:t=>out.push(t)});return {rep,s,out};};
const refused=async(p,code)=>{try{await p;}catch(e){assert.ok(e instanceof CleanupRefused,String(e));assert.equal(e.code,code);return;}assert.fail('expected '+code);};

const m=write(doomed);
{ // dry-run changes nothing, prints no key
 const b=bucket(),{rep,s,out}=await go(args(m),b);
 assert.equal(rep.mode,'dry-run');assert.equal(b.size,8);assert.equal(s.log.deletes.length,0);
 assert.ok(!out.join('').includes('events/items/'),'no key on stdout');
}
{ // apply deletes exactly the manifest, readback ok
 const b=bucket(),{rep}=await go(args(m,['--apply','--confirm',D]),b);
 assert.equal(rep.deleted,5);assert.equal(rep.remaining,3);assert.deepEqual([...b.keys()].sort(),kept.map(r=>r.key).sort());
}
// refusals before any change
await refused(go(args(m,['--apply']),bucket()),'confirm_mismatch');
await refused(go(args(m,['--apply','--confirm','0'.repeat(64)]),bucket()),'confirm_mismatch');
await refused(go(args(m,[],'0'.repeat(64)),bucket()),'digest_mismatch');
await refused(go(args(m,[],D,4),bucket()),'count_mismatch');
await refused(go(args(m,[],D,5,2),bucket()),'retained_mismatch');
{ const b=bucket();b.set('events/pub/x.json',{etag:'p',size:1});await refused(go(args(m),b),'pub_not_empty'); }
{ const b=bucket();b.set(doomed[0].key,{etag:'other',size:1});await refused(go(args(m),b),'manifest_drift');assert.equal(b.size,8); }
{ const b=bucket();b.delete(doomed[0].key);await refused(go(args(m),b),'manifest_drift'); }
{ const b=bucket();b.set('events/items/9999999999000-new.json',{etag:'n',size:1});await refused(go(args(m),b),'retained_mismatch'); } // unknown extra writer
{ const bad=write([{...doomed[0],key:'events/items/'}]);await refused(go(args(bad,[],undefined,1,0),bucket()),'manifest_row'); }
{ const f=path.join(path.resolve('.'),'zz-manifest.json');fs.writeFileSync(f,'{}');try{await refused(go(args(f),bucket()),'manifest_in_repo');}finally{fs.unlinkSync(f);} }
await refused(go(['--bogus'],bucket()),'usage');
{ // object changes between preflight and its delete: STOP, nothing further deleted
 const b=bucket();let n=0;
 await refused(go(args(m,['--apply','--confirm',D]),b,{beforeHead:(k,bb)=>{if(++n===5)bb.set(k,{etag:'swapped',size:1});}}),'changed_before_delete');
 assert.ok(b.size>=5&&b.size<8);
}
{ // delete that does not take effect is reported
 const b=bucket();await refused(go(args(m,['--apply','--confirm',D]),b,{keep:true}),'still_present');
}
{ // a retained object touched during the run fails the readback
 const b=bucket();await refused(go(args(m,['--apply','--confirm',D]),b,{onDelete:(k,bb)=>{if(k===doomed.map(r=>r.key).sort().at(-1))bb.set(kept[0].key,{etag:'zz',size:1});}}),'readback_failed');
}
fs.rmSync(tmp,{recursive:true});
console.log('events-per-tick-r2-cleanup: ok');
