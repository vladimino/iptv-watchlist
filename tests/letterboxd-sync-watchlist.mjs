// AIR-570 / ADR 0186. The Watchlist phase of a Letterboxd Sync slot, OFFLINE against a mock repository (the AIR-569 contract). No network, no D1, no Cloudflare.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as W from '../src/letterboxd-sync-watchlist.js';

const T=s=>Date.parse(s);
const ids=n=>Array.from({length:n},(_,i)=>({id:'f'+i,title:'F'+i}));
// A fake Letterboxd: pages of `size` films; `html` is just the page index.
function site({films,size=3,mutate=null,failAt=null}){
 const pages=[];for(let i=0;i<films.length;i+=size)pages.push(films.slice(i,i+size));
 const calls=[];
 const pageOf=url=>{const m=/page\/(\d+)\/$/.exec(url);return m?Number(m[1]):1;};
 return {calls,
  async fetchPage(url){calls.push(url);if(failAt&&failAt(url,calls.length))throw Object.assign(new Error('http'),{status:failAt(url,calls.length)});return {url,n:pageOf(url),call:calls.length};},
  parse(html){let list=pages[html.n-1]||[];let total=films.length;if(mutate)({list,total}=mutate(html,list,total));return {films:list,total,next:html.n<pages.length?'/me/watchlist/page/'+(html.n+1)+'/':null};}};
}
const run=(repository,s,extra={})=>W.watchlistPhase({repository,fetchPage:s.fetchPage,parse:s.parse,firstUrl:'https://letterboxd.com/me/watchlist/',username:'me'}).run({env:{},slotKey:'2026-11-21T1030',runId:'r1',now:()=>T('2026-11-21T10:40:00Z'),...extra});
function repo(over={}){
 const log=[];
 return {log,ready:async()=>({ready:true}),drainEffects:async()=>{log.push('drain');return {drained:true};},commitScan:async(env,arg)=>{log.push(['commit',arg.members.length,arg.scan.slotKey]);return {outcome:'committed',version:42,lastSuccessAt:'2026-11-21T10:41:00.000Z',total:arg.members.length,baseline:false,added:[{lid:'f0'}],removed:[]};},
  recordAttempt:async(env,arg)=>{log.push(['attempt',arg.outcome,arg.code]);},admitNew:async()=>{log.push('admit');return {resolved:1,pending:0};},...over};
}

