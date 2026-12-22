import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-570 / ADR 0186 decision 5. The bounded admission step over the REAL ledger of the Watchlist repository (full migration chain), with a fake identity bridge. Offline.
// Proves: due rows only, at most three per step, the slug of the first-seen snapshot, resolved by a verified id or by another writer's link (no second write), a pending backoff, a transport stop that
// does not use up an attempt, terminal after the bounded attempts, a missing slug, leave keeping pending (ADR 0264), the epoch guard, and that membership is never touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as WatchlistD1 from '../src/watchlist-d1.js';
import {admissionStep,admissionStatusStep,STEP_LIMIT,AGE_REPORT_MS} from '../src/letterboxd-sync-admission.js';
import {effectWriters} from '../src/letterboxd-sync-effects.js';
import {POST_G1_CAPTURE_SQL} from './personal-g1-numbered.mjs';

const AGE_KEEP=WatchlistD1.LIMITS.keepSnapshots;
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-lbadm-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')+'\n'+POST_G1_CAPTURE_SQL;
const base=path.join(root,'base.sqlite');
{const r=sqliteSync(['-bail',base],{input:'PRAGMA foreign_keys=ON;\n'+chain});if(r.status!==0)throw new Error(r.stderr);}
let n=0;
const open=()=>{const file=path.join(root,'db-'+(n++)+'.sqlite');fs.copyFileSync(base,file);const r=sqliteSync(['-bail',file],{input:"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;"});if(r.status!==0)throw new Error(r.stderr);return {file,db:d1Standin(file)};};
const film=i=>({id:'f'+i,title:'F'+i,year:2000+i,url:'https://letterboxd.com/film/film-'+i+'/'});
const NOW=Date.parse('2026-11-21T12:00:00Z');
const GUARD='INSERT INTO watchlist_cas (id, ok) SELECT 1, 1 WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
const epochGuard=()=>[GUARD,[]];
const ctx=env=>({env,epoch:1,now:()=>NOW,deadline:NOW+600000});
async function publish(env,list,id,at){const r=await WatchlistD1.publishSnapshot(env,list,{scanId:id,observedAt:at,runId:'r-'+id,slotKey:'k'},{now:Date.parse(at)});assert.equal(r.ok,true,JSON.stringify(r));return r;}
const ledger=db=>Object.fromEntries(db.sql('SELECT lid,state,attempts,next_retry_at,last_reason,resolved_by FROM watchlist_admission_pending').map(r=>[r.lid,r]));

// AIR-599: the fake check answers like the real one: an explicit outcome per id, copied by the ledger. `entries` are outcomes {reason,attempts,nextAttemptAt,class?}.
const CLASS={rate_limited:'transport',forbidden:'transport',challenge:'transport',timeout:'transport',upstream_5xx:'transport',network_error:'transport',deferred:'not_now',diary_cap:'not_now',not_found:'gone',owner_dismissed:'settled'};
function identity({labels=[],entries={},links={},max=3,throws=false,counts={}}={}){
 const calls={resolve:[],links:0,routes:[]};
 return {calls,MAX_ATTEMPTS:max,reviewDelayMs:attempts=>Math.min(48*3600000,12*3600000*2**Math.min(Math.max(attempts-1,0),4)),
  resolve:async(env,items,opts)=>{calls.resolve.push(items.map(i=>i.lid+':'+i.slug));calls.routes.push(opts.route);calls.items=items;if(throws)throw new Error('x');
   const outcomes=new Map();for(const item of items){const e=entries[item.lid];if(e)outcomes.set(item.lid,{checked:true,class:e.class||CLASS[e.reason]||'definite',reason:e.reason,retryAt:e.nextAttemptAt??null,attempts:e.attempts,streak:e.streak||0,terminal:e.attempts>=max,...(e.envelopePending!==undefined?{envelopePending:e.envelopePending}:{})});}
   return {labels:new Map(labels.map(l=>[l,{}])),counts,outcomes};},
  diaryLinks:async(env,lids)=>{calls.links++;return new Map(lids.filter(l=>links[l]).map(l=>[l,{tmdb:links[l]}]));}};
}
const step=(env,id)=>admissionStep({repository:WatchlistD1,identity:id,epochGuard})(ctx(env),{limit:3,now:NOW});

