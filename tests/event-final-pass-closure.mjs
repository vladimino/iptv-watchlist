import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 P1.3b.2a: a FINAL import pass is bound to the exact closure it was listed under (the carrier's changed_at, stamped into its durable tool_version), with no clock comparison.
// Offline scratch sqlite only; nothing here touches R2, a migration apply or production.
import assert from 'node:assert/strict';
import {memorySource,world,legacy,putLegacy} from './event-history-import-lib.mjs';
import * as Import from '../src/event-history-import.js';

const A='2026-12-12T10:00:00.000Z',B='2026-12-12T10:20:00.000Z';
const FAR_AHEAD=()=>'2099-01-01T00:00:00.000Z'; // a skewed importer clock: the old started_at comparison would have accepted anything stamped like this
const closeAt=(w,at,reason='c2')=>w.sql(`UPDATE event_write_admission SET closed=1,changed_at='${at}',reason='${reason}' WHERE id=1`);
const reopenAt=(w,at)=>w.sql(`UPDATE event_write_admission SET closed=0,changed_at='${at}',reason='open' WHERE id=1`);
const seed=source=>{for(let i=0;i<3;i++)putLegacy(source,legacy('x'+i,'epg','2026-12-0'+(i+1)+'T10:00:00.000Z',{films:i}));};
const toolOf=(w,id)=>w.sql(`SELECT tool_version AS t,state AS s FROM event_import_pass WHERE pass_id=${id}`)[0];
const refuses=async(promise,pattern)=>{try{await promise;}catch(error){assert.match(String(error?.code??error?.message),pattern);return;}assert.fail('expected '+pattern);};

// 1. a final pass listed under closure A carries the A stamp, and its readiness (requireClosure) is accepted with the A witness
{
 const source=memorySource({pageSize:5});seed(source);
 const w=world({source});closeAt(w,A);
 const out=await Import.listingPass(w.env,source,{kind:'final',clock:FAR_AHEAD});
 assert.equal(out.complete,true);
 assert.equal(toolOf(w,out.passId).t,Import.CLOSURE_STAMP+A);
 // a non-final pass never carries a closure
 const other=await Import.listingPass(w.env,source,{kind:'verification'});
 assert.equal(toolOf(w,other.passId).t,Import.TOOL_VERSION);
}
// 2. an incomplete final listing begun under A (skewed clock ahead) cannot be resumed after reopen+reclose B: it is abandoned and a new pass is stamped B
{
 const source=memorySource({pageSize:1});seed(source);
 const w=world({source});closeAt(w,A);
 const first=await Import.listingPass(w.env,source,{kind:'final',clock:FAR_AHEAD,maxPages:1});
 assert.equal(first.complete,false);assert.equal(toolOf(w,first.passId).t,Import.CLOSURE_STAMP+A);
 reopenAt(w,'2026-12-12T10:10:00.000Z');closeAt(w,B);
 const second=await Import.listingPass(w.env,source,{kind:'final',clock:FAR_AHEAD});
 assert.notEqual(second.passId,first.passId,'the pass of closure A is not continued under closure B');
 assert.equal(toolOf(w,first.passId).s,'abandoned');
 assert.equal(toolOf(w,second.passId).t,Import.CLOSURE_STAMP+B);
 assert.equal(second.complete,true);
}
// 3. a reopen+reclose BETWEEN two pages of one listing (the batch asserts the closure): the page batch aborts, the pass is abandoned, nothing is completed
{
 let w2=null;
 const source=memorySource({pageSize:1,hooks:{onList:n=>{if(n===2){reopenAt(w2,'2026-12-12T10:10:00.000Z');closeAt(w2,B);}}}});seed(source);
 const w=world({source});w2=w;closeAt(w,A);
 await refuses(Import.listingPass(w.env,source,{kind:'final',clock:FAR_AHEAD}),/event_revision_moved|moved/i);
 assert.equal(w.sql("SELECT count(*) AS n FROM event_import_pass WHERE state='complete'")[0].n,0,'no complete pass spans two closures');
 assert.equal(w.sql("SELECT count(*) AS n FROM event_import_pass WHERE state='listing'")[0].n,0,'the pass was abandoned');
}
// 4. a stale COMPLETE final pass of closure A under a later closed and drained B is not accepted and cannot switch, even with a clock that makes started_at look current
{
 const source=memorySource({pageSize:5});seed(source);
 const w=world({source});closeAt(w,A);
 const done=await Import.listingPass(w.env,source,{kind:'final',clock:FAR_AHEAD});
 assert.equal(done.complete,true);
 reopenAt(w,'2026-12-12T10:10:00.000Z');closeAt(w,B);
 const r=await Import.switchReadiness(w.env,{legacyLink:{match:0},parity:{ok:true,pass:done.passId,checked:0,order:{feed:0}},requireClosure:true});
 assert.equal(r.accepted,false);assert.equal(r.acceptance.passClosureMismatch,true);
 assert.equal(r.closure??null,null,'no closure witness is emitted for a refused acceptance');
 // the switch condition itself refuses the stale pass (clock-free)
 assert.match(Import.SWITCH_CONDITION,/tool_version=\?\|\|\(SELECT changed_at FROM event_write_admission/);
 assert.equal(w.sql(`SELECT count(*) AS n FROM event_import_pass WHERE pass_id=${done.passId} AND tool_version='${Import.CLOSURE_STAMP}'||(SELECT changed_at FROM event_write_admission WHERE id=1)`)[0].n,0);
}
console.log('event final pass closure: stamped at creation, re-verified per page, resumption and acceptance bound to the exact closure, no clock comparison');