// 1. Complete scan: every page, repeat of page 1, one commit, then the facts of the new snapshot, then admission; order is drain -> commit -> drain(scan_facts) -> admit (AIR-697).
{
 const s=site({films:ids(7)}),r=repo();
 const out=await run(r,s);
 assert.equal(out.outcome,'committed');assert.equal(out.snapshotVersion,42);assert.equal(out.total,7);assert.equal(out.addedCount,1);
 assert.deepEqual(r.log.map(x=>Array.isArray(x)?x[0]:x),['drain','commit','drain','admit']);
 assert.equal(s.calls.length,4,'three pages plus the repeat read of page 1');
 assert.equal(s.calls[0],s.calls[3]);
}
// 1a. AIR-697: the facts of the snapshot just promoted are applied BETWEEN the commit and the admission step (a new id needs its fact record for the identity check), and ONLY scan_facts is applied there.
{
 const s=site({films:ids(4)}),r=repo({drainEffects:async(env,arg)=>{r.log.push(arg&&arg.only?['drain',arg.only.join()]:'drain');return {drained:true};}});
 const out=await run(r,s);
 assert.equal(out.outcome,'committed');
 assert.deepEqual(r.log.map(x=>Array.isArray(x)?x.join(':'):x),['drain','commit:4:2026-11-21T1030','drain:scan_facts','admit']);
 // a failure of the facts drain never fails the phase nor skips admission (afterRecorded retries the same idempotent effect)
 const r2=repo({drainEffects:async(env,arg)=>{if(arg&&arg.only)throw new Error('d1');return {drained:true};}});
 const out2=await run(r2,site({films:ids(4)}));
 assert.equal(out2.outcome,'committed');assert.ok(r2.log.includes('admit'));
 // a no_change scan has no new facts to apply: no extra drain
 const r3=repo({commitScan:async()=>({outcome:'no_change',version:42,lastSuccessAt:'2026-11-21T10:41:00.000Z',total:4,added:[],removed:[]}),drainEffects:async(env,arg)=>{r3.log.push(arg&&arg.only?'facts':'drain');return {drained:true};}});
 await run(r3,site({films:ids(4)}));
 assert.ok(!r3.log.includes('facts'));
}
// 1c. AIR-697 (review of PR #1101): continueAdmission is one more bounded admission step (the same step, limit 3) plus the membership reconcile, and returns the WHOLE step result. `more` only on DURABLE progress
// (resolved, terminal or a confirmed settlement: `counts.moved`) with rows remaining. A check that was merely attempted (`counts.checked`) proves nothing; a transport stop, an error or nothing left end it with a typed reason.
{
 const ctx={env:{},now:()=>T('2026-11-21T10:40:00Z')};
 const log=[];
 const step=async out=>{const r=repo({admitNew:async(c,arg)=>{log.push(['admit',arg.limit]);return out;},reconcileMembership:async()=>{log.push('reconcile');}});return W.watchlistPhase({repository:r,fetchPage:async()=>null,parse:()=>null,firstUrl:'u',username:'me'}).continueAdmission(ctx);};
 const c=(over={})=>({checked:3,moved:3,transport:0,...over});
 const a=await step({resolved:3,pending:2,terminal:0,counts:c()});
 assert.deepEqual([a.more,a.resolved,a.terminal,a.pending,a.counts.moved,a.reason],[true,3,0,2,3,undefined],'durable progress with rows remaining continues, and the whole result is returned');
 assert.deepEqual(log,[['admit',3],'reconcile'],'the same admission step, then the same bounded membership reconcile');
 assert.deepEqual([(await step({resolved:2,pending:0,counts:c({moved:2})})).more,(await step({resolved:2,pending:0,counts:c({moved:2})})).reason],[false,'drained'],'nothing remains');
 // ADR 0252 decision 5: a pass cut short by the step envelope with due rows left is incomplete, not `no_progress`; its cursor of offered ids travels to the next step, and a plain non-moving pass still ends.
 const cut=await step({resolved:0,pending:4,terminal:0,stopped:'budget',cursor:['a','b','c'],counts:c({checked:3,moved:0})});
 assert.deepEqual([cut.more,cut.reason,cut.cursor],[true,undefined,['a','b','c']],'a budget-cut pass continues from its cursor');
 const cutNone=await step({resolved:0,pending:4,terminal:0,stopped:'budget',counts:c({checked:3,moved:0})});
 assert.deepEqual([cutNone.more,cutNone.reason],[false,'no_progress'],'without a cursor nothing is carried: still ends');
 const trCut=await step({resolved:0,pending:4,terminal:0,stopped:'budget',cursor:['a'],counts:c({checked:3,moved:0,transport:1})});
 assert.deepEqual([trCut.more,trCut.reason],[false,"transport"],'a transport stop wins over the budget cut');
 {const seen=[];const r=repo({admitNew:async(c2,arg)=>{seen.push(arg.exclude??null);return {resolved:0,pending:1,terminal:0,counts:{}};},reconcileMembership:async()=>{}});
  await W.watchlistPhase({repository:r,fetchPage:async()=>null,parse:()=>null,firstUrl:'u',username:'me'}).continueAdmission(ctx,{cursor:['x']});
  await W.watchlistPhase({repository:r,fetchPage:async()=>null,parse:()=>null,firstUrl:'u',username:'me'}).continueAdmission(ctx);
  assert.deepEqual(seen,[['x'],null],'the cursor is forwarded as the exclusion, and absent when the authority restarts');}
 const idle=await step({resolved:0,pending:4,terminal:0,counts:c({checked:3,moved:0})});
 assert.deepEqual([idle.more,idle.reason],[false,'no_progress'],'checks were attempted but no row moved: the same rows stay due, so it ends instead of spinning');
 const backoff=await step({resolved:0,pending:5,terminal:0,counts:c({checked:3,moved:3})});
 assert.equal(backoff.more,true,'rows settled with their attempt and retry time are real queue movement: it continues');
 const tr=await step({resolved:1,pending:5,counts:c({transport:1})});
 assert.deepEqual([tr.more,tr.reason,tr.resolved,tr.pending],[false,'transport',1,5],'a transport stop or cooldown ends it with its typed reason even after some progress');
 const failed=await step({resolved:0,pending:null,error:'identity_check_failed'});
 assert.deepEqual([failed.more,failed.reason,failed.pending],[false,'identity_check_failed',null],'an error ends it and leaves the pending total unknown');
 assert.equal((await step({resolved:0,pending:null,error:true})).reason,'admission_failed');
 // an unknown pending total is an explicit typed stop, whatever progress the step made (never `drained`, never a bare `more: false`)
 const unk=await step({resolved:2,pending:null,terminal:0,counts:c({moved:2})});
 assert.deepEqual([unk.more,unk.reason,unk.pending,unk.resolved],[false,'pending_unknown',null,2]);
 // the final authoritative read is passed through; unreadable is null
 const withStatus=W.watchlistPhase({repository:repo({admissionStatus:async()=>({pending:0,overdue:0,overdueUnknown:0})}),fetchPage:async()=>null,parse:()=>null,firstUrl:'u',username:'me'});
 assert.deepEqual(await withStatus.admissionStatus(ctx),{pending:0,overdue:0,overdueUnknown:0});
 assert.equal(await W.watchlistPhase({repository:repo({admissionStatus:async()=>{throw new Error('d1');}}),fetchPage:async()=>null,parse:()=>null,firstUrl:'u',username:'me'}).admissionStatus(ctx),null);
 assert.equal(await W.watchlistPhase({repository:repo(),fetchPage:async()=>null,parse:()=>null,firstUrl:'u',username:'me'}).admissionStatus(ctx),null,'no repository projection: unknown');
 // a throwing admission step is a typed stop, never an exception; an absent step is a typed stop too
 const thrown=await W.watchlistPhase({repository:repo({admitNew:async()=>{throw new Error('d1');}}),fetchPage:async()=>null,parse:()=>null,firstUrl:'u',username:'me'}).continueAdmission(ctx);
 assert.deepEqual([thrown.more,thrown.reason,thrown.pending],[false,'admission_failed',null]);
 assert.deepEqual(await W.watchlistPhase({repository:{ready:async()=>({ready:true})},fetchPage:async()=>null,parse:()=>null,firstUrl:'u',username:'me'}).continueAdmission(ctx),{more:false,reason:'repository_absent',resolved:0,terminal:0,pending:null,counts:null});
 // the facts step of the run is diagnosable and never turns a committed snapshot into a failure
 const ok=await run(repo(),site({films:ids(3)}));assert.deepEqual(ok.facts,{drained:true});
 const held=await run(repo({drainEffects:async(c2,arg)=>arg&&arg.only?{drained:false,code:'effect_failed'}:{drained:true}}),site({films:ids(3)}));
 assert.equal(held.outcome,'committed');assert.deepEqual(held.facts,{drained:false,code:'effect_failed'});
}
// 1b. AIR-571 D2: in drain mode the effects are applied but no scan starts: nothing is fetched, nothing is committed, no attempt is recorded, and the outcome is an honest `disabled` / `draining`.
{
 const s=site({films:ids(7)}),r=repo();
 const phase=W.watchlistPhase({repository:r,scanOpen:async()=>({open:false}),fetchPage:s.fetchPage,parse:s.parse,firstUrl:'https://letterboxd.com/me/watchlist/',username:'me'});
 const out=await phase.run({env:{},slotKey:'2026-11-21T1030',runId:'r1',now:()=>T('2026-11-21T10:40:00Z')});
 assert.deepEqual([out.outcome,out.reason],['disabled','draining']);assert.deepEqual(r.log,['drain']);assert.equal(s.calls.length,0);
 // an unreadable mode row is not scanning either (fail closed)
 const r2=repo();const out2=await W.watchlistPhase({repository:r2,scanOpen:async()=>{throw new Error('d1');},fetchPage:s.fetchPage,parse:s.parse,firstUrl:'https://letterboxd.com/me/watchlist/',username:'me'}).run({env:{},slotKey:'2026-11-21T1030',runId:'r1',now:()=>T('2026-11-21T10:40:00Z')});
 assert.equal(out2.reason,'draining');assert.equal(s.calls.length,0);
 // the effects drain still follows the snapshot just promoted (afterRecorded is not a scan)
 assert.deepEqual(await phase.afterRecorded({env:{},now:()=>T('2026-11-21T10:41:00Z')}),{drained:true});
 // open scanning behaves as before
 const r3=repo();const out3=await W.watchlistPhase({repository:r3,scanOpen:async()=>({open:true}),fetchPage:s.fetchPage,parse:s.parse,firstUrl:'https://letterboxd.com/me/watchlist/',username:'me'}).run({env:{},slotKey:'2026-11-21T1030',runId:'r1',now:()=>T('2026-11-21T10:40:00Z')});
 assert.equal(out3.outcome,'committed');
}
// 2. T8: every incompleteness is classified, nothing is committed, no removal, and the attempt is recorded.
{
 const cases={
  'page missing / count mismatch':[site({films:ids(7),mutate:(h,l,t)=>({list:h.n===2?l.slice(1):l,total:t})}),'count_mismatch'],
  'total changes between pages':[site({films:ids(7),mutate:(h,l,t)=>({list:l,total:h.n===2?t+1:t})}),'total_changed'],
  'empty page with a positive total':[site({films:ids(7),mutate:(h,l,t)=>({list:h.n===2?[]:l,total:t})}),'empty_page'],
  'duplicate id across pages':[site({films:ids(7),mutate:(h,l,t)=>({list:h.n===2?[{id:'f0'},...l.slice(1)]:l,total:t})}),'duplicate'],
  'page 1 changes on the repeat read':[site({films:ids(7),mutate:(h,l,t)=>({list:(h.n===1&&h.call>3)?[{id:'zz'},...l.slice(1)]:l,total:t})}),'page1_changed'],
  'total missing':[site({films:ids(7),mutate:(h,l)=>({list:l,total:NaN})}),'total_missing'],
 };
 for(const [name,[s,reason]] of Object.entries(cases)){
  const r=repo(),out=await run(r,s);
  assert.equal(out.outcome,'incomplete',name);assert.equal(out.reason,reason,name);
  assert.ok(!r.log.some(x=>Array.isArray(x)&&x[0]==='commit'),name+': nothing committed');
  assert.deepEqual(r.log.find(x=>Array.isArray(x)&&x[0]==='attempt'),['attempt','incomplete',reason],name);
 }
 // Review fix: a repeated page 1 that is a strict prefix (or empty) with the same total is a change, not a pass.
 for(const keep of [2,0]){
  const short=site({films:ids(7),mutate:(h,l,t)=>({list:(h.n===1&&h.call>3)?l.slice(0,keep):l,total:t})});
  const r=repo(),out=await run(r,short);
  assert.equal(out.outcome,'incomplete','repeat page 1 with '+keep+' of 3 ids');assert.equal(out.reason,'page1_changed');
  assert.ok(!r.log.some(x=>Array.isArray(x)&&x[0]==='commit'),'nothing committed');
 }
 // The pagination URL must match the account path.
 const bad={calls:[],fetchPage:async u=>({n:1}),parse:()=>({films:[{id:'a'}],total:2,next:'/evil/watchlist/page/2/'})};
 assert.equal((await run(repo(),bad)).reason,'pagination_url');
 // Page cap.
 const endless={fetchPage:async u=>({n:1}),parse:()=>({films:[{id:'x'+Math.random()}],total:1000,next:'/me/watchlist/page/2/'})};
 assert.equal((await run(repo(),endless)).reason,'page_limit');
}
// 3. HTTP outcomes: 429, 403, 5xx and a network error. No removal, attempt recorded, one attempt only (no loop).
{
 for(const [status,outcome,reason] of [[429,'rate_limited','http_429'],[403,'unavailable','http_403'],[503,'unavailable','http_5xx'],[0,'unavailable','network_error']]){
  const s=site({films:ids(5),failAt:()=>status||null});
  if(!status)s.fetchPage=async()=>{throw new Error('socket');};
  const r=repo(),out=await run(r,s);
  assert.equal(out.outcome,outcome);assert.equal(out.reason,reason);
  assert.ok(!r.log.some(x=>Array.isArray(x)&&x[0]==='commit'));
  if(status)assert.equal(s.calls.length,1,'a failure is not retried inside the run');
 }
}
// 4. Fail closed: no repository, repository not ready, a repository that throws on ready: nothing fetched, `disabled`.
{
 for(const repository of [null,{},{ready:async()=>({ready:false})},{ready:async()=>{throw new Error('x');}}]){
  const s=site({films:ids(3)}),out=await run(repository,s);
  assert.equal(out.outcome,'disabled');assert.equal(out.reason,'watchlist_repository_absent');assert.equal(s.calls.length,0,'Letterboxd is never called without a ready repository');
 }
}
// 5. Effects drain first: a pending causal effect that cannot be drained holds the scan (visible `error`), it is not skipped.
{
 const s=site({films:ids(3)}),r=repo({drainEffects:async()=>({drained:false,code:'effects_pending'})});
 const out=await run(r,s);assert.equal(out.outcome,'error');assert.equal(out.reason,'effects_pending');assert.equal(s.calls.length,0);
 const r2=repo({drainEffects:async()=>{throw new Error('d1');}});assert.equal((await run(r2,site({films:ids(3)}))).reason,'effects_failed');
}
// 6. Commit outcomes: no_change is its own outcome and a repository failure is an error that never claims a commit; an unknown commit is not replayed here.
{
 const r=repo({commitScan:async()=>({outcome:'no_change',version:42,lastSuccessAt:'2026-11-21T10:41:00.000Z',total:3,baseline:false,added:[],removed:[]})});
 const out=await run(r,site({films:ids(3)}));assert.equal(out.outcome,'no_change');assert.equal(out.addedCount,0);assert.equal(out.removedCount,0);
 let commits=0;const r2=repo({commitScan:async()=>{commits++;throw Object.assign(new Error('x'),{code:'commit_unknown'});}});
 const out2=await run(r2,site({films:ids(3)}));assert.equal(out2.outcome,'error');assert.equal(out2.reason,'commit_unknown');assert.equal(commits,1,'no blind replay inside the run');
 // Admission failure never undoes the committed snapshot.
 const r3=repo({admitNew:async()=>{throw new Error('tmdb');}});const out3=await run(r3,site({films:ids(3)}));assert.equal(out3.outcome,'committed');assert.equal(out3.admission.error,true);
 // 1-for-1 replacement and a large removal are reported as they are (no mass-change guard, O2).
 const r4=repo({commitScan:async()=>({outcome:'committed',version:43,lastSuccessAt:'x',total:5,baseline:false,added:[{lid:'new'}],removed:[{lid:'old'}]})});
 const o4=await run(r4,site({films:ids(5)}));assert.equal(o4.addedCount,1);assert.equal(o4.removedCount,1);
 const big=repo({commitScan:async()=>({outcome:'committed',version:44,lastSuccessAt:'x',total:1,baseline:false,added:[],removed:ids(300)})});
 assert.equal((await run(big,site({films:ids(1)}))).removedCount,300,'a complete scan with a large removal is published, never held');
}
// 7. The module reads no Discovery, EPG or resolver state and holds no storage of its own.
{
 const text=fs.readFileSync('src/letterboxd-sync-watchlist.js','utf8');
 assert.doesNotMatch(text,/discovery_lease|epg_checkpoint|epg_priority|resolver_lease|published_epg|watchlist_(current|snapshot|member|staging)|env\.DB|BUCKET/i);
}
// 8. AIR-951: one clock stamp is the attempt and the phase receipt, even when now() moves during the write.
{
 let tick=0;
 const stamps=['2026-12-15T15:31:09.000Z','2026-12-15T15:31:14.000Z','2026-12-15T15:31:19.000Z'];
 const seen=[];
 const r=repo({recordAttempt:async(env,arg)=>{seen.push(arg.at);}});
 const s=site({films:ids(1),failAt:()=>403});
 const out=await W.watchlistPhase({repository:r,fetchPage:async()=>{throw Object.assign(new Error('Source HTTP 403: /x'),{code:'challenge',status:403});},parse:s.parse,firstUrl:'https://letterboxd.com/me/watchlist/',username:'me'}).run({env:{},slotKey:'2026-12-15T1630',runId:'r',now:()=>Date.parse(stamps[tick++])});
 assert.equal(out.outcome,'unavailable');
 assert.equal(out.reason,'challenge');
 assert.equal(out.at,seen[0]);
 assert.notEqual(stamps[0],stamps[1],'the clock advanced and the two stamps still match');
}
console.log('letterboxd-sync-watchlist ok');
