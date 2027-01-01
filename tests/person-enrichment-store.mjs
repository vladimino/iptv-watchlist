// AIR-756: Person Enrichment storage against a real scratch D1 schema (v65). Guards, replay, bootstrap, due selection, stale epoch, nothing while off.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Store from '../src/person-enrichment-store.js';

const AT='2026-12-05T10:00:00.000Z',LATER='2026-12-05T10:30:00.000Z',LEASE='lease-1';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout);};
let copies=0;const base=migrated(65);
const world=({scope=true,enabled=1,persons=3}={})=>{
 const file=base.replace(/\.sqlite$/,'-s'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 exec(file,`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`);
 if(scope)exec(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,${enabled},1,'${AT}');`);
 exec(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',7,3,'${AT}','owner');INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','${LEASE}','2026-12-05T12:00:00.000Z','${AT}'),('person_enrichment','${LEASE}','2026-12-05T12:00:00.000Z','${AT}');`);
 for(let i=1;i<=persons;i++)exec(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${i}','tmdb_actor/${i}',1,'${AT}');`);
 return file;
};
const envOf=file=>({DB:d1Standin(file)});
const q=(file,text)=>sql(file,text);
const ctx=(extra={})=>({generation:7,leaseId:LEASE,now:AT,...extra});

// scope off: nothing is runnable, nothing consumed, nothing bootstrapped, nothing due
for(const [label,options] of [['no scope row',{scope:false}],['disabled',{enabled:0}]]){
 const file=world(options);
 exec(file,"INSERT OR IGNORE INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_admitted','person:tmdb_actor/1','','',1,'pending','"+AT+"');");
 assert.deepEqual(await Store.runnableSignals(envOf(file),{now:AT}),[],label+': no runnable signal');
 const signal={kind:'person_admitted',subject:'person:tmdb_actor/1',source:'',part:'',version:1};
 assert.equal((await Store.consumeSignal(envOf(file),{signal,...ctx()})).consumed,false,label);
 assert.equal(q(file,'SELECT COUNT(*) n FROM person_enrichment_state')[0].n,0,label+': no state written');
 assert.equal((await Store.bootstrapPage(envOf(file),ctx())).advanced,false,label);
 assert.deepEqual(await Store.dueWork(envOf(file),{now:AT,cohort:'history'}),[],label);
}
assert.equal((await Store.readScope(envOf(world({scope:false})))).activated,0);

// admission: signal -> state rows, ack, replay writes nothing
{
 const file=world({persons:0});
 exec(file,"INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_admitted','person:nobody','','',1,'pending','"+AT+"');");
 assert.deepEqual(await Store.runnableSignals(envOf(file),{now:AT}),[],'a signal for a Person that does not exist is not runnable');
}
{
 const file=world();
 // the trigger armed nothing before the insert of the world's persons? the scope was inserted first, so each admission emitted a signal
 const signals=await Store.runnableSignals(envOf(file),{now:AT});
 assert.deepEqual(signals.map(s=>s.subject),['person:tmdb_actor/1','person:tmdb_actor/2','person:tmdb_actor/3'],'the gated emitter armed one signal per Person');
 const first=signals[0];
 assert.deepEqual(await Store.consumeSignal(envOf(file),{signal:first,...ctx()}),{consumed:true});
 assert.deepEqual(q(file,"SELECT part,source,status,reason,cohort FROM person_enrichment_state WHERE person_id='person:tmdb_actor/1' ORDER BY part,source"),[
  {part:'name',source:'tmdb',status:'due',reason:'new_person',cohort:'history'},{part:'name',source:'wikidata',status:'due',reason:'new_person',cohort:'history'},{part:'person',source:'*',status:'active',reason:'check_membership',cohort:'history'},{part:'portrait',source:'tmdb',status:'due',reason:'new_person',cohort:'history'},{part:'portrait',source:'wikidata',status:'due',reason:'new_person',cohort:'history'}]);
 assert.equal((await Store.consumeSignal(envOf(file),{signal:first,...ctx()})).reason,'already_consumed','replay writes nothing');
 const before=q(file,'SELECT COUNT(*) n FROM person_enrichment_state')[0].n;
 // guards: stale generation, expired lease, wrong version
 const second=signals[1];
 assert.equal((await Store.consumeSignal(envOf(file),{signal:second,...ctx({generation:6})})).reason,'guarded_out','stale control generation');
 assert.equal((await Store.consumeSignal(envOf(file),{signal:second,...ctx({leaseId:'other'})})).reason,'guarded_out','not the lease holder');
 assert.equal((await Store.consumeSignal(envOf(file),{signal:second,...ctx({now:'2026-12-05T13:00:00.000Z'})})).reason,'guarded_out','expired lease');
 assert.equal((await Store.consumeSignal(envOf(file),{signal:{...second,version:9},...ctx()})).reason,'guarded_out','a version that is not the stored one');
 assert.equal(q(file,'SELECT COUNT(*) n FROM person_enrichment_state')[0].n,before,'guarded-out consumption wrote nothing');
 assert.equal(q(file,"SELECT state FROM enrichment_signal WHERE subject='person:tmdb_actor/2'")[0].state,'pending');
 assert.equal((await Store.consumeSignal(envOf(file),{signal:{...second,kind:'film_x'},...ctx()})).reason,'bad_kind');
 // retired Person: a redirect makes its signal not runnable
 exec(file,"INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_actor/3','person:tmdb_actor/2','"+AT+"');");
 assert.ok(!(await Store.runnableSignals(envOf(file),{now:AT})).some(s=>s.subject==='person:tmdb_actor/3'),'a retired Person is not runnable');
 assert.equal((await Store.consumeSignal(envOf(file),{signal:signals[2],...ctx()})).reason,'guarded_out');
 // backoff window
 exec(file,"UPDATE enrichment_signal SET retry_at='2026-12-05T11:00:00.000Z' WHERE subject='person:tmdb_actor/2';");
 assert.deepEqual(await Store.runnableSignals(envOf(file),{now:AT}),[]);
 assert.equal((await Store.runnableSignals(envOf(file),{now:'2026-12-05T11:00:00.000Z'})).length,2);

 // changed: epochs and reopening of finished work, one unit at a time
 const work=(await Store.dueWork(envOf(file),{now:AT,cohort:'history'}));
 assert.deepEqual(work.map(w=>w.part+'/'+w.source),['name/tmdb','name/wikidata','portrait/tmdb','portrait/wikidata']);
 const planned=work[0];
 assert.deepEqual(await Store.recordOutcome(envOf(file),{work:planned,outcome:{status:'complete',sourceVersion:'tmdb:v1',codeVersion:'pn-1',recheckAt:'2026-12-10T00:00:00.000Z'},...ctx()}),{recorded:true});
 assert.deepEqual(await Store.recordOutcome(envOf(file),{work:planned,outcome:{status:'complete'},...ctx()}),{recorded:false,reason:'guarded_out'},'a replayed outcome at the old revision is refused');
 assert.equal(q(file,"SELECT status,revision,failures FROM person_enrichment_state WHERE person_id='person:tmdb_actor/1' AND source='tmdb' AND part='name'")[0].revision,2);
 exec(file,"INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_changed','person:tmdb_actor/1','','',1,'pending','"+AT+"');");
 const changed=(await Store.runnableSignals(envOf(file),{now:AT})).find(s=>s.kind==='person_changed');
 assert.deepEqual(await Store.consumeSignal(envOf(file),{signal:changed,...ctx()}),{consumed:true});
 const row=q(file,"SELECT status,refresh_epoch,recheck_at,retry_at FROM person_enrichment_state WHERE person_id='person:tmdb_actor/1' AND source='tmdb' AND part='name'")[0];
 assert.deepEqual(row,{status:'due',refresh_epoch:1,recheck_at:null,retry_at:null},'a causal re-arm reopens finished work');
 assert.equal(q(file,"SELECT plan_epoch FROM person_enrichment_state WHERE person_id='person:tmdb_actor/1' AND part='person'")[0].plan_epoch,1);
 // stale epoch: an outcome planned before the re-arm writes nothing
 const stale={...planned,revision:2,planEpoch:0,refreshEpoch:0};
 assert.equal((await Store.recordOutcome(envOf(file),{work:stale,outcome:{status:'complete'},...ctx()})).recorded,false,'stale refresh epoch');
 assert.equal(q(file,"SELECT status FROM person_enrichment_state WHERE person_id='person:tmdb_actor/1' AND source='tmdb' AND part='name'")[0].status,'due');
 // failure bookkeeping
 const fresh=(await Store.dueWork(envOf(file),{now:AT,cohort:'new'})).find(w=>w.source==='wikidata');
 await Store.recordOutcome(envOf(file),{work:fresh,outcome:{status:'due',failureClass:'transport',failureSignature:'http_503',retryAt:'2026-12-05T10:01:00.000Z'},...ctx()});
 const failedRow=q(file,"SELECT status,failures,transport_streak,failure_class,retry_at FROM person_enrichment_state WHERE person_id='person:tmdb_actor/1' AND part='name' AND source='wikidata'")[0];
 assert.deepEqual(failedRow,{status:'due',failures:1,transport_streak:1,failure_class:'transport',retry_at:'2026-12-05T10:01:00.000Z'});
 assert.ok(!(await Store.dueWork(envOf(file),{now:AT,cohort:'history'})).some(w=>w.part==='name'&&w.source==='wikidata'&&w.personId==='person:tmdb_actor/1'),'a backed-off row leaves the window');
 // metrics
 const metrics=await Store.metrics(envOf(file));
 assert.ok(metrics.backlog>=1&&metrics.total>=2);
}

// bootstrap pages by id with a cursor; coalesces with already armed signals; finishes
{
 const file=world({persons:5});
 exec(file,"DELETE FROM enrichment_signal;");
 let page=await Store.bootstrapPage(envOf(file),ctx({limit:2}));
 assert.deepEqual([page.count,page.done],[2,false]);
 assert.equal(q(file,"SELECT bootstrap_cursor,bootstrap_state FROM catalog_enrichment_scope WHERE scope='person'")[0].bootstrap_cursor,'person:tmdb_actor/2');
 assert.equal(q(file,'SELECT generation FROM catalog_enrichment_control')[0].generation,7,'a bootstrap page does not fence the control generation');
 page=await Store.bootstrapPage(envOf(file),ctx({limit:2}));page=await Store.bootstrapPage(envOf(file),ctx({limit:2}));
 assert.deepEqual([page.count,page.done],[1,true]);
 assert.equal(q(file,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted'")[0].n,5);
 assert.equal((await Store.bootstrapPage(envOf(file),ctx())).reason,'done');
 await Store.bootstrapPage(envOf(file),ctx());
 assert.equal(q(file,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='person_admitted'")[0].n,5,'idempotent');
 // a stale generation writes nothing, not even the cursor
 const other=world({persons:3});exec(other,'DELETE FROM enrichment_signal;');
 assert.deepEqual(await Store.bootstrapPage(envOf(other),ctx({generation:5})),{advanced:false,reason:'guarded_out'},'a zero-effect guarded page does not report progress');
 assert.equal(q(other,'SELECT COUNT(*) n FROM enrichment_signal')[0].n,0);
 assert.equal(q(other,"SELECT bootstrap_state FROM catalog_enrichment_scope WHERE scope='person'")[0].bootstrap_state,'none');
}
// the due window is a keyset and each cohort is separate
{
 const file=world({persons:3});
 for(const signal of await Store.runnableSignals(envOf(file),{now:AT}))await Store.consumeSignal(envOf(file),{signal,...ctx({cohort:signal.subject.endsWith('1')?'live':'history'})});
 const live=await Store.dueWork(envOf(file),{now:AT,cohort:'live'});
 assert.deepEqual(new Set(live.map(w=>w.personId)),new Set(['person:tmdb_actor/1']));
 const page1=await Store.dueWork(envOf(file),{now:AT,cohort:'history',limit:2});
 const page2=await Store.dueWork(envOf(file),{now:AT,cohort:'history',after:page1.at(-1).cursor,limit:2});
 assert.equal(page1.length,2);assert.equal(page2.length,2);
 assert.equal(new Set([...page1,...page2].map(w=>w.personId+w.part+w.source)).size,4,'no row twice across pages');
}
// P1 re-arm fencing: an ordinary IN-FLIGHT due row is fenced by a causal change, before and after the signal is consumed
{
 const file=world({persons:1});
 for(const signal of await Store.runnableSignals(envOf(file),{now:AT}))await Store.consumeSignal(envOf(file),{signal,...ctx()});
 const planned=(await Store.dueWork(envOf(file),{now:AT,cohort:'history'})).find(w=>w.source==='wikidata');
 assert.equal(planned.parentEpoch,0);assert.equal(planned.status,'due');
 // 1. a change that is armed but not consumed yet already makes the plan stale
 exec(file,"INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_changed','person:tmdb_actor/1','','',1,'pending','"+AT+"');");
 assert.deepEqual(await Store.recordOutcome(envOf(file),{work:planned,outcome:{status:'complete'},...ctx()}),{recorded:false,reason:'guarded_out'},'pending causal signal');
 // 2. once consumed the due row has a new refresh epoch and the parent a new plan epoch: the old plan still fails
 const changed=(await Store.runnableSignals(envOf(file),{now:AT})).find(s=>s.kind==='person_changed');
 assert.deepEqual(await Store.consumeSignal(envOf(file),{signal:changed,...ctx()}),{consumed:true});
 const after=q(file,"SELECT status,refresh_epoch,reason FROM person_enrichment_state WHERE person_id='person:tmdb_actor/1' AND part='name' AND source='wikidata'")[0];
 assert.deepEqual(after,{status:'due',refresh_epoch:1,reason:'causal_rearm'},'an already-due row is reopened and its refresh epoch moves');
 assert.deepEqual(await Store.recordOutcome(envOf(file),{work:planned,outcome:{status:'complete'},...ctx()}),{recorded:false,reason:'guarded_out'},'stale refresh epoch');
 assert.deepEqual(await Store.recordOutcome(envOf(file),{work:{...planned,refreshEpoch:1,revision:planned.revision+1},outcome:{status:'complete'},...ctx()}),{recorded:false,reason:'guarded_out'},'a plan that guessed the new row epochs but kept the old parent epoch is fenced by the parent epoch');
 const replanned=(await Store.dueWork(envOf(file),{now:AT,cohort:'new'})).find(w=>w.source==='wikidata');
 assert.equal(replanned.parentEpoch,1);
 assert.deepEqual(await Store.recordOutcome(envOf(file),{work:replanned,outcome:{status:'complete'},...ctx()}),{recorded:true},'the re-plan against the current facts commits');
 // 3. not_applicable (no proven key) is reopened by a later causal change, so a newly acquired key can apply
 exec(file,"UPDATE person_enrichment_state SET status='not_applicable',reason='no_proven_key' WHERE person_id='person:tmdb_actor/1' AND part='name' AND source='tmdb';INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_changed','person:tmdb_actor/1','','',2,'pending','"+AT+"') ON CONFLICT(kind,subject,source,part) DO UPDATE SET version=excluded.version,state='pending';");
 const again=(await Store.runnableSignals(envOf(file),{now:AT})).find(s=>s.kind==='person_changed');
 await Store.consumeSignal(envOf(file),{signal:again,...ctx()});
 assert.equal(q(file,"SELECT status FROM person_enrichment_state WHERE person_id='person:tmdb_actor/1' AND part='name' AND source='tmdb'")[0].status,'due','not_applicable is reopened');
 // 4. a retired holder: its outcome is refused
 exec(file,"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/9','tmdb_actor/9',1,'"+AT+"');INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_actor/1','person:tmdb_actor/9','"+AT+"');");
 assert.equal((await Store.recordOutcome(envOf(file),{work:replanned,outcome:{status:'complete'},...ctx()})).recorded,false);
}
// the AI outcome statement: ONE per-item conditional outcome (expected row revision + exact input), guarded, never moved by an older plan epoch, a terminal answer never downgraded
{
 const file=world({persons:1});const PID='person:tmdb_actor/1';
 for(const signal of await Store.runnableSignals(envOf(file),{now:AT}))await Store.consumeSignal(envOf(file),{signal,...ctx()});
 const D1='d'.repeat(64),D2='e'.repeat(64);
 const done=(digest=D1,status='complete')=>({status,reason:'written',sourceVersion:digest,codeVersion:'pn-ai-1'});
 const retry=(digest=D1)=>({status:'due',reason:'unanswered',failureClass:'repairable',failureSignature:'unanswered',sourceVersion:digest,codeVersion:'pn-ai-1'});
 const stmt=(over={})=>Store.aiOutcomeStatement({personId:PID,parentEpoch:0,planEpoch:0,outcome:done(),generation:7,leaseId:LEASE,now:AT,expectedRevision:null,...over});
 const row=()=>Store.readAiState(envOf(file),PID);
 assert.equal(await row(),null);assert.equal(Store.answeredDigestOf(null),null);
 // first use: the row must not exist yet; the same attempt replayed finds the row and writes nothing
 assert.equal(await Store.runStatement(envOf(file),stmt()),true);
 assert.equal(await Store.runStatement(envOf(file),stmt()),false,'the same attempt replayed (expected: no row) writes nothing');
 const first=await row();assert.equal(first.status,'complete');assert.equal(first.sourceVersion,D1);assert.equal(Store.answeredDigestOf(first),D1);
 assert.equal(await Store.runStatement(envOf(file),stmt({generation:6,expectedRevision:first.revision})),false,'stale control generation');
 assert.equal(await Store.runStatement(envOf(file),stmt({parentEpoch:3,expectedRevision:first.revision})),false,'stale parent epoch');
 // a LATE null or retry for the same input, even with the current revision, never downgrades the terminal answer; with a stale revision it is a different attempt and writes nothing either
 assert.equal(await Store.runStatement(envOf(file),stmt({expectedRevision:first.revision,outcome:retry()})),false,'late retry cannot overwrite an accepted answer for the same input');
 assert.equal(await Store.runStatement(envOf(file),stmt({expectedRevision:first.revision,outcome:{status:'due',reason:'model_null',failureClass:'repairable',failureSignature:'x',sourceVersion:D1,codeVersion:'pn-ai-1'}})),false);
 assert.equal(await Store.runStatement(envOf(file),stmt({expectedRevision:first.revision-1,outcome:done(D1,'complete_with_gaps')})),false,'a stale revision is a stale attempt');
 assert.deepEqual(await row(),first,'the accepted answer is intact');
 // a deliberate NEW input (a different digest) reads the current revision and may replace the answer, even with a retry outcome of the new input
 assert.equal(await Store.runStatement(envOf(file),stmt({expectedRevision:first.revision,outcome:retry(D2)})),true,'a new input is a new attempt');
 const second=await row();assert.equal(second.status,'due');assert.equal(second.failures,1);assert.equal(second.revision,first.revision+1);assert.equal(Store.answeredDigestOf(second),null,'a due row is not an answer, so it never suppresses the retry');
 // the same failed attempt delivered twice counts once (the second finds a moved revision), the next deliberate retry reads the new revision and counts
 assert.equal(await Store.runStatement(envOf(file),stmt({expectedRevision:first.revision,outcome:retry(D2)})),false,'duplicate response of the same attempt');
 assert.equal((await row()).failures,1);
 assert.equal(await Store.runStatement(envOf(file),stmt({expectedRevision:second.revision,outcome:retry(D2)})),true);
 assert.equal((await row()).failures,2);
 // success after failures, then the terminal answer holds against a late retry of the same input
 const third=await row();
 assert.equal(await Store.runStatement(envOf(file),stmt({expectedRevision:third.revision,outcome:done(D2)})),true);
 const fourth=await row();assert.equal(fourth.failures,0);assert.equal(Store.answeredDigestOf(fourth),D2);
 assert.equal(await Store.runStatement(envOf(file),stmt({expectedRevision:fourth.revision,outcome:retry(D2)})),false);
 exec(file,"UPDATE person_enrichment_state SET plan_epoch=5 WHERE person_id='person:tmdb_actor/1' AND source='ai';");
 const fifth=await row();
 assert.equal(await Store.runStatement(envOf(file),stmt({planEpoch:2,expectedRevision:fifth.revision,outcome:done(D1)})),false,'an older plan epoch never moves a newer row');
 assert.throws(()=>stmt({expectedRevision:'1'}),{code:'film_person_invalid'});
}
console.log('person enrichment store: ok');

// A signal of a merged-away Person is closed, a live one is left; a stale generation or lease closes nothing. The re-arm of an undo (a database trigger) is proven in canonical-person-owner-merge.mjs.
{
 const file=world();
 for(const i of [1,2])exec(file,`INSERT OR REPLACE INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_admitted','person:tmdb_actor/${i}','','',1,'pending','${AT}');`);
 exec(file,`PRAGMA foreign_keys=OFF;INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_actor/1','person:tmdb_actor/2','${AT}');`);
 const env={DB:d1Standin(file,{batchMeta:true})};
 assert.equal(await Store.mootSignals(env,ctx({generation:6})),0,'stale generation');
 assert.equal(await Store.mootSignals(env,ctx({leaseId:'other'})),0,'foreign lease');
 const of=n=>q(file,`SELECT COUNT(*) AS n FROM enrichment_signal WHERE subject='person:tmdb_actor/${n}' AND state='pending'`)[0].n;
 const dead=Number(of(1)),live=Number(of(2));assert.ok(dead>0&&live>0);
 assert.equal(await Store.mootSignals(env,ctx()),dead,'every pending signal of the merged-away Person');
 assert.deepEqual([Number(of(1)),Number(of(2))],[0,live]);
 assert.equal(await Store.mootSignals(env,ctx()),0,'idempotent');
}
console.log('person moot signals: ok');

// AIR-1325: the work of a merged-away Person is not due; the closing write takes the head rows of a merged-away Person, under the same fences, once
{
 const file=world();
 const env={DB:d1Standin(file,{batchMeta:true})};
 const states=(n,text)=>Number(q(file,`SELECT COUNT(*) AS n FROM person_enrichment_state WHERE person_id='person:tmdb_actor/${n}' AND part<>'person' AND ${text}`)[0].n);
 exec(file,`INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) VALUES ('person:tmdb_actor/1','name','tmdb','due','new_person','history','${AT}','${AT}'),('person:tmdb_actor/2','name','tmdb','due','new_person','history','${AT}','${AT}');
  INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,retry_at,updated_at) VALUES ('person:tmdb_actor/1','name','ai','due','model_null','history','${AT}','${AT}','${AT}');
  UPDATE enrichment_signal SET acked_version=version,state='consumed';`);
 const due=async()=>[...await Store.dueWork(env,{now:AT,cohort:'history',limit:50,aiOn:true}),...await Store.dueAiRetries(env,{now:AT,limit:10})].map(work=>work.personId);
 assert.ok((await due()).includes('person:tmdb_actor/2'));
 exec(file,`PRAGMA foreign_keys=OFF;INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_actor/1','person:tmdb_actor/2','${AT}');`);
 assert.ok(!(await due()).includes('person:tmdb_actor/1'),'the work of a merged-away Person is not due');
 const open=states(1,"status IN ('due','deferred_repair')");
 assert.ok(open>=2);
 assert.equal(await Store.closeMergedAwayWork(env,ctx({generation:6})),0,'stale generation');
 assert.equal(await Store.closeMergedAwayWork(env,ctx({leaseId:'other'})),0,'foreign lease');
 assert.equal(await Store.closeMergedAwayWork(env,ctx()),open,'the name rows and the AI retry row');
 assert.equal(states(1,"status='not_applicable' AND reason='person_gone'"),open);
 assert.ok(states(2,"status='due'")>0,'a live Person is left');
 assert.equal(await Store.closeMergedAwayWork(env,ctx()),0,'idempotent');
}
console.log('person merged-away work: ok');