// 0b. AIR-826: a deferral stamps the CHECK's own clock (`next = now` at its entry) as the retry time. With a clock that really advances (the check itself took 90 s, more than any fixed window), that stamp is later than the caller's
// earlier `now` but never later than the settlement clock: nothing changed, so it is NOT movement. A genuinely future short retry (30 s past the stamp) still is.
{
 for (const [future, expected] of [[0, 0], [30000, 1]]) {
  const {db}=open(),env={DB:db};
  await publish(env,[film(0)],'s1b'+future,'2026-11-21T09:40:00.000Z');
  let t=NOW;
  const base=identity({});
  const id={...base,resolve:async(e,items,opts)=>{t+=90000;const stamp=opts.clock();const retryAt=new Date(stamp+future).toISOString();
   return {labels:new Map(),counts:{},outcomes:new Map(items.map(i=>[i.lid,{checked:true,class:'not_now',reason:'deferred',retryAt,attempts:0,streak:0,terminal:false}]))};}};
  const out=await admissionStep({repository:WatchlistD1,identity:id,epochGuard})({env,epoch:1,now:()=>t,deadline:NOW+600000},{limit:3,now:NOW});
  assert.equal(out.counts.moved,expected,future?'a genuinely future retry is movement':'a retry that is only the check clock stamp is not movement, even after a >60 s check');
 }
}
// 0. AIR-697: `moved` counts CONFIRMED settlements only. A check that was attempted, or a not-now answer, leaves the same rows due and adds nothing (the Workflow's continuation relies on it as proof of progress).
{
 const {db}=open(),env={DB:db};
 await publish(env,[film(0),film(1),film(2)],'s1','2026-11-21T09:40:00.000Z');
 const id=identity({entries:{f0:{reason:'unavailable',class:'not_now',attempts:null},f1:{reason:'rate_limited',attempts:0,streak:1,nextAttemptAt:'2026-11-21T14:00:00.000Z'},f2:{reason:'review',attempts:1,nextAttemptAt:'2026-11-22T00:00:00.000Z'}}});
 const out=await step(env,id);
 assert.equal(out.counts.moved,2,'two rows moved (their pending settlement with a retry time was written); the not-now row did not');
 assert.deepEqual([ledger(db).f0.state,ledger(db).f0.attempts,ledger(db).f0.next_retry_at],['pending',0,null],'the not-now row is unchanged and still due');
 // a `deferred` answer that is settled as pending with the same attempts and no retry time restates the same due row: confirmed, but not movement
 const same=identity({entries:{f0:{reason:'deferred',attempts:0,nextAttemptAt:null}}});
 const rest=await step(env,same);
 assert.equal(rest.counts.moved,0,'a settlement that changes only the last reason leaves the row due and moves nothing');
 const idle=identity({entries:{f0:{reason:'unavailable',class:'not_now',attempts:null}}});
 const none=await step(env,idle);
 assert.equal(none.counts.moved,0,'only a not-now answer: nothing moved');assert.equal(none.resolved,0);
}
// 0b. AIR-697 (review of PR #1101, second round): the step reads its gauges and the pending total BEFORE it settles its rows. The final authoritative read of the real ledger afterwards does not report a row the step
// just resolved: a drained slot reports neither pending nor overdue work. An unreadable ledger is unknown (null), never a previous value.
{
 const {db}=open(),env={DB:db};
 await publish(env,[film(0)],'old','2026-11-01T09:40:00.000Z');   // older than the report age
 const id=identity({labels:['f0']});                                // the check verifies it: resolved
 const out=await step(env,id);
 assert.equal(ledger(db).f0.state,'resolved');
 assert.deepEqual([out.resolved,out.counts.overdue],[1,1],'the step itself still read the overdue gauge before it settled the row');
 const status=admissionStatusStep({repository:WatchlistD1});
 assert.deepEqual(await status(ctx(env)),{pending:0,overdue:0,overdueUnknown:0},'the final read does not report the resolved overdue row');
 // a row still pending and overdue is reported by the same read
 await publish(env,[film(0),film(1)],'new','2026-11-02T09:40:00.000Z');
 assert.deepEqual(await status(ctx(env)),{pending:1,overdue:1,overdueUnknown:0});
 // unreadable: null, never a number
 assert.equal(await status({...ctx(env),env:{DB:null}}),null);
 assert.equal(await admissionStatusStep({repository:{dueAdmissions:async()=>{throw new Error('d1');}}})(ctx(env)),null);
 assert.equal(await admissionStatusStep({repository:{dueAdmissions:async()=>({ok:false,reason:'unavailable'})}})(ctx(env)),null);
 assert.deepEqual(await admissionStatusStep({repository:{dueAdmissions:async()=>({ok:true,rows:[],pending:2,overdue:null,overdueUnknown:undefined})}})(ctx(env)),{pending:2,overdue:null,overdueUnknown:null},'a value the ledger did not answer is unknown');
 // it writes nothing
 const before=JSON.stringify(db.sql('SELECT lid,state,attempts,next_retry_at,last_reason FROM watchlist_admission_pending ORDER BY lid'));
 await status(ctx(env));assert.equal(JSON.stringify(db.sql('SELECT lid,state,attempts,next_retry_at,last_reason FROM watchlist_admission_pending ORDER BY lid')),before);
}
// 1. Promotion puts every added id in the ledger once; the step takes at most three, oldest first, with the slug of the member URL.
{
 const {db}=open(),env={DB:db};
 await publish(env,[film(0),film(1),film(2),film(3),film(4)],'s1','2026-11-21T09:40:00.000Z');
 assert.equal(Object.keys(ledger(db)).length,5);
 const id=identity({labels:['f0'],entries:{f1:{reason:'review',attempts:1,nextAttemptAt:'2026-11-22T00:00:00.000Z'},f2:{reason:'rate_limited',attempts:0,streak:1,nextAttemptAt:'2026-11-21T14:00:00.000Z'}}});
 const out=await step(env,id);
 assert.deepEqual(id.calls.resolve,[['f0:film-0','f1:film-1','f2:film-2']],'three ids, slugs from the member URLs, in ledger order');
 assert.deepEqual(id.calls.routes,['watchlist_admission'],'the check is told its caller');
 assert.equal(STEP_LIMIT,3);
 const l=ledger(db);
 assert.equal(l.f0.state,'resolved');assert.match(l.f0.resolved_by,/^identity:/);
 assert.deepEqual([l.f1.state,l.f1.attempts,l.f1.next_retry_at,l.f1.last_reason],['pending',1,'2026-11-22T00:00:00.000Z','review']);
 assert.deepEqual([l.f2.state,l.f2.attempts,l.f2.next_retry_at,l.f2.last_reason],['pending',0,'2026-11-21T14:00:00.000Z','rate_limited'],'a transport stop does not use up an attempt and waits for its backoff');
 assert.deepEqual([out.counts.transport,out.counts.definite],[1,1]);
 assert.equal(out.counts.moved,3,'AIR-697: one resolved row and two pending rows whose attempt/backoff settlement was confirmed are durable movement');
 assert.equal(l.f3.state,'pending');assert.equal(l.f3.attempts,0);
 assert.deepEqual([out.resolved,out.terminal],[1,0]);
 // The next step: f1 and f2 are not due yet (retry times in the future / f2 at 14:00), so the next ones go.
 const id2=identity({labels:['f3','f4']});const out2=await step(env,id2);
 assert.deepEqual(id2.calls.resolve,[['f3:film-3','f4:film-4']]);assert.equal(out2.resolved,2);
 assert.deepEqual(db.sql('SELECT COUNT(*) AS n FROM watchlist_member')[0],{n:5},'membership is untouched by admission');
}
// 2. Another writer admitted the Film first (a link exists): resolved from that link with no identity check of its own result needed, and no second write.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 const id=identity({links:{f0:'603'}});await step(env,id);
 // AIR-826: NO outcome at all is unknown completion too — an inferred Personal link alone never settles it (an owed tagged proof could still be retained); the row stays due.
 assert.deepEqual([ledger(db).f0.state,ledger(db).f0.resolved_by],['pending',null]);
}
// 2b. (AIR-826 residual) Completion unknown fails closed: an outcome carrying NO positively-proven absence
// of an owed tagged proof never settles on an inferred link; the same link settles only when the outcome
// positively proves no obligation (`envelopePending:false`, the final-entry sweep's explicit absence).
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 const unknown=identity({entries:{f0:{reason:'upstream_5xx',attempts:0,streak:1,nextAttemptAt:'2026-11-21T14:00:00.000Z'}},links:{f0:'603'}});await step(env,unknown);
 assert.deepEqual([ledger(db).f0.state,ledger(db).f0.resolved_by],['pending',null],'missing envelopePending on an existing outcome is unknown completion: no settlement on the inferred link');
}
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 const known=identity({entries:{f0:{reason:'upstream_5xx',attempts:0,streak:1,nextAttemptAt:'2026-11-21T14:00:00.000Z',envelopePending:false}},links:{f0:'603'}});await step(env,known);
 assert.deepEqual([ledger(db).f0.state,ledger(db).f0.resolved_by],['resolved','identity:603'],'positively proven absence keeps the legacy non-owed link settlement');
}
// 2c. (AIR-826 residual) A `settled/linked` outcome that rests only on a pre-existing Personal link obeys the same obligation predicate:
// owed/unknown (failed clear, refused reservation) keeps the row due; explicit absence settles; a genuinely verified settlement stays distinct.
{
 const run=async(entry)=>{const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');const id=identity({entries:{f0:entry},links:{f0:'603'}});await step(env,id);return [ledger(db).f0.state,ledger(db).f0.resolved_by];};
 assert.deepEqual(await run({class:'settled',reason:'linked',attempts:0,envelopePending:true}),['pending',null],'owed: settled/linked on an inferred link does not resolve the row');
 assert.deepEqual(await run({class:'settled',reason:'linked',attempts:0}),['pending',null],'unknown (no flag): fails closed');
 assert.deepEqual(await run({class:'settled',reason:'linked',attempts:0,envelopePending:false}),['resolved','identity:603'],'positively proven absence resolves');
 assert.deepEqual(await run({class:'settled',reason:'verified',attempts:0,envelopePending:true}),['resolved','identity:603'],'an actually verified settlement stays distinct and resolves');
}
// 2d. (AIR-826 residual) Ambiguous completion stays pending through a capped shared count; ADR 0252: a charged outcome past the former cap ends nothing either, it stays pending at the last tier.
{
 const run=async(entry)=>{const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');const id=identity({entries:{f0:entry},links:{f0:'603'}});const out=await step(env,id);return [ledger(db).f0.state,out.terminal];};
 assert.deepEqual(await run({class:'settled',reason:'linked',attempts:3,envelopePending:true}),['pending',0],'rejected settled/linked + capped shared count stays pending');
 assert.deepEqual(await run({class:'not_now',reason:'in_flight',attempts:3,envelopePending:true}),['pending',0],'in-flight owed outcome with a capped count stays pending');
 assert.deepEqual(await run({class:'not_now',reason:'in_flight',attempts:3}),['pending',0],'in-flight unknown (no flag) with a capped count stays pending');
 assert.deepEqual(await run({class:'definite',reason:'review',attempts:3,envelopePending:true}),['pending',0],'ADR 0252: an actual charged definite outcome at the former cap ends nothing');
}
// 3. ADR 0252 decision 6: no attempt count ends a row. Past the former cap the row stays pending with its attempts and reason, backed off at the last tier (strictly after the settlement clock), and it is due again after that.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 const fail=a=>identity({entries:{f0:{reason:'tmdb_mismatch',attempts:a,nextAttemptAt:'2026-11-21T11:59:00.000Z'}},max:3});
 await step(env,fail(1));assert.deepEqual([ledger(db).f0.state,ledger(db).f0.attempts],['pending',1]);
 await step(env,fail(2));assert.deepEqual([ledger(db).f0.state,ledger(db).f0.attempts],['pending',2]);
 const out=await step(env,fail(3));assert.deepEqual([ledger(db).f0.state,ledger(db).f0.attempts,ledger(db).f0.last_reason],['pending',3,'tmdb_mismatch']);assert.equal(out.terminal,0);
 assert.ok(Date.parse(ledger(db).f0.next_retry_at)>NOW,'a positive future retry at the last tier: '+ledger(db).f0.next_retry_at);
 const id=identity();const again=await step(env,id);assert.equal(id.calls.resolve.length,0,'not re-selected in the same slot');assert.equal(again.resolved,0);
 const later=identity({entries:{f0:{reason:'tmdb_mismatch',attempts:4,nextAttemptAt:'2026-11-30T00:00:00.000Z'}},max:3});
 await admissionStep({repository:WatchlistD1,identity:later,epochGuard})(ctx(env),{limit:3,now:NOW+72*3600000});
 assert.deepEqual([ledger(db).f0.state,ledger(db).f0.attempts],['pending',4],'due again after the last tier, and counted');
}
// 4. A member without a usable film URL has no slug: charged once on the shared entry, backed off, eventually terminal.
{
 const {db}=open(),env={DB:db};await publish(env,[{id:'f0',title:'F0',year:2000,url:'https://letterboxd.com/film/UPPER_case/'}],'s1','2026-11-21T09:40:00.000Z');
 const id=identity({entries:{f0:{reason:'slug_missing',attempts:1,nextAttemptAt:'2026-11-22T00:00:00.000Z'}}});await step(env,id);
 // AIR-599: the row is offered without a slug and the check charges `slug_missing` on the shared entry, once; the ledger copies it.
 assert.deepEqual(id.calls.resolve,[['f0:null']]);assert.deepEqual([ledger(db).f0.state,ledger(db).f0.attempts,ledger(db).f0.last_reason],['pending',1,'slug_missing']);
}
// 5. A step that is not reached (budget, facts not durable yet) leaves the row due and unchanged; a throwing bridge is an error that changes no row.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 await step(env,identity());assert.deepEqual([ledger(db).f0.state,ledger(db).f0.attempts,ledger(db).f0.next_retry_at],['pending',0,null]);
 const out=await step(env,identity({throws:true}));assert.equal(out.error,'identity_check_failed');assert.equal(ledger(db).f0.attempts,0);
}
// 6. The epoch guard: no guard function is no step; a failing guard (stale epoch) writes nothing.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 const none=await admissionStep({repository:WatchlistD1,identity:identity({labels:['f0']})})(ctx(env),{});assert.equal(none.error,'epoch_guard_absent');
 const bad=admissionStep({repository:WatchlistD1,identity:identity({labels:['f0']}),epochGuard:()=>['INSERT INTO watchlist_cas (id, ok) SELECT 1, 0 WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok',[]]});
 await bad(ctx(env),{});assert.equal(ledger(db).f0.state,'pending','a stale epoch resolved nothing');
}
// 7. AIR-974 / ADR 0264: an id removed before it resolved stays pending (removal_enqueue is O3 Ratings enqueue only); a resolved one is left alone.
{
 const {db}=open(),env={DB:db};
 await publish(env,[film(0),film(1)],'s1','2026-11-21T09:40:00.000Z');
 await step(env,identity({labels:['f1']}));assert.deepEqual([ledger(db).f0.state,ledger(db).f1.state],['pending','resolved']);
 const second=await WatchlistD1.publishSnapshot(env,[film(5)],{scanId:'s2',observedAt:'2026-11-21T16:00:00.000Z',runId:'r2',slotKey:'k'},{now:Date.parse('2026-11-21T16:00:00.000Z')});
 assert.equal(second.ok,true,JSON.stringify(second));assert.deepEqual(second.removed.sort(),['f0','f1']);
 const writers=effectWriters({repository:WatchlistD1,facts:{applyWatchlistScan:async()=>({})},retention:{UNIT_CAP:2,writerOpen:async()=>false},removal:{enqueue:async()=>{}},tmdbOf:async()=>new Map(),removalRef:async(e,s)=>({eventKey:'events/items/0000000000001-x.json',sourceRunId:s.runId,at:s.observedAt}),epochGuard});
 for(let i=0;i<20;i++){const next=(await WatchlistD1.pendingEffects(env)).effects[0];if(!next)break;const receipt=await writers[next.effect]({env,epoch:1,now:()=>NOW},next);assert.ok(receipt,next.effect);const done=await WatchlistD1.completeEffect(env,{snapshotId:next.snapshotId,effect:next.effect,receipt},{now:NOW,guards:[epochGuard()]});assert.equal(done.ok,true);}
 assert.deepEqual([ledger(db).f0.state,ledger(db).f1.state],['pending','resolved'],'f0 left before it resolved and stays pending; f1 keeps its resolution');
 assert.equal(ledger(db).f5.state,'pending','a newly added id is pending');
 const due=await WatchlistD1.dueAdmissions(env,{now:NOW,limit:5});
 assert.ok(due.rows.some(row=>row.lid==='f0'),'a departed pending id is still due');
 assert.equal(fs.readFileSync('src/letterboxd-sync-effects.js','utf8').includes('supersedeAdmissions'),false,'removal_enqueue does not call supersedeAdmissions');
}
// 7b. Review: the identity check (its Ratings documents and canonical admission) runs with the epoch-fenced env; the ledger settle carries the guard as before.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 let seen=null;const id=identity({});const resolve=id.resolve;id.resolve=async(e,items,opts)=>{seen=e;return resolve(e,items,opts);};
 await admissionStep({repository:WatchlistD1,identity:id,epochGuard,fenceEnv:(e,epoch)=>({...e,fenced:true,epoch})})(ctx(env),{});
 assert.deepEqual([seen.fenced,seen.epoch],[true,1]);
}
// 7c. AIR-599 / ADR 0207 decision 4b: age no longer ends a row. A row pending longer than 14 days under a transport outage is NOT terminated (no `age_exceeded`), keeps its attempts and its place, and is
// REPORTED (`overdue`). Its queue position (first-seen version) stays ahead of newer rows.
{
 const {db}=open(),env={DB:db};
 await publish(env,[film(0),film(1)],'old','2026-11-01T09:40:00.000Z');
 await WatchlistD1.publishSnapshot(env,[film(0),film(1),film(2)],{scanId:'new',observedAt:'2026-11-20T09:40:00.000Z',runId:'r',slotKey:'k'},{now:Date.parse('2026-11-20T09:40:00.000Z')});
 const id=identity({entries:{f0:{reason:'forbidden',attempts:0,streak:3,nextAttemptAt:'2026-11-21T13:00:00.000Z'},f1:{reason:'rate_limited',attempts:0,streak:2,nextAttemptAt:'2026-11-21T12:30:00.000Z'},f2:{reason:'rate_limited',attempts:0,nextAttemptAt:'2026-11-21T12:15:00.000Z'}}});
 const out=await step(env,id);
 assert.deepEqual(id.calls.resolve,[['f0:film-0','f1:film-1','f2:film-2']],'the old rows are still checked, oldest first');
 const l=ledger(db);
 assert.deepEqual([l.f0.state,l.f0.attempts,l.f0.last_reason,l.f1.state,l.f1.attempts],['pending',0,'forbidden','pending',0],'no termination by age, no attempt for a transport stop');
 assert.ok(!Object.values(l).some(row=>row.last_reason==='age_exceeded'));
 assert.equal(out.terminal,0);assert.equal(out.counts.overdue,2,'the two rows older than 14 days are reported');assert.equal(out.counts.transport,3);
 assert.ok(NOW-Date.parse('2026-11-01T09:40:00.000Z')>AGE_REPORT_MS&&NOW-Date.parse('2026-11-20T09:40:00.000Z')<AGE_REPORT_MS);
 assert.equal(fs.readFileSync('src/letterboxd-sync-admission.js','utf8').includes("'age_exceeded'"),false,'age_exceeded is no longer a terminal reason');
}
// 7d. AIR-599: one shared check budget. The ledger COPIES the entry's count from the outcome (never adds to it): a stale entry is never charged again, a repeated settle (a restart between the check and
// the settle) changes nothing, and the count keeps counting. A 404 is `gone` and counts; the sixth makes the row visible at the cap and ends nothing (ADR 0252).
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 const stale=identity({entries:{f0:{reason:'tmdb_mismatch',attempts:2,nextAttemptAt:'2026-11-22T00:00:00.000Z',class:'definite'}}});
 await step(env,stale);assert.equal(ledger(db).f0.attempts,2);
 const later=Date.parse('2026-11-22T01:00:00.000Z');
 await admissionStep({repository:WatchlistD1,identity:stale,epochGuard})({...ctx(env),now:()=>later},{now:later});
 assert.equal(ledger(db).f0.attempts,2,'the same outcome copied twice charges nothing (restart between check and settle, stale entry)');
 const six=identity({entries:{f0:{reason:'not_found',attempts:6,nextAttemptAt:'2026-11-24T00:00:00.000Z'}},max:6});
 const out=await admissionStep({repository:WatchlistD1,identity:six,epochGuard})({...ctx(env),now:()=>later+48*3600000},{now:later+48*3600000});
 assert.deepEqual([ledger(db).f0.state,ledger(db).f0.attempts,ledger(db).f0.last_reason],['pending',6,'not_found'],'ADR 0252: six real checks end nothing; the row stays pending and visible (atCap is a label)');assert.equal(out.counts.atCap,1);assert.equal(out.counts.gone,1);
}
// 7d2. AIR-599: the Watchlist caller at a full Diary document gets `diary_cap`: not now, no attempt, its row keeps its place (due again at the next run).
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 const id=identity({entries:{f0:{reason:'diary_cap',attempts:0,nextAttemptAt:null}},counts:{capRefused:1}});
 const out=await step(env,id);
 assert.deepEqual([ledger(db).f0.state,ledger(db).f0.attempts,ledger(db).f0.next_retry_at,ledger(db).f0.last_reason],['pending',0,null,'diary_cap']);assert.equal(out.counts.capRefused,1);assert.equal(out.counts.notNow,1);
 // the row's attempts are offered as the seed of a new shared entry (the ledger's count is not reset by a missing entry)
 assert.deepEqual(id.calls.items.map(i=>[i.lid,i.attempts]),[['f0',0]]);
}
// 7d3. AIR-599: the owner dismissed the shared entry: the row is terminal `owner_dismissed`, no attempt.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 await step(env,identity({entries:{f0:{reason:'owner_dismissed',attempts:1,nextAttemptAt:null}}}));
 assert.deepEqual([ledger(db).f0.state,ledger(db).f0.last_reason],['terminal','owner_dismissed']);
}
// 7d4. ADR 0252 decision 10: a legacy terminal row of an id still on the Watchlist is reopened lazily and fenced; an owner dismissal, a row whose id left the list and a concurrent owner action are never reopened.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0),film(1),film(2)],'s1','2026-11-21T09:40:00.000Z');
 const set=(lid,state,reason,attempts)=>db.prepare("UPDATE watchlist_admission_pending SET state=?, last_reason=?, attempts=?, next_retry_at=NULL WHERE lid=?").bind(state,reason,attempts,lid).run();
 await set('f0','terminal','history_exhausted',6);await set('f1','terminal','owner_dismissed',6);await set('f2','terminal','age_exceeded',1);
 const id=identity({});
 const first=await step(env,id);
 assert.deepEqual([ledger(db).f0.state,ledger(db).f0.attempts,ledger(db).f0.last_reason],['pending',6,'history_exhausted'],'the cap-written terminal row is reopened with its attempts and reason kept: '+JSON.stringify(first));
 assert.equal(ledger(db).f1.state,'terminal','the owner dismissal stays whatever its attempts');
 assert.equal(ledger(db).f1.last_reason,'owner_dismissed');
 await step(env,identity({}));
 assert.equal(ledger(db).f2.state,'pending','age-only below the cap, still on the list, is reopened (one per step)');
 // a fenced write: the row changed after it was read (an owner dismissal lands between): it matches nothing
 await set('f0','terminal','history_exhausted',6);
 const real=WatchlistD1.reopenLegacyTerminal;
 const raced=await real({DB:{...db,prepare:(...a)=>db.prepare(...a),batch:async list=>{await db.prepare("UPDATE watchlist_admission_pending SET last_reason='owner_dismissed', updated_at='2030-01-01T00:00:00.000Z' WHERE lid='f0'").run();return db.batch(list);}}},{now:NOW,limit:1},{guards:[epochGuard(1)]});
 assert.equal(ledger(db).f0.state,'terminal','the owner decision stands');assert.equal(ledger(db).f0.last_reason,'owner_dismissed');
 void raced;
}
// 7d6. ADR 0252 decision 10: the mutually exclusive classes, the unknown cadence, and the membership fence INSIDE the reopening statement.
{
 assert.deepEqual(['owner_dismissed','age_exceeded','fetch_failed','not_found','history_exhausted','source_unavailable',null,'something_new'].map(reason=>WatchlistD1.classifyLegacyTerminal(reason,6)),['owner','age','exhaustion','exhaustion','exhaustion','exhaustion','unknown','unknown']);
 for(const reason of WatchlistD1.LEGACY_EXHAUSTION_REASONS)assert.equal(WatchlistD1.classifyLegacyTerminal(reason,6),'exhaustion',reason);
 assert.equal(WatchlistD1.classifyLegacyTerminal('fetch_failed',5),'unknown','class 4 is the cap at or above the cap only: below it the row was not ended by the cap');
 assert.equal(WatchlistD1.classifyLegacyTerminal('age_exceeded',1),'age','class 3 irrespective of attempts');
 for(const conflict of ['lid_claim_conflict','other_code_on_film','canonical_mismatch','source_changed'])assert.equal(WatchlistD1.classifyLegacyTerminal(conflict,9),'unknown',conflict+' is not an exhaustion reason: a conflict-shaped terminal is reconciled by its check, never reopened in bulk');
 const {db}=open(),env={DB:db};await publish(env,[film(0),film(1),film(2)],'s1','2026-11-21T09:40:00.000Z');
 const set=(lid,state,reason,attempts,at)=>db.prepare("UPDATE watchlist_admission_pending SET state=?, last_reason=?, attempts=?, next_retry_at=NULL, resolved_by='kept-proof', updated_at=? WHERE lid=?").bind(state,reason,attempts,at,lid).run();
 const fresh=new Date(NOW-3600000).toISOString(),old=new Date(NOW-49*3600000).toISOString();
 await set('f0','terminal','mystery_reason',9,fresh);await set('f1','terminal','mystery_reason',9,old);await set('f2','terminal','fetch_failed',9,fresh);
 const ctx={guards:[epochGuard(1)]};
 const first=await WatchlistD1.reopenLegacyTerminal(env,{now:NOW,limit:3},ctx);
 assert.equal(first.ok,true);
 assert.equal(ledger(db).f2.state,'pending','a known exhaustion reason is reopened');
 assert.equal(ledger(db).f0.state,'terminal','an unknown row whose last write is newer than the last tier is NOT reopened (no blanket reopening)');
 assert.equal(ledger(db).f1.state,'terminal','an unknown row is reconciled one per call, after the known rows: it waited behind a known one this call');
 const second=await WatchlistD1.reopenLegacyTerminal(env,{now:NOW,limit:3},ctx);
 assert.equal(ledger(db).f1.state,'pending','the aged unknown row is reconciled by ONE check at the last-tier cadence');
 assert.equal(ledger(db).f1.last_reason,'mystery_reason');assert.equal(ledger(db).f1.attempts,9);
 assert.equal(db.sql("SELECT resolved_by FROM watchlist_admission_pending WHERE lid='f1'")[0].resolved_by,WatchlistD1.LEGACY_UNKNOWN_MARK+'|kept-proof','a reopened unknown row carries its obligation and RETAINS the proof it already held (ADR 0252: no evidence destroyed); reason and attempts are preserved');
 assert.equal(WatchlistD1.legacyUnknownMarked(WatchlistD1.LEGACY_UNKNOWN_MARK+'|kept-proof'),true);assert.equal(WatchlistD1.legacyUnknownMarked('kept-proof'),false);assert.equal(WatchlistD1.legacyUnknownMarked(null),false);
 assert.equal(ledger(db).f0.state,'terminal');void second;
 // ineligible unknown rows never mask an eligible older one: two fresh unknown rows and one aged unknown row at limit 1 -> the aged one is reconciled
 {
  const {db:dbm}=open(),envm={DB:dbm};await publish(envm,[film(0),film(1),film(2)],'sm','2026-11-21T09:40:00.000Z');
  const setm=(lid,at)=>dbm.prepare("UPDATE watchlist_admission_pending SET state='terminal', last_reason='mystery_reason', attempts=9, next_retry_at=NULL, updated_at=? WHERE lid=?").bind(at,lid).run();
  await setm('f0',fresh);await setm('f1',fresh);await setm('f2',old);
  await WatchlistD1.reopenLegacyTerminal(envm,{now:NOW,limit:1},ctx);
  assert.deepEqual([ledger(dbm).f0.state,ledger(dbm).f1.state,ledger(dbm).f2.state],['terminal','terminal','pending'],'the eligible unknown row is reached behind two ineligible ones');
  // a known reason below the cap is not the cap's write
  await dbm.prepare("UPDATE watchlist_admission_pending SET state='terminal', last_reason='fetch_failed', attempts=3, updated_at=? WHERE lid='f0'").bind(fresh).run();
  await WatchlistD1.reopenLegacyTerminal(envm,{now:NOW,limit:3},ctx);
  assert.equal(ledger(dbm).f0.state,'terminal','below the cap it is unknown, and not yet aged: not reopened');
 }
 // the id leaves the Watchlist between the read and the write: the on-list predicate is part of the UPDATE, so it matches nothing
 await set('f2','terminal','fetch_failed',9,fresh);
 const racing={DB:{...db,prepare:(...a)=>db.prepare(...a),batch:async list=>{await db.prepare("DELETE FROM watchlist_member WHERE lid='f2'").run();return db.batch(list);}}};
 const raced=await WatchlistD1.reopenLegacyTerminal(racing,{now:NOW,limit:1},ctx);
 assert.equal(ledger(db).f2.state,'terminal','membership changed inside the transition: never reopened');void raced;
}
// 7d6b. ADR 0252 decision 10, class 5: the unknown row's one reconciliation. An undecided answer keeps the unknown reason and waits at the last tier; a decided (charged) answer replaces it.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0),film(1)],'su','2026-11-21T09:40:00.000Z');
 const old=new Date(NOW-49*3600000).toISOString();
 await db.prepare("UPDATE watchlist_admission_pending SET state='pending', last_reason='mystery_reason', attempts=9, next_retry_at=NULL, resolved_by='legacy_unknown_recheck', updated_at=? WHERE lid IN ('f0','f1')").bind(old).run();
 const id={...identity({}),resolve:async(e,items)=>({labels:new Map(),counts:{},outcomes:new Map(items.map(i=>[i.lid,i.lid==='f0'?{checked:true,class:'not_now',reason:'deferred',retryAt:null,attempts:9,streak:0,terminal:false}:{checked:true,class:'definite',reason:'redirect_loop',retryAt:null,attempts:10,streak:0,terminal:false}]))})};
 await admissionStep({repository:WatchlistD1,identity:id,epochGuard})(ctx(env),{limit:3,now:NOW});
 assert.equal(ledger(db).f0.last_reason,'mystery_reason','an undecided answer keeps the unknown reason (the classification is retained)');
 assert.ok(Date.parse(ledger(db).f0.next_retry_at)>NOW,'and waits at the last tier');
 assert.equal(ledger(db).f1.last_reason,'redirect_loop','a decided answer replaces it');
 const again=await admissionStep({repository:WatchlistD1,identity:{...id,resolve:async()=>{throw new Error('must not be offered')}},epochGuard})(ctx(env),{limit:3,now:NOW});
 assert.equal(again.error,undefined,'neither row is due again in the same slot: nothing is offered');
}
// 7d7. ADR 0252 decision 5: `no_progress` is aggregate. A healthy row behind a whole non-moving batch is still offered in the same step; an all-non-moving pass ends; a transport stop is kept (no loop).
{
 const deferred=ids=>({labels:new Map(),counts:{},outcomes:new Map(ids.map(lid=>[lid,{checked:true,class:'not_now',reason:'deferred',retryAt:null,attempts:0,streak:0,terminal:false}]))});
 const {db}=open(),env={DB:db};await publish(env,[film(0),film(1),film(2),film(3)],'s1','2026-11-21T09:40:00.000Z');
 const calls=[];
 const id={...identity({}),resolve:async(e,items)=>{calls.push(items.map(i=>i.lid));return items.some(i=>i.lid==='f3')?{labels:new Map([['f3',{}]]),counts:{},outcomes:new Map(items.map(i=>[i.lid,i.lid==='f3'?{checked:true,class:'settled',reason:'verified',attempts:0}:{checked:true,class:'not_now',reason:'deferred',retryAt:null,attempts:0,streak:0,terminal:false}]))}:deferred(items.map(i=>i.lid));}};
 const out=await admissionStep({repository:WatchlistD1,identity:id,epochGuard})(ctx(env),{limit:3,now:NOW});
 assert.deepEqual(calls,[['f0','f1','f2'],['f3']],'the fourth due row is offered in the same step after the non-moving batch: '+JSON.stringify(calls));
 assert.equal(ledger(db).f3.state,'resolved');assert.equal(out.resolved,1);assert.ok(out.counts.moved>=1,'movement is only what was settled');
 // all rows non-moving: every row is offered once, then the step ends (no unconditional retry loop)
 const {db:db2}=open(),env2={DB:db2};await publish(env2,[film(0),film(1),film(2),film(3),film(4)],'s2','2026-11-21T09:40:00.000Z');
 const calls2=[];
 const none={...identity({}),resolve:async(e,items)=>{calls2.push(items.map(i=>i.lid));return deferred(items.map(i=>i.lid));}};
 const idle=await admissionStep({repository:WatchlistD1,identity:none,epochGuard})(ctx(env2),{limit:3,now:NOW});
 assert.deepEqual(calls2,[['f0','f1','f2'],['f3','f4']],JSON.stringify(calls2));assert.equal(idle.counts.moved,0,'nothing manufactured');assert.equal(idle.resolved,0);
 // a transport stop closes the step: the real stop is kept
 const {db:db3}=open(),env3={DB:db3};await publish(env3,[film(0),film(1),film(2),film(3)],'s3','2026-11-21T09:40:00.000Z');
 const calls3=[];
 const stop={...identity({}),resolve:async(e,items)=>{calls3.push(items.length);return {labels:new Map(),counts:{},outcomes:new Map(items.map(i=>[i.lid,{checked:true,class:'transport',reason:'rate_limited',retryAt:null,attempts:0,streak:1,terminal:false}]))};}};
 await admissionStep({repository:WatchlistD1,identity:stop,epochGuard})(ctx(env3),{limit:3,now:NOW});
 assert.deepEqual(calls3,[3],'a transport stop is not retried in a loop');
 // ADR 0252 decision 5: 13 non-moving rows then a healthy one. The step's pass cap cuts the first step (`stopped: budget`) with a cursor; the continuation, given that cursor, reaches the healthy row and never re-offers the carried ids; without the cursor it would starve.
 {const {db:db5}=open(),env5={DB:db5};await publish(env5,[...Array.from({length:13},(_,i)=>film(i)),film(99)],'s5','2026-11-21T09:40:00.000Z');
  const calls5=[];const lid13=Array.from({length:14},(_,i)=>'f'+i);
  const pick={...identity({}),resolve:async(e,items)=>{calls5.push(items.map(i=>i.lid));return items.some(i=>i.lid==='f99')?{labels:new Map([['f99',{}]]),counts:{},outcomes:new Map(items.map(i=>[i.lid,i.lid==='f99'?{checked:true,class:'settled',reason:'verified',attempts:0}:{checked:true,class:'not_now',reason:'deferred',retryAt:null,attempts:0,streak:0,terminal:false}]))}:deferred(items.map(i=>i.lid));}};
  const step5=admissionStep({repository:WatchlistD1,identity:pick,epochGuard});
  const first=await step5(ctx(env5),{limit:3,now:NOW});
  assert.equal(first.stopped,'budget','twelve rows in four passes is the cap');assert.equal(first.cursor.length,12,'every offered id is carried');
  assert.equal(first.resolved,0);assert.ok(!calls5.flat().includes('f99'));
  const second=await step5(ctx(env5),{limit:3,now:NOW,exclude:first.cursor});
  assert.equal(second.resolved,1,'the healthy 13th+ row is reached through the cursor');
    assert.ok(!calls5.slice(4).flat().some(l=>first.cursor.includes(l)),'no carried id is re-offered: '+JSON.stringify(calls5.slice(4)));void lid13;}
 // an exhausted invocation budget ends the step
 const {db:db4}=open(),env4={DB:db4};await publish(env4,[film(0),film(1),film(2),film(3)],'s4','2026-11-21T09:40:00.000Z');
 const calls4=[];
 const spent={...identity({}),resolve:async(e,items)=>{calls4.push(items.length);return deferred(items.map(i=>i.lid));}};
 await admissionStep({repository:WatchlistD1,identity:spent,epochGuard})({env:env4,epoch:1,now:()=>NOW,deadline:NOW},{limit:3,now:NOW});
 assert.deepEqual(calls4,[3],'no second pass past the deadline');
}
// 7d6c. ADR 0252 decision 10 (review): an unknown legacy row below the former cap keeps its reason and waits at the last tier on an undecided answer; reopening an unknown row clears a preexisting future retry so the one reconciliation check is not blocked.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s6c','2026-11-21T09:40:00.000Z');
 await db.prepare("UPDATE watchlist_admission_pending SET attempts=2, last_reason='mystery_reason', resolved_by='legacy_unknown_recheck' WHERE lid='f0'").run();
 const id={...identity({}),resolve:async(e,items)=>({labels:new Map(),counts:{},outcomes:new Map(items.map(i=>[i.lid,{checked:false,class:'not_now',reason:'deferred',attempts:2,retryAt:null,streak:0,terminal:false}]))})};
 await admissionStep({repository:WatchlistD1,identity:id,epochGuard})(ctx(env),{limit:3,now:NOW});
 const row=ledger(db).f0;assert.equal(row.last_reason,'mystery_reason','the unknown reason survives an undecided answer');assert.ok(row.next_retry_at&&Date.parse(row.next_retry_at)>NOW,'waits at the last tier');
 const {db:d2}=open(),e2={DB:d2};await publish(e2,[film(1)],'s6d','2026-11-21T09:40:00.000Z');
 await d2.prepare("UPDATE watchlist_admission_pending SET state='terminal', attempts=3, last_reason=NULL, next_retry_at='2099-01-01T00:00:00.000Z', updated_at='2026-11-01T00:00:00.000Z' WHERE lid='f1'").run();
 const r=await WatchlistD1.reopenLegacyTerminal(e2,{now:NOW,limit:1},ctx(e2));
 assert.equal(r.classes.unknown,1);assert.equal(ledger(d2).f1.state,'pending');assert.equal(ledger(d2).f1.next_retry_at,null,'a future retry no longer blocks the reconciliation');
}
// 7d6d. ADR 0252 decision 10 (review P1.2c): a reopened unknown legacy row owes ONE check. No outcome, an unreadable source, an uncounted answer or an undecided one keeps the mark, the reason (NULL included) and the attempts,
// charges nothing, invents no movement and waits the last tier, repeating; an answered check clears the mark.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0),film(1),film(2)],'s6e','2026-11-21T09:40:00.000Z');
 const mark=WatchlistD1.LEGACY_UNKNOWN_MARK;
 await db.prepare("UPDATE watchlist_admission_pending SET attempts=3, last_reason=NULL, resolved_by=? WHERE lid IN ('f0','f1','f2')").bind(mark).run();
 const none={...identity({}),resolve:async(e,items)=>({labels:new Map(),counts:{},outcomes:new Map(items.filter(i=>i.lid!=='f2').map(i=>[i.lid,i.lid==='f1'?{checked:false,class:'not_now',reason:'deferred',attempts:3,retryAt:null,streak:0,terminal:false}:null]).filter(x=>x[1]))})};
 const out=await admissionStep({repository:WatchlistD1,identity:none,epochGuard})(ctx(env),{limit:3,now:NOW});
 for(const lid of ['f0','f1','f2']){const row=ledger(db)[lid];
  assert.equal(row.attempts,3,lid+' nothing charged');assert.equal(row.last_reason,null,lid+' a NULL reason is kept');assert.equal(row.resolved_by,mark,lid+' the obligation is kept');
  assert.ok(row.next_retry_at&&Date.parse(row.next_retry_at)>NOW+24*3600000,lid+' waits the last tier: '+row.next_retry_at);}
 assert.equal(out.counts.moved,0,'no manufactured movement');
 // due again after the last tier: the natural check repeats, and an ANSWERED check clears the mark
 const later=NOW+49*3600000;
 const answered={...identity({}),resolve:async(e,items)=>({labels:new Map(),counts:{},outcomes:new Map(items.map(i=>[i.lid,{checked:true,class:'definite',reason:'redirect_loop',attempts:4,retryAt:null,streak:0,terminal:false}]))})};
 await admissionStep({repository:WatchlistD1,identity:answered,epochGuard})({...ctx(env),now:()=>later,deadline:later+60000},{limit:3,now:later});
 for(const lid of ['f0','f1','f2']){const row=ledger(db)[lid];assert.equal(row.resolved_by,null,lid+' an answered check clears the obligation');assert.equal(row.attempts,4,lid+' one charged check');}
}
// 7d6e. ADR 0252 decision 10 (review round 6, P1.2d): the remaining exits of a row that owes its reconciliation check. A check that THROWS, an unproved lid-only label and an owed/ambiguous `linked` answer are not answers:
// the mark (with the proof the row already held), the reason (NULL), the attempts stay, nothing is charged or settled, and the row waits the last tier (never immediately due again). A classified answer releases the mark and restores the retained proof.
{
 const mark=WatchlistD1.LEGACY_UNKNOWN_MARK;
 const seed=async(tag)=>{const {db}=open(),env={DB:db};await publish(env,[film(0),film(1)],tag,'2026-11-21T09:40:00.000Z');
  await db.prepare("UPDATE watchlist_admission_pending SET attempts=3, last_reason=NULL, resolved_by=CASE lid WHEN 'f0' THEN ? ELSE ? END WHERE lid IN ('f0','f1')").bind(mark+'|kept-proof',mark).run();return {db,env};};
 const kept=(db,label)=>{for(const lid of ['f0','f1']){const row=ledger(db)[lid];
  assert.equal(row.state,'pending',label+' '+lid);assert.equal(row.attempts,3,label+' '+lid+' nothing charged');assert.equal(row.last_reason,null,label+' '+lid+' NULL reason kept');
  assert.equal(row.resolved_by,lid==='f0'?mark+'|kept-proof':mark,label+' '+lid+' the obligation and the retained proof are kept');
  assert.ok(row.next_retry_at&&Date.parse(row.next_retry_at)>NOW+24*3600000,label+' '+lid+' waits the last tier: '+row.next_retry_at);}};
 {const {db,env}=await seed('s6f');
  const throws={...identity({}),resolve:async()=>{throw new Error('boom');}};
  const out=await admissionStep({repository:WatchlistD1,identity:throws,epochGuard})(ctx(env),{limit:3,now:NOW});
  assert.equal(out.error,'identity_check_failed','the typed failure is kept');kept(db,'resolve threw');}
 {const {db,env}=await seed('s6g');
  const lidOnly={...identity({}),resolve:async(e,items)=>({labels:new Map(items.map(i=>[i.lid,{lidOnly:true}])),counts:{},outcomes:new Map(items.map(i=>[i.lid,{checked:true,class:'settled',reason:'present_lid_only',attempts:3,retryAt:null,streak:0,terminal:false}]))})};
  await admissionStep({repository:WatchlistD1,identity:lidOnly,epochGuard})(ctx(env),{limit:3,now:NOW});kept(db,'unproved lid-only');}
 {const {db,env}=await seed('s6h');
  const owed={...identity({}),resolve:async(e,items)=>({labels:new Map(),counts:{},outcomes:new Map(items.map(i=>[i.lid,{checked:true,class:'settled',reason:'linked',attempts:3,retryAt:null,streak:0,terminal:false,envelopePending:true}]))})};
  await admissionStep({repository:WatchlistD1,identity:owed,epochGuard})(ctx(env),{limit:3,now:NOW});kept(db,'owed linked');}
 {const {db,env}=await seed('s6i');
  const answered={...identity({}),resolve:async(e,items)=>({labels:new Map(),counts:{},outcomes:new Map(items.map(i=>[i.lid,{checked:true,class:'definite',reason:'redirect_loop',attempts:4,retryAt:null,streak:0,terminal:false}]))})};
  await admissionStep({repository:WatchlistD1,identity:answered,epochGuard})(ctx(env),{limit:3,now:NOW});
  assert.equal(ledger(db).f0.resolved_by,'kept-proof','an answered check releases the mark and RESTORES the retained proof');assert.equal(ledger(db).f1.resolved_by,null);}
}
// 7d6f. ADR 0252 (review round 7, P1.2d): an existing proof is retained VERBATIM behind the marker or not at all: the longest proof the column allows with the marker (177 characters) is kept and restored exactly; a longer one is
// never truncated: its row is isolated (stays terminal, counted as `isolated`, never masks an eligible row); marker recognition is a literal prefix (an underscore is not a wildcard).
{
 const mark=WatchlistD1.LEGACY_UNKNOWN_MARK,MAX=200-(mark.length+1);
 assert.equal(MAX,177);
 const {db}=open(),env={DB:db};await publish(env,[film(0),film(1),film(2)],'s6j','2026-11-21T09:40:00.000Z');
 const longest='p'.repeat(MAX),tooLong='q'.repeat(MAX+1),oldAt='2026-11-01T00:00:00.000Z';
 await db.prepare("UPDATE watchlist_admission_pending SET state='terminal', attempts=9, last_reason='mystery_reason', next_retry_at=NULL, updated_at=?, resolved_by=CASE lid WHEN 'f0' THEN ? WHEN 'f1' THEN ? ELSE NULL END WHERE lid IN ('f0','f1','f2')").bind(oldAt,longest,tooLong).run();
 const r=await WatchlistD1.reopenLegacyTerminal(env,{now:NOW,limit:3},ctx(env));
 assert.equal(r.ok,true);assert.equal(r.classes.isolated,1,'the non-encodable proof is visibly isolated: '+JSON.stringify(r));
 assert.equal(ledger(db).f1.state,'terminal','a proof that cannot be retained is never truncated and the row is not reopened');assert.equal(ledger(db).f1.resolved_by,tooLong,'the evidence is untouched');
 // the isolated row does not mask the eligible ones (one unknown row is reconciled per call, oldest first)
 const reopened=['f0','f2'].filter(lid=>ledger(db)[lid].state==='pending');assert.equal(reopened.length,1,'one eligible unknown row is reopened per call: '+JSON.stringify(reopened));
 const lid=reopened[0],kept=lid==='f0'?mark+'|'+longest:mark;
 assert.equal(ledger(db)[lid].resolved_by,kept,'the longest allowed proof is kept verbatim behind the marker');assert.ok(ledger(db)[lid].resolved_by.length<=200);
 // release: an answered check restores the exact proof
 const answered={...identity({}),resolve:async(e,items)=>({labels:new Map(),counts:{},outcomes:new Map(items.map(i=>[i.lid,{checked:true,class:'definite',reason:'redirect_loop',attempts:10,retryAt:null,streak:0,terminal:false}]))})};
 await admissionStep({repository:WatchlistD1,identity:answered,epochGuard})(ctx(env),{limit:3,now:NOW});
 assert.equal(ledger(db)[lid].resolved_by,lid==='f0'?longest:null,'the released mark restores the exact proof');
 // exact recognition: neither a wildcard look-alike nor a prefix without the separator is the marker
 for(const lookAlike of ['legacyXunknownXrecheck|x','legacy_unknown_recheckX','xlegacy_unknown_recheck|x'])assert.equal(WatchlistD1.legacyUnknownMarked(lookAlike),false,lookAlike);
 const {db:db2}=open(),env2={DB:db2};await publish(env2,[film(0)],'s6k','2026-11-21T09:40:00.000Z');
 await db2.prepare("UPDATE watchlist_admission_pending SET attempts=3, last_reason=NULL, resolved_by='legacyXunknownXrecheck|keep' WHERE lid='f0'").run();
 const none={...identity({}),resolve:async()=>({labels:new Map(),counts:{},outcomes:new Map([['f0',{checked:true,class:'definite',reason:'redirect_loop',attempts:4,retryAt:null,streak:0,terminal:false}]])})};
 await admissionStep({repository:WatchlistD1,identity:none,epochGuard})(ctx(env2),{limit:3,now:NOW});
 assert.equal(ledger(db2).f0.resolved_by,'legacyXunknownXrecheck|keep','a look-alike value is not released as a marker (SQL LIKE wildcard no longer used)');
}
// 7d9. ADR 0252 decision 5: the last-tier delay is a RESULT of a real charged check, never a fallback for an unchecked row: an old row whose outcome carries a count but no check gains no delay and no movement.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0),film(1)],'s9','2026-11-21T09:40:00.000Z');
 await db.prepare("UPDATE watchlist_admission_pending SET attempts=8, last_reason='redirect_loop' WHERE lid IN ('f0','f1')").run();
 const id={...identity({}),resolve:async(e,items)=>({labels:new Map(),counts:{},outcomes:new Map(items.map(i=>[i.lid,i.lid==='f0'?{checked:false,class:'definite',reason:'redirect_loop',attempts:8,retryAt:null,streak:0,terminal:false}:{checked:true,class:'definite',reason:'redirect_loop',attempts:9,retryAt:null,streak:0,terminal:false}]))})};
 const out=await admissionStep({repository:WatchlistD1,identity:id,epochGuard})(ctx(env),{limit:3,now:NOW});
 assert.equal(ledger(db).f0.next_retry_at,null,'an unchecked old row gains no delay');
 assert.ok(ledger(db).f1.next_retry_at&&Date.parse(ledger(db).f1.next_retry_at)>NOW,'a charged check past the cap gets the last tier, strictly after the settlement clock');
 assert.equal(out.counts.moved,1,'only the charged row moved');
}
// 7d7b. ADR 0252 decision 5, the early exits: a later pass that fails keeps its typed error (never `no_progress`, never a stale pending count); the step's resource envelope is a small multiple of the step limit and
// says `budget`, which is not a completed non-moving pass.
{
 const deferred=ids=>({labels:new Map(),counts:{},outcomes:new Map(ids.map(lid=>[lid,{checked:true,class:'not_now',reason:'deferred',retryAt:null,attempts:0,streak:0,terminal:false}]))});
 const {db}=open(),env={DB:db};await publish(env,[film(0),film(1),film(2),film(3),film(4)],'s7b','2026-11-21T09:40:00.000Z');
 let reads=0;
 const failing={...WatchlistD1,dueAdmissions:async(...args)=>{reads++;return reads>=2?{ok:false,reason:'unavailable'}:WatchlistD1.dueAdmissions(...args);}};
 const idle={...identity({}),resolve:async(e,items)=>deferred(items.map(i=>i.lid))};
 const out=await admissionStep({repository:failing,identity:idle,epochGuard})(ctx(env),{limit:3,now:NOW});
 assert.equal(out.error,'ledger_unreadable','the second pass failed: the typed error is kept');assert.equal(out.stopped,'error');assert.equal(out.pending,null,'unknown, never the stale previous count');assert.equal(out.counts.moved,0);
 // a large non-moving backlog: the envelope ends the step with `budget`; nothing is invented
 const {db:big}=open(),envBig={DB:big};await publish(envBig,Array.from({length:30},(_,i)=>film(i)),'s7c','2026-11-21T09:40:00.000Z');
 const seen=[];
 const wide={...identity({}),resolve:async(e,items)=>{seen.push(...items.map(i=>i.lid));return deferred(items.map(i=>i.lid));}};
 const wideOut=await admissionStep({repository:WatchlistD1,identity:wide,epochGuard})(ctx(envBig),{limit:3,now:NOW});
 assert.equal(wideOut.stopped,'budget');assert.ok(seen.length<=12&&new Set(seen).size===seen.length,'bounded rows, each offered once: '+seen.length);assert.equal(wideOut.counts.moved,0);
 // the invocation budget reserve of the identity check ends the step before a second pass
 const {db:db3}=open(),env3={DB:db3};await publish(env3,[film(0),film(1),film(2),film(3)],'s7d','2026-11-21T09:40:00.000Z');
 const tight={...identity({}),STEP_BUDGET_MS:300000,WRITE_RESERVE_MS:400000,resolve:async(e,items)=>deferred(items.map(i=>i.lid))};
 const tightOut=await admissionStep({repository:WatchlistD1,identity:tight,epochGuard})(ctx(env3),{limit:3,now:NOW});
 assert.deepEqual([tightOut.stopped,tightOut.passes],['budget',1]);
}
// 7d8. The real Worker wiring supplies the identity members the step relies on (the last-tier delay for a positive future retry), not only the test double.
{
 const worker=(await import('node:fs')).readFileSync(new URL('../src/worker.js',import.meta.url),'utf8');
 const line=worker.split('\n').find(text=>text.includes('LetterboxdSyncAdmission.admissionStep('));
 assert.ok(line&&line.includes('reviewDelayMs:LetterboxdDiaryIdentity.reviewDelayMs'),'the Worker injects reviewDelayMs into the admission step');
 assert.ok(line.includes('MAX_ATTEMPTS:LetterboxdDiaryIdentity.MAX_ATTEMPTS'));
}
// 7d5. ADR 0252 decision 10, fairness: a legacy backlog far above the step limit shares the slots with the healthy due rows and never starves them.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0),film(1),film(2),film(3),film(4),film(5)],'s1','2026-11-21T09:40:00.000Z');
 await db.prepare("UPDATE watchlist_admission_pending SET attempts=9, next_retry_at=NULL WHERE lid IN ('f0','f1','f2','f3')").run();
 const due=await WatchlistD1.dueAdmissions(env,{now:NOW,limit:3});
 assert.equal(due.ok,true);
 const lids=due.rows.map(row=>row.lid);
 assert.equal(lids.length,3);assert.ok(lids.some(lid=>['f4','f5'].includes(lid)),'a healthy due row is not starved by the legacy backlog: '+lids);
 assert.ok(lids.some(lid=>['f0','f1','f2','f3'].includes(lid)),'the legacy rows still get a slot: '+lids);
}
// 7e. Review (owner visibility): the inventory read filters IN SQL and pages by keyset, so a terminal row behind more than a thousand historical rows is reachable and a full walk loses and repeats nothing.
{
 const {db,file}=open(),env={DB:db};
 await publish(env,[film(0)],'s1','2026-11-21T08:00:00.000Z');
 const sql=text=>{const r=sqliteSync(['-bail',file],{input:text});if(r.status!==0)throw new Error(r.stderr);};
 // 1100 old resolved/superseded rows (versions 1..), then one NEWER terminal row (version 2), plus pending rows
 sql("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1100) INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) SELECT 'h'||printf('%05d',i), 'gone', 1, CASE WHEN i%2=0 THEN 'resolved' ELSE 'superseded' END, 1, NULL, NULL, CASE WHEN i%2=0 THEN 'identity:603' ELSE NULL END, '2026-11-01T00:00:00.000Z' FROM n;");
 sql("INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) VALUES ('t-new','gone',2,'terminal',3,NULL,'age_exceeded',NULL,'2026-11-21T00:00:00.000Z');");
 const owner=await WatchlistD1.admissionInventory(env,{filter:'owner_review',limit:25,now:NOW});
 assert.deepEqual([owner.ok,owner.rows.map(r=>r.lid),owner.more],[true,['t-new'],false],'the terminal row is reachable behind 1100 historical rows, with no false empty list');
 const open_=await WatchlistD1.admissionInventory(env,{filter:'open',limit:100,now:NOW});
 assert.ok(open_.rows.every(r=>r.state==='pending'||r.state==='terminal'),'resolved and superseded are not in the open list');
 assert.ok(open_.rows.some(r=>r.lid==='t-new')&&open_.rows.some(r=>r.lid==='f0'));
 // A full keyset walk of every row: no gap, no repeat, stable order.
 const seen=[];let after=null,pages=0,generation=null;
 for(;;){const page=await WatchlistD1.admissionInventory(env,{filter:'all',after,limit:100,now:NOW});assert.equal(page.ok,true);generation??=page.generation;assert.equal(page.generation,generation);seen.push(...page.rows.map(r=>r.lid));pages++;if(!page.more)break;const last=page.rows.at(-1);after={version:last.firstSeenVersion,lid:last.lid};}
 const all=db.sql('SELECT lid FROM watchlist_admission_pending ORDER BY first_seen_version, lid').map(r=>r.lid);
 assert.deepEqual(seen,all,'the walk visits every row exactly once, in keyset order');assert.ok(pages>=12);
 const history=await WatchlistD1.admissionInventory(env,{filter:'history',limit:100,now:NOW});assert.ok(history.rows.every(r=>r.state==='resolved'||r.state==='superseded'));
 assert.deepEqual(await WatchlistD1.admissionInventory(env,{filter:'nope'}),{ok:false,reason:'shape'});
 assert.deepEqual(await WatchlistD1.admissionInventory(env,{filter:'all',after:{version:'x',lid:'a'}}),{ok:false,reason:'shape'});
}
// 7f. AIR-599 (review of PR #1009) / ADR 0264: the owner requeue / dismiss of ledger rows is PLANNED here (one statement per row, each with its compare-and-swap token and a fence) and committed by the caller in the same D1 batch
// as the shared document. A stale token fails the WHOLE batch. Current membership is not required (the `not_on_watchlist` skip is retired).
{
 const {db,file}=open(),env={DB:db};
 await publish(env,[film(0),film(1)],'s1','2026-11-21T09:40:00.000Z');
 const sql=text=>{const r=sqliteSync(['-bail',file],{input:text});if(r.status!==0)throw new Error(r.stderr);};
 sql("UPDATE watchlist_admission_pending SET state='terminal', attempts=6, last_reason='forbidden', updated_at='t1' WHERE lid='f0';");
 sql("UPDATE watchlist_admission_pending SET state='terminal', attempts=1, last_reason='age_exceeded', updated_at='t2' WHERE lid='f1';");
 sql("INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) VALUES ('gone1','x',1,'terminal',2,NULL,'age_exceeded',NULL,'t3');");
 const run=async plan=>{assert.equal(plan.ok,true,JSON.stringify(plan));try{await db.batch(plan.statements.map(([q,params])=>db.prepare(q).bind(...params)));return 'ok';}catch(error){return String(error.message||error);}};
 const read=await WatchlistD1.ownerAdmissionPlan(env,{action:'requeue',lids:['f0','gone1','none'],now:NOW});
 assert.deepEqual(read.tokens.map(t=>t.lid).sort(),['f0','gone1']);assert.deepEqual(read.skipped,[]);
 // stale token: the whole batch fails and nothing changes
 const stale=await WatchlistD1.ownerAdmissionPlan(env,{action:'requeue',lids:['f0','f1'],rows:[{lid:'f0',state:'terminal',attempts:5,updatedAt:'t1'},{lid:'f1',state:'terminal',attempts:1,updatedAt:'t2'}],now:NOW});
 assert.notEqual(await run(stale),'ok');assert.deepEqual([ledger(db).f0.state,ledger(db).f1.state],['terminal','terminal'],'one stale token refuses both rows');
 // explicit tokens of an age_exceeded id off the Watchlist: requeued (ADR 0264)
 const off=await WatchlistD1.ownerAdmissionPlan(env,{action:'requeue',lids:['gone1'],rows:[{lid:'gone1',state:'terminal',attempts:2,updatedAt:'t3'}],now:NOW});
 assert.equal(await run(off),'ok');assert.equal(ledger(db).gone1.state,'pending');
 const ok=await WatchlistD1.ownerAdmissionPlan(env,{action:'requeue',lids:['f0','f1'],rows:[{lid:'f0',state:'terminal',attempts:6,updatedAt:'t1'},{lid:'f1',state:'terminal',attempts:1,updatedAt:'t2'}],now:NOW});
 assert.equal(await run(ok),'ok');
 const back=await WatchlistD1.admissionRowsOf(env,['f0','f1']);
 assert.deepEqual(back.rows.map(r=>[r.lid,r.state,r.attempts,r.lastReason,r.nextRetryAt]).sort(),[['f0','pending',0,'owner_requeued',null],['f1','pending',0,'owner_requeued',null]]);
 const dismiss=await WatchlistD1.ownerAdmissionPlan(env,{action:'dismiss',lids:['f0'],now:NOW+1000});assert.equal(await run(dismiss),'ok');
 assert.deepEqual([ledger(db).f0.state,ledger(db).f0.last_reason],['terminal','owner_dismissed']);
 assert.deepEqual(await WatchlistD1.ownerAdmissionPlan(env,{action:'requeue',lids:[]}),{ok:false,reason:'shape'});
 // a closed authority plans nothing
 sql("UPDATE watchlist_authority SET mode='epg' WHERE id=1;");assert.deepEqual(await WatchlistD1.ownerAdmissionPlan(env,{action:'requeue',lids:['f0']}),{ok:false,reason:'closed'});
}
// 7g. AIR-599 (review of PR #1009): snapshot retention keeps the HEADER of the first-seen snapshot of an open ledger row (its authoritative age) and trims only its members, changes and effects; the 14-day report and the
// slug survive real pruning. A legacy row whose snapshot is already gone has an UNKNOWN age, counted apart, never dropped; unavailable evidence is not absence.
{
 const {db,file}=open(),env={DB:db};
 await publish(env,[film(0)],'s1','2026-10-01T09:40:00.000Z');
 for(let i=1;i<=AGE_KEEP+2;i++)await publish(env,[film(0),film(100+i)],'s'+(i+1),'2026-11-'+String(10+i).padStart(2,'0')+'T09:40:00.000Z');
 const drain=async()=>{for(let i=0;i<60;i++){const next=(await WatchlistD1.pendingEffects(env)).effects[0];if(!next)break;const w=effectWriters({repository:WatchlistD1,facts:{applyWatchlistScan:async()=>({})},retention:{UNIT_CAP:2,writerOpen:async()=>false},removal:{enqueue:async()=>{}},tmdbOf:async()=>new Map(),removalRef:async(e,s)=>({eventKey:'events/items/0000000000001-x.json',sourceRunId:s.runId,at:s.observedAt}),epochGuard});const receipt=await w[next.effect]({env,epoch:1,now:()=>NOW},next);await WatchlistD1.completeEffect(env,{snapshotId:next.snapshotId,effect:next.effect,receipt},{now:NOW,guards:[epochGuard()]});}};
 await drain();
 for(let i=0;i<6;i++)assert.equal((await WatchlistD1.pruneSnapshots(env)).ok,true);
 const firstSeen=db.sql("SELECT first_seen_snapshot_id AS id FROM watchlist_admission_pending WHERE lid='f0'")[0].id;
 const heads=db.sql("SELECT snapshot_id FROM watchlist_snapshot WHERE snapshot_id='"+firstSeen+"'");
 assert.equal(heads.length,1,'the first-seen snapshot of the open row f0 keeps its header');
 assert.equal(db.sql("SELECT COUNT(*) AS n FROM watchlist_member WHERE snapshot_id='"+firstSeen+"'")[0].n,0,'its members are trimmed like any old snapshot\'s');
 const report=await WatchlistD1.admissionReport(env,{now:NOW,overdueBefore:new Date(NOW-14*86400000).toISOString()});
 assert.deepEqual([report.ok,report.overdue,report.overdueUnknown],[true,1,0],'f0 is still reported overdue after real pruning (age from the kept header)');
 assert.equal(report.oldestWorkAt,'2026-10-01T09:40:00.000Z');
 // the slug comes from the CURRENT snapshot's member when the first one has no members left; an unreadable read leaves the row due and unchanged
 const id=identity({entries:{f0:{reason:'rate_limited',attempts:0,nextAttemptAt:'2026-11-22T00:00:00.000Z'}}});
 await step(env,id);
 assert.ok(id.calls.resolve.flat().includes('f0:film-0'),'slug of the current snapshot member: '+JSON.stringify(id.calls.resolve));
 // a legacy row whose first-seen snapshot is already gone: unknown age, counted apart
 const sql=text=>{const r=sqliteSync(['-bail',file],{input:text});if(r.status!==0)throw new Error(r.stderr);};
 sql("INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) VALUES ('legacy','pruned',1,'pending',1,NULL,'forbidden',NULL,'t');");
 const legacy=await WatchlistD1.admissionReport(env,{now:NOW,overdueBefore:new Date(NOW-14*86400000).toISOString()});
 assert.equal(legacy.overdueUnknown,1,'a legacy row of unknown age is counted, never dropped');
 // evidence read failure is not absence: the repository answers unavailable for the first-seen snapshot, the row is not offered and not charged
 const flaky={...WatchlistD1,readSnapshot:async()=>({ok:false,reason:'unavailable'}),currentMemberUrls:async()=>({ok:false,reason:'unavailable'})};
 const idU=identity();const outU=await admissionStep({repository:flaky,identity:idU,epochGuard})(ctx(env),{limit:3,now:NOW});
 assert.equal(idU.calls.resolve.length,0,'unreadable evidence: nothing is offered');assert.ok(outU.counts.notNow>=1);
 assert.deepEqual([ledger(db).legacy.attempts,ledger(db).f0.attempts],[1,0]);
}
// 7h2. AIR-974 / ADR 0264: historical leave-superseded rows reopen as pending (resolved/terminal untouched), oldest first, and never fill the pending cap (LEAVE_SUPERSEDED_RESERVE). Control lid 3mQy stays due after leave.
{
 const {db,file}=open(),env={DB:db};
 const sql=text=>{const r=sqliteSync(['-bail',file],{input:text});if(r.status!==0)throw new Error(r.stderr);};
 const courier={id:'3mQy',title:'The Courier',year:2012,url:'https://letterboxd.com/film/the-courier-2012/'};
 await publish(env,[courier],'s31','2026-12-20T03:31:00.000Z');
 const leave=await WatchlistD1.publishSnapshot(env,[film(5)],{scanId:'s32',observedAt:'2026-12-20T09:32:00.000Z',runId:'r32',slotKey:'k'},{now:Date.parse('2026-12-20T09:32:00.000Z')});
 assert.equal(leave.ok,true);assert.deepEqual(leave.removed,['3mQy']);
 const writers=effectWriters({repository:WatchlistD1,facts:{applyWatchlistScan:async()=>({})},retention:{UNIT_CAP:2,writerOpen:async()=>false},removal:{enqueue:async()=>{}},tmdbOf:async()=>new Map(),removalRef:async(e,s)=>({eventKey:'events/items/0000000000001-x.json',sourceRunId:s.runId,at:s.observedAt}),epochGuard});
 for(let i=0;i<20;i++){const next=(await WatchlistD1.pendingEffects(env)).effects[0];if(!next)break;const receipt=await writers[next.effect]({env,epoch:1,now:()=>NOW},next);assert.ok(receipt,next.effect);await WatchlistD1.completeEffect(env,{snapshotId:next.snapshotId,effect:next.effect,receipt},{now:NOW,guards:[epochGuard()]});}
 assert.equal(ledger(db)['3mQy'].state,'pending','control 3mQy stays pending after leave; not iX7A / film:tmdb:522241');
 assert.equal(ledger(db).f5.state,'pending');
 const offered=identity({entries:{'3mQy':{reason:'tmdb_mismatch',attempts:1,nextAttemptAt:'2026-12-21T00:00:00.000Z'}}});
 await step(env,offered);
 assert.ok(offered.calls.resolve.flat().some(item=>item.startsWith('3mQy:')),'3mQy is still due after leave');
 sql("UPDATE watchlist_admission_pending SET state='superseded', next_retry_at=NULL, updated_at='t-leave' WHERE lid='3mQy';");
 const via=identity({entries:{'3mQy':{reason:'tmdb_mismatch',attempts:1,nextAttemptAt:'2026-12-21T00:00:00.000Z'}}});
 await step(env,via);
 assert.equal(ledger(db)['3mQy'].state,'pending','admissionStep reopens a historical leave-superseded row without a Watchlist edit');
 assert.ok(via.calls.resolve.flat().some(item=>item.startsWith('3mQy:')));
 sql("INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) VALUES ('kept-resolved','gone',1,'resolved',1,NULL,NULL,'identity:603','t-r'),('kept-terminal','gone',1,'terminal',2,NULL,'owner_dismissed',NULL,'t-t'),('hist-super','gone',1,'superseded',0,NULL,NULL,NULL,'t-s');");
 const reopened=await WatchlistD1.reopenLeaveSuperseded(env,{now:NOW},{guards:[epochGuard()]});
 assert.equal(reopened.ok,true);assert.equal(reopened.reopened,1);
 assert.deepEqual([ledger(db)['hist-super'].state,ledger(db)['kept-resolved'].state,ledger(db)['kept-terminal'].state],['pending','resolved','terminal']);
 // cap reserve: pending at pendingCap - reserve leaves no room for a historical reopen
 const fill=WatchlistD1.LIMITS.pendingCap-WatchlistD1.LEAVE_SUPERSEDED_RESERVE;
 const pendingNow=Number(db.sql("SELECT COUNT(*) AS n FROM watchlist_admission_pending WHERE state='pending'")[0].n);
 sql("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<"+(fill-pendingNow)+") INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) SELECT 'cap'||printf('%03d',i), 'gone', 1, 'pending', 0, NULL, NULL, NULL, 't' FROM n;");
 sql("INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) VALUES ('held-super','gone',9,'superseded',0,NULL,NULL,NULL,'t');");
 const capped=await WatchlistD1.reopenLeaveSuperseded(env,{now:NOW+1},{guards:[epochGuard()]});
 assert.equal(capped.ok,true);assert.equal(capped.reopened,0,'reopen leaves LEAVE_SUPERSEDED_RESERVE for a later promotion');
 assert.equal(ledger(db)['held-super'].state,'superseded');
}
// 7h. AIR-599 (review of PR #1009): the row keeps the attempts it already holds when the shared entry (materialized by the other caller) has fewer.
{
 const {db}=open(),env={DB:db};await publish(env,[film(0)],'s1','2026-11-21T09:40:00.000Z');
 const sqlFile=db.sql;db.sql("UPDATE watchlist_admission_pending SET attempts=5, last_reason='forbidden' WHERE lid='f0'");
 await step(env,identity({entries:{f0:{reason:'not_found',attempts:1,nextAttemptAt:'2026-11-22T00:00:00.000Z'}}}));
 assert.equal(ledger(db).f0.attempts,5,'the row is never lowered by a fresher, smaller shared count');void sqlFile;
}
// 8. Module hygiene: no SQL, no table, no EPG or Discovery state of its own.
{
 const text=fs.readFileSync('src/letterboxd-sync-admission.js','utf8');
 assert.doesNotMatch(text,/\b(SELECT|INSERT|UPDATE|DELETE)\b\s+(INTO|FROM)|prepare\(|BUCKET|env\.DB|published_epg|discovery_|epg_checkpoint/i);
}
console.log('letterboxd-sync-admission ok');
