// AIR-981 (U1): the shared Person Enrichment status read model against the real D1 schema. States, unknown-not-zero, GET writes nothing, bounded plans.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Status from '../src/person-enrichment-status.js';

const NOW='2026-12-21T12:00:00.000Z',T=ms=>new Date(Date.parse(NOW)+ms).toISOString();
const H=3600000,MIN=60000;
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const full=migrated(),noPortrait=migrated(78);
let copies=0;
const world=({base=full,scope='on',bootstrap='done',rows=[],persons=3,signals=0}={})=>{
 const file=base.replace(/\.sqlite$/,'-st'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 for(let i=1;i<=persons;i++)exec(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${i}','tmdb_actor/${i}',1,'${T(-H)}');`);
 if(scope!=='none')exec(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,bootstrap_state,revision,updated_at) VALUES ('person',${scope==='notactivated'?0:1},${scope==='on'?1:0},'${bootstrap}',1,'${T(-H)}');`);
 for(const [i,r] of rows.entries()){const {person=1+i%persons,part='name',source='tmdb',status='due',failures=0,retry=null,due=T(-2*MIN),updated=T(-MIN),cohort='history'}=r;
  exec(file,`INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,cohort,failures,retry_at,due_since,updated_at) VALUES ('person:tmdb_actor/${person}','${part}','${source}','${status}','${cohort}',${failures},${retry?`'${retry}'`:'NULL'},'${due}','${updated}');`);}
 for(let i=0;i<signals;i++)exec(file,`INSERT OR IGNORE INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_changed','person:tmdb_actor/${i+1}','','',1,'pending','${T(-MIN)}');`);
 return file;
};
const read=(file,opts={})=>Status.readPersonEnrichmentStatus({DB:d1Standin(file)},{now:NOW,...opts});
const lane=(over={})=>({configured:true,control:{state:'active',generation:7},leaseUntil:null,lastTick:{state:'finished',startedAt:T(-5*MIN),finishedAt:T(-4*MIN)},progressAt:T(-5*MIN),...over});
const due=n=>Array.from({length:n},(_,i)=>({person:1+i%3,part:i<n/2?'name':'portrait',source:i%2?'tmdb':'wikidata'}));

// -- scope states
let s=await read(world({scope:'none'}));
assert.deepEqual([s.state,s.reasonCode,s.readable],['not_activated','scope_absent',true]);
assert.equal(s.names.backlog,null,'absent scope is not a zero');assert.equal(s.portraits.backlog,null);
s=await read(world({scope:'notactivated'}));assert.deepEqual([s.state,s.reasonCode],['not_activated','scope_not_activated']);
s=await read(world({scope:'off'}));assert.deepEqual([s.state,s.reasonCode],['disabled','scope_disabled']);
// -- unknown: missing table / read error (never 0)
{const old=migrated(46),file=old.replace(/\.sqlite$/,'-old.sqlite');fs.copyFileSync(old,file);s=await read(file);}
assert.deepEqual([s.state,s.reasonCode,s.readable],['unknown','schema_missing',false]);assert.equal(s.names.backlog,null);
{const file=world();exec(file,'DROP TABLE person_enrichment_state;');s=await read(file);
 assert.deepEqual([s.state,s.reasonCode,s.readable],['unknown','state_table_missing',false]);assert.equal(s.names.backlog,null);assert.equal(s.portraits.failing,null);}
{const file=world();const env={DB:d1Standin(file,{onQuery:async text=>{if(/person_enrichment_state/.test(text))throw new Error('D1_ERROR: boom');}})};
 s=await Status.readPersonEnrichmentStatus(env,{now:NOW});assert.deepEqual([s.state,s.reasonCode],['unknown','state_unreadable']);assert.equal(s.names.backlog,null);}
{s=await Status.readPersonEnrichmentStatus({},{now:NOW});assert.equal(s.state,'unknown');}
// -- idle (empty is idle, not a fake health proof of backlog 0 elsewhere)
s=await read(world(),{sharedLane:lane()});assert.deepEqual([s.state,s.reasonCode,s.names.backlog,s.inbox.pending],['idle','no_work',0,0]);
// -- bootstrapping
s=await read(world({bootstrap:'running',rows:due(4)}),{sharedLane:lane({progressAt:null}),deep:true});
assert.deepEqual([s.state,s.reasonCode,s.bootstrap.state],['bootstrapping','progressing','running']);
// -- paused (shared control)
s=await read(world({rows:due(2)}),{sharedLane:lane({control:{state:'paused'}})});assert.deepEqual([s.state,s.reasonCode],['paused','control_paused']);
// -- waiting_film: hold and lease, never failure
s=await read(world({rows:due(2)}),{sharedLane:lane({leaseUntil:T(5*MIN),filmHold:{until:T(MIN)}})});assert.deepEqual([s.state,s.reasonCode],['waiting_film','film_hold']);
s=await read(world({rows:due(2)}),{sharedLane:lane({leaseUntil:T(5*MIN)})});assert.deepEqual([s.state,s.reasonCode],['waiting_film','lease_held']);
// -- active: shallow, lease free, work pending, progress not read -> active/work_pending; deep recent progress -> progressing
s=await read(world({rows:due(4)}),{sharedLane:lane()});assert.deepEqual([s.state,s.reasonCode,s.names.backlog,s.portraits.backlog],['active','work_pending',2,2]);
assert.equal(s.names.complete,null,'complete is unknown without a deep read');assert.equal(s.lastProgressAt,null);
s=await read(world({rows:[...due(4),{person:1,part:'name',source:'ai',status:'complete',updated:T(-MIN)}]}),{sharedLane:lane(),deep:true});
assert.deepEqual([s.state,s.reasonCode,s.names.complete,s.lastProgressAt],['active','progressing',1,T(-MIN)]);
// healthy does not need backlog 0: backlog with recent progress is active
// -- stale / stuck from deep progress, only with due work and a free lease
const aged=ageMs=>[...due(2).map(r=>({...r,updated:T(-ageMs),due:T(-ageMs)})),{person:3,part:'name',source:'ai',status:'complete',updated:T(-ageMs)}];
s=await read(world({rows:aged(3*H)}),{sharedLane:lane(),deep:true});assert.deepEqual([s.state,s.reasonCode],['stale','person_progress_old']);
s=await read(world({rows:aged(8*H)}),{sharedLane:lane(),deep:true});assert.deepEqual([s.state,s.reasonCode],['stuck','no_person_progress']);
s=await read(world({rows:aged(8*H)}),{sharedLane:lane({leaseUntil:T(MIN)}),deep:true});assert.equal(s.state,'waiting_film','a live lease is never stuck');
s=await read(world({rows:[{person:3,part:'name',source:'ai',status:'complete',updated:T(-8*H)}]}),{sharedLane:lane(),deep:true});assert.equal(s.state,'idle','no due work is never stuck');
s=await read(world({rows:due(2).map(r=>({...r,due:T(-9*H)}))}),{sharedLane:lane()});assert.deepEqual([s.state,s.reasonCode],['unknown','progress_unread'],'stuck is never claimed from unread progress');
// -- failing / retry: all remaining rows backed off after failures
s=await read(world({rows:[{status:'deferred_repair',failures:3,retry:T(20*MIN)},{part:'portrait',source:'wikidata',status:'due',failures:1,retry:T(10*MIN)}]}),{sharedLane:lane()});
assert.deepEqual([s.state,s.reasonCode,s.names.failing,s.portraits.failing,s.nextRetryAt],['failing','retry_backoff',1,1,T(10*MIN)]);
// backed off without failures is a wait, not a failure
s=await read(world({rows:[{status:'due',retry:T(20*MIN)}]}),{sharedLane:lane()});assert.deepEqual([s.state,s.reasonCode],['idle','backoff_wait']);
// -- an unreadable inbox is unknown, never idle; known work is still judged
{const file=world();const env={DB:d1Standin(file,{onQuery:async t=>{if(/enrichment_signal/.test(t))throw new Error('D1_ERROR: boom');}})};
 s=await Status.readPersonEnrichmentStatus(env,{now:NOW,sharedLane:lane()});assert.deepEqual([s.state,s.reasonCode,s.inbox.pending],['unknown','signals_unreadable',null]);
 const f2=world({rows:due(2)});s=await Status.readPersonEnrichmentStatus({DB:d1Standin(f2,{onQuery:async t=>{if(/enrichment_signal/.test(t))throw new Error('x');}})},{now:NOW,sharedLane:lane()});assert.equal(s.state,'active');}
// -- an expired Film hold is not a wait
s=await read(world({rows:due(2)}),{sharedLane:lane({filmHold:{until:T(-MIN)}})});assert.equal(s.state,'active');
// -- inbox work counts as work
s=await read(world({signals:2}),{sharedLane:lane()});assert.deepEqual([s.state,s.inbox.pending],['active',2]);
// -- deep portrait coverage: per Person, effective class; unknown without the table
// the portrait table itself is unnumbered-staged in some tests; here the full schema has it
{const file=world();
 let ok=true;try{exec(file,"DROP TRIGGER IF EXISTS person_portrait_source_marker_insert;DROP TRIGGER IF EXISTS person_portrait_source_membership_insert;");exec(file,`PRAGMA foreign_keys=OFF;INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,observed_at,updated_at) VALUES ('r1','person:tmdb_actor/1','tmdb','present','/p.jpg','${T(-H)}','${T(-H)}'),('r2','person:tmdb_actor/1','wikidata','absent',NULL,'${T(-H)}','${T(-H)}'),('r3','person:tmdb_actor/2','tmdb','absent',NULL,'${T(-H)}','${T(-H)}');`);}catch{ok=false;}
 if(ok){s=await read(file,{sharedLane:lane(),deep:true});assert.deepEqual([s.portraits.presentPersons,s.portraits.absentPersons,s.portraits.unusablePersons],[1,1,0]);}
 else console.log('portrait fixture skipped: marker/membership triggers');}
{const file=world({base:noPortrait});s=await read(file,{sharedLane:lane(),deep:true});assert.deepEqual([s.portraits.presentPersons,s.portraits.absentPersons],[null,null],'missing portrait table is unknown, not 0');}
// -- deltas are never claimed
assert.deepEqual(s.deltas,{known:false});

// -- GET writes nothing + bounded plans
{const file=world({rows:due(6),signals:1,bootstrap:'running'});
 const before=JSON.stringify(sql(file,"SELECT (SELECT COUNT(*) FROM person_enrichment_state) a,(SELECT COUNT(*) FROM enrichment_signal) b,(SELECT group_concat(updated_at) FROM person_enrichment_state) c,(SELECT revision FROM catalog_enrichment_scope WHERE scope='person') d"));
 const seen=[];
 const env={DB:d1Standin(file,{onQuery:async text=>{seen.push(text);}})};
 await Status.readPersonEnrichmentStatus(env,{now:NOW,sharedLane:lane(),deep:true});
 const after=JSON.stringify(sql(file,"SELECT (SELECT COUNT(*) FROM person_enrichment_state) a,(SELECT COUNT(*) FROM enrichment_signal) b,(SELECT group_concat(updated_at) FROM person_enrichment_state) c,(SELECT revision FROM catalog_enrichment_scope WHERE scope='person') d"));
 assert.equal(after,before,'status read changes nothing');
 assert.ok(seen.every(text=>/^\s*SELECT/i.test(text)),'only SELECT statements: '+seen.find(text=>!/^\s*SELECT/i.test(text)));
 // shallow queries are index-bounded: no unindexed scan of the state table or the inbox
 const probe=async(text,binds)=>{let i=0;return (await d1Standin(file).prepare('EXPLAIN QUERY PLAN '+text.replace(/\?/g,()=>binds[i++])).all()).results.map(r=>r.detail).join(' | ');};
 const backlog=await probe(Status.QUERIES.backlog,[10001]),head=await probe(Status.QUERIES.head,["'history'"]),signals=await probe(Status.QUERIES.signals,[10001]),scope=await probe(Status.QUERIES.scope,[]);
 assert.match(backlog,/person_enrichment_state_runnable/);assert.doesNotMatch(backlog,/SCAN person_enrichment_state(?! USING)/);
 assert.match(head,/person_enrichment_state_runnable/);assert.doesNotMatch(head,/TEMP B-TREE/);
 assert.match(signals,/enrichment_signal_by_state/);
 assert.match(scope,/SEARCH catalog_enrichment_scope/);
 // the unbounded reads are deep-only
 const shallowSeen=[];await Status.readPersonEnrichmentStatus({DB:d1Standin(file,{onQuery:async t=>{shallowSeen.push(t);}})},{now:NOW,sharedLane:lane()});
 assert.ok(!shallowSeen.some(t=>/GROUP BY part,status|MAX\(updated_at\)|person_portrait_source/.test(t)),'shallow read has no unbounded query');
}
{const big=world({rows:due(4)});s=await read(big,{sharedLane:lane()});assert.equal(s.bounds.lowerBound,false);}
// -- the shared lane is input: absent / unreadable never reads as free
for(const [label,opts] of [['null',{}],['non-object',{sharedLane:'x'}],['control null',{sharedLane:lane({control:null})}],['unconfigured',{sharedLane:{configured:false}}],['bad lease',{sharedLane:lane({leaseUntil:'garbage'})}],['bad hold',{sharedLane:lane({filmHold:{until:'garbage'}})}]]){
 for(const rows of [[],due(2)]){s=await read(world({rows}),opts);assert.deepEqual([s.state,s.reasonCode],['unknown','shared_lane_unreadable'],label+' '+rows.length);}}
s=await read(world({rows:[{status:'deferred_repair',failures:3,retry:T(20*MIN)}]}));assert.equal(s.state,'failing','person-only failing may stay without the lane');
s=await read(world({scope:'off'}));assert.equal(s.state,'disabled');
s=await read(world({rows:due(2)}),{sharedLane:lane({filmHold:true})});assert.equal(s.state,'waiting_film','a hold object/flag without until is active');
// -- the validation gate: table-driven. Base facts judge to active/progressing; every verdict-relevant field replaced by an invalid value must give `unknown`.
const base=()=>({now:NOW,scope:{read:'ok',present:true,activated:1,enabled:1,bootstrapState:'done',cursor:null},state:{read:'ok'},
 backlog:{total:2,capped:false,name:{backlog:1,failing:0},portrait:{backlog:1,failing:0}},head:{dueNow:true,oldestDueAt:T(-MIN),nextRetryAt:null},signals:{pending:0,oldestAt:null,capped:false,read:'ok'},
 lastProgressAt:T(-MIN),progress:{read:'ok',at:T(-MIN)},shared:{configured:true,controlState:'active',leaseUntil:null,filmHold:null,lastTickAt:null}});
assert.deepEqual(Status.classify(base()),{state:'active',reasonCode:'progressing'});
const set=(obj,path,value)=>{const parts=path.split('.');let o=obj;for(const k of parts.slice(0,-1)){if(o[k]===null||typeof o[k]!=='object')return false;o=o[k];}o[parts.at(-1)]=value;return true;};
const BAD=[undefined,null,NaN,'garbage',-1,1.5,{},[],'2026-13-45T99:00:00.000Z',Infinity];
const ISO_PATHS={'head.oldestDueAt':[undefined,null],'head.nextRetryAt':[undefined,null],'shared.leaseUntil':[undefined,null],'shared.filmHold':[undefined,null],'lastProgressAt':[undefined,null],'signals.pending':[null],'signals.capped':[undefined],'backlog.capped':[undefined],'shared.configured':[undefined]};
const PATHS=['now','scope.read','scope.present','scope.activated','scope.enabled','scope.bootstrapState','state.read','backlog.total','backlog.capped','backlog.name.backlog','backlog.name.failing','backlog.portrait.backlog','backlog.portrait.failing','head.dueNow','head.oldestDueAt','head.nextRetryAt','signals.pending','signals.capped','shared.configured','shared.controlState','shared.leaseUntil','shared.filmHold','lastProgressAt','progress.read'];
for(const path of PATHS)for(const bad of BAD){
 if((ISO_PATHS[path]||[]).some(v=>Object.is(v,bad)))continue;
 // a typed non-boolean for a boolean-or-absent flag and the rest: all must be refused
 const f=base();set(f,path,bad);const v=Status.classify(f);
 assert.equal(v.state,'unknown',`${path}=${String(bad)} -> ${v.state}/${v.reasonCode}`);
 const m=Status.present(f);
 for(const n of [m.names.backlog,m.names.failing,m.portraits.backlog,m.portraits.failing,m.inbox.pending])assert.ok(n===null||Number.isInteger(n)&&n>=0,'sanitized count at '+path);
 if(path.startsWith('backlog.')&&!path.endsWith('capped'))assert.ok(m.names.backlog===null||m.names.backlog===(path==='backlog.name.backlog'?null:1),'no garbage shown as a count');
}
// invalid filmHold shapes
for(const hold of ['yes',1,{},{until:'garbage'},[],'true'])assert.equal(Status.classify({...base(),shared:{...base().shared,filmHold:hold}}).state,'unknown','hold '+JSON.stringify(hold));
const noProg={lastProgressAt:null,progress:{read:'ok',at:null}};
assert.equal(Status.classify({...base(),...noProg,shared:{...base().shared,filmHold:true}}).state,'waiting_film');
assert.equal(Status.classify({...base(),...noProg,shared:{...base().shared,filmHold:{until:T(MIN)}}}).state,'waiting_film');
assert.equal(Status.classify({...base(),shared:{...base().shared,filmHold:{until:T(MIN)}}}).reasonCode,'progressing');
for(const c of ['ACTIVE','stopped',1,null])assert.equal(Status.classify({...base(),shared:{...base().shared,controlState:c}}).reasonCode,'shared_lane_unreadable');
assert.equal(Status.classify({...base(),shared:null}).reasonCode,'shared_lane_unreadable');
// future progress is never "progressing"
assert.deepEqual(Status.classify({...base(),lastProgressAt:T(5*MIN),progress:{read:'ok',at:T(5*MIN)}}),{state:'unknown',reasonCode:'progress_future'});
assert.equal(Status.classify({...base(),progress:{read:'failed',at:null},lastProgressAt:null}).reasonCode,'progress_unread');
assert.equal(Status.classify({...base(),progress:{read:'ok',at:null},lastProgressAt:null}).reasonCode,'work_pending');
// states decided from Person facts alone bypass a bad lane or progress
{const f=base();f.head.dueNow=false;f.head.nextRetryAt=T(10*MIN);f.backlog.name.failing=1;f.shared=null;f.progress={read:'failed'};assert.deepEqual(Status.classify(f),{state:'failing',reasonCode:'retry_backoff'});}
{const f=base();f.shared=null;f.scope.enabled=0;assert.equal(Status.classify(f).state,'disabled');f.scope.activated=0;assert.equal(Status.classify(f).state,'not_activated');}
// cross-fact contradictions are unknown (rows can complete between the reads)
{const f=base();f.head.dueNow=false;assert.deepEqual(Status.classify(f),{state:'unknown',reasonCode:'facts_invalid'});
 const g=base();g.backlog={total:0,capped:false,name:{backlog:0,failing:0},portrait:{backlog:0,failing:0}};assert.equal(Status.classify(g).reasonCode,'facts_invalid');}
// a VALID paused control wins over failing; an invalid lane is unknown first
for(const c of ['paused','inactive']){const f=base();f.head.dueNow=false;f.head.nextRetryAt=T(10*MIN);f.backlog.name.failing=1;f.shared.controlState=c;assert.deepEqual(Status.classify(f),{state:'paused',reasonCode:'control_'+c});}
// malformed deep facts do not throw in present()
for(const deep of [{},{names:null},'x',[],{names:{},portraits:{}}]){const f=base();f.deep=deep;f.deepRead={status:true,progress:true,portrait:true};const m=Status.present(f);assert.equal(m.names.complete,null);assert.equal(m.bounds.deep,false);}
// malformed rows from the reader: that sub-read fails, never 0
{const std=(over={})=>{const g={scope:{activated:1,enabled:1,bootstrap_state:'done',bootstrap_cursor:null},backlog:[{part:'name',n:2,f:0}],head:{due_since:T(-MIN),retry_at:null},signals:{n:0,oldest:null},deepStatus:[{part:'name',status:'complete',n:4}],deepProgress:{at:T(-MIN)},deepPortrait:[{cls:'present',n:1}],...over};
  const kind=text=>Object.entries(Status.QUERIES).find(([,v])=>v===text)?.[0];
  return {prepare:text=>({bind:()=>({first:async()=>{const v=g[kind(text)];return Array.isArray(v)?v[0]:v;},all:async()=>{const v=g[kind(text)];return typeof v==='function'?v():{results:v};}})})};};
 const run=(over,deep=true)=>Status.readPersonEnrichmentStatus(std(over),{now:NOW,sharedLane:lane(),deep});
 let r=await run({});assert.deepEqual([r.state,r.bounds.deep,r.names.complete],['active',true,4]);
 r=await run({deepPortrait:()=>({})});assert.deepEqual([r.portraits.presentPersons,r.portraits.absentPersons,r.bounds.deep],[null,null,false]);
 r=await run({deepPortrait:[{cls:'present',n:null}]});assert.deepEqual([r.portraits.presentPersons,r.bounds.deep],[null,false]);
 r=await run({deepStatus:[{part:'name',status:'complete',n:'abc'}]});assert.deepEqual([r.names.complete,r.names.gaps,r.bounds.deep,r.bounds.failingLowerBound],[null,null,false,true]);
 r=await run({deepStatus:()=>({})});assert.deepEqual([r.names.complete,r.names.gaps],[null,null]);
 r=await run({backlog:()=>({})});assert.deepEqual([r.state,r.names.backlog],['unknown',null]);
 r=await run({backlog:[{part:'name',n:null,f:null}]});assert.deepEqual([r.state,r.names.backlog],['unknown',null]);
 r=await run({signals:{n:'x',oldest:null}},false);assert.equal(r.inbox.pending,null);
 r=await run({scope:{activated:null,enabled:null,bootstrap_state:null}},false);assert.equal(r.state,'unknown');
 r=await run({deepProgress:{at:'garbage'}});assert.equal(r.reasonCode,'progress_unread');
 r=await run({signals:{n:0,oldest:'garbage'}},false);assert.equal(r.inbox.oldestAt,null);}
// work with no progress evidence is bounded by the oldest evidence of waiting
{const OLD=T(-300*24*H);
 const sig=(over={})=>{const f=base();f.head.dueNow=false;f.backlog={total:0,capped:false,name:{backlog:0,failing:0},portrait:{backlog:0,failing:0}};f.signals={pending:3,oldestAt:OLD,capped:false,read:'ok'};f.lastProgressAt=null;f.progress={read:'ok',at:null};return Object.assign(f,over);};
 assert.deepEqual(Status.classify(sig()),{state:'stuck',reasonCode:'no_person_progress'});
 assert.deepEqual(Status.classify(sig({progress:{read:'unread',at:null}})),{state:'unknown',reasonCode:'progress_unread'});
 assert.deepEqual(Status.classify(sig({signals:{pending:3,oldestAt:T(-MIN),capped:false,read:'ok'}})),{state:'active',reasonCode:'work_pending'});
 const boot=(updatedAt,over={})=>{const f=sig({signals:{pending:0,oldestAt:null,capped:false,read:'ok'},...over});f.scope={...f.scope,bootstrapState:'running',updatedAt};return f;};
 assert.deepEqual(Status.classify(boot(OLD)),{state:'stuck',reasonCode:'no_person_progress'});
 assert.deepEqual(Status.classify(boot(T(-MIN))),{state:'bootstrapping',reasonCode:'work_pending'});
 assert.deepEqual(Status.classify(boot(null)),{state:'bootstrapping',reasonCode:'work_pending'},'no timestamp: the documented remaining gap');
 // the tick success clock is preferred over row activity
 const tk=(tick,over={})=>({...base(),head:{dueNow:true,oldestDueAt:T(-9*H),nextRetryAt:null},lastProgressAt:T(-8*H),progress:{read:'ok',at:T(-8*H)},tickProgressAt:tick,...over});
 assert.equal(Status.classify(tk(T(-MIN))).state,'active');
 assert.equal(Status.classify(tk(T(-3*H))).state,'stale');
 assert.equal(Status.classify(tk(T(-8*H))).state,'stuck');
 assert.equal(Status.classify(tk('garbage')).reasonCode,'progress_unread');
 assert.equal(Status.classify(tk(T(60000))).reasonCode,'progress_future');
 assert.equal(Status.classify(tk(T(3000))).state,'active','small skew tolerated');
 assert.equal(Status.classify({...base(),lastProgressAt:T(3000),progress:{read:'ok',at:T(3000)}}).state,'active');
 assert.equal(Status.classify(tk(T(-MIN),{progress:{read:'failed',at:null},lastProgressAt:null})).state,'active','a valid tick clock needs no row progress');}
// a quiet Person lane that just received work is not stuck
{const quiet=(over={})=>({...base(),lastProgressAt:T(-48*H),progress:{read:'ok',at:T(-48*H)},tickProgressAt:T(-48*H),...over});
 const fresh=quiet();fresh.head.oldestDueAt=T(-MIN);assert.deepEqual(Status.classify(fresh),{state:'active',reasonCode:'work_pending'});
 const sigOnly=quiet();sigOnly.head={dueNow:false,oldestDueAt:null,nextRetryAt:null};sigOnly.backlog={total:0,capped:false,name:{backlog:0,failing:0},portrait:{backlog:0,failing:0}};sigOnly.signals={pending:1,oldestAt:T(-MIN),capped:false,read:'ok'};
 assert.deepEqual(Status.classify(sigOnly),{state:'active',reasonCode:'work_pending'});
 const oldWork=quiet();oldWork.head.oldestDueAt=T(-8*H);assert.deepEqual(Status.classify(oldWork),{state:'stuck',reasonCode:'no_person_progress'});
 const oldWaitFreshTick=quiet({tickProgressAt:T(-MIN)});oldWaitFreshTick.head.oldestDueAt=T(-8*H);assert.equal(Status.classify(oldWaitFreshTick).state,'active');
 const staleBoth=quiet({tickProgressAt:T(-3*H)});staleBoth.head.oldestDueAt=T(-3*H);assert.equal(Status.classify(staleBoth).state,'stale');
 // retry churn: rows keep updating but the success clock and the work are old -> stuck (the success clock wins by design)
 const churn=quiet({lastProgressAt:T(-MIN),progress:{read:'ok',at:T(-MIN)}});churn.head.oldestDueAt=T(-8*H);assert.equal(Status.classify(churn).state,'stuck');
 // no waiting evidence at all never claims stuck/stale
 const none=quiet();none.head.oldestDueAt=null;assert.equal(Status.classify(none).state,'active');}
// the non-atomic backlog/head reads are repeated once on a contradiction
{let calls=0;const g={scope:{activated:1,enabled:1,bootstrap_state:'done',bootstrap_cursor:null,updated_at:T(-H)},head:{due_since:T(-MIN),retry_at:null},signals:{n:0,oldest:null}};
 const kind=t=>Object.entries(Status.QUERIES).find(([,v])=>v===t)?.[0];
 const env={prepare:t=>({bind:()=>({first:async()=>g[kind(t)],all:async()=>({results:kind(t)==='backlog'?(++calls===1?[]:[{part:'name',n:2,f:0}]):[]})})})};
 const r=await Status.readPersonEnrichmentStatus(env,{now:NOW,sharedLane:lane()});assert.deepEqual([r.state,r.names.backlog,calls],['active',2,2]);}
// inbox.oldestAt is only ever strict ISO or null
for(const bad of ['garbage',5,{},'2026-12-21'])assert.equal(Status.present({...base(),signals:{pending:1,oldestAt:bad,capped:false}}).inbox.oldestAt,null);
// the caller's `now` is the cron tick, the facts are read ~28 s later while the executor keeps writing: a tick written in between is not "future" (production monitor incident, 2026-12-26)
{const file=world({rows:due(4)});const late=(tickProgressAt,clock=()=>Date.parse(T(28000)))=>read(file,{sharedLane:lane(),tickProgressAt,clock});
 assert.deepEqual((({state,reasonCode})=>[state,reasonCode])(await late(T(20000))),['active','progressing']);
 assert.equal((await late(T(32000))).state,'active','the skew applies to the read time');
 assert.equal((await late(T(34000))).reasonCode,'progress_future','a genuinely future instant stays refused');
 assert.equal((await late(T(20000),()=>Date.parse(T(-H)))).reasonCode,'progress_future','a clock behind `now` never widens or narrows the gate');}
// bad `now` into the reader: never throws, reads nothing, unknown
for(const bad of [undefined,'garbage',NaN,{},null+'x'])assert.deepEqual((({state,reasonCode,readable})=>({state,reasonCode,readable}))(await Status.readPersonEnrichmentStatus({DB:d1Standin(world())},{now:bad,sharedLane:lane()})),{state:'unknown',reasonCode:'now_unreadable',readable:false});
// each sub-read failing in turn
{const failOn=(re,opts={})=>{const file=world({rows:[...due(4),{person:3,part:'name',source:'ai',status:'complete'}]});return Status.readPersonEnrichmentStatus({DB:d1Standin(file,{onQuery:async t=>{if(re.test(t))throw new Error('D1_ERROR: boom');}})},{now:NOW,sharedLane:lane(),deep:true,...opts});};
 const okS=await read(world({rows:[...due(4),{person:3,part:'name',source:'ai',status:'complete'}]}),{sharedLane:lane(),deep:true});
 assert.equal(okS.state,'active');assert.equal(okS.bounds.deep,true);
 for(const [label,re] of [['scope',/FROM catalog_enrichment_scope/],['backlog',/GROUP BY part\b/],['head',/ORDER BY COALESCE\(retry_at/],['signals',/FROM enrichment_signal/]]){
  const r=await failOn(re);if(label==='signals'){assert.equal(r.inbox.pending,null);assert.equal(r.state,'active','known work is still judged');}else assert.equal(r.state,'unknown',label);if(label!=='signals')assert.ok(![r.names.backlog,r.portraits.backlog,r.names.failing].includes(0),label+': no fake zero');}
 let r=await failOn(/GROUP BY part,status/);assert.equal(r.bounds.deep,false);assert.equal(r.bounds.failingLowerBound,true);assert.equal(r.names.complete,null);assert.equal(r.names.gaps,null);
 r=await failOn(/MAX\(updated_at\)/);assert.deepEqual([r.state,r.reasonCode,r.bounds.deep,r.lastProgressAt],['unknown','progress_unread',false,null]);
 r=await failOn(/person_portrait_source/);assert.equal(r.bounds.deep,false);assert.equal(r.portraits.presentPersons,null);assert.equal(r.state,'active');
}
// a stored instant that is garbage is refused, not read as a backoff
{const f=world({rows:due(2)});exec(f,"PRAGMA ignore_check_constraints=ON;UPDATE person_enrichment_state SET retry_at='garbage-instant-garbage1' WHERE part<>'person';");
 s=await read(f,{sharedLane:lane()});assert.notEqual(s.state,'failing');assert.equal(s.state,'unknown');}
// the inbox cap is exposed
assert.equal((await read(world(),{sharedLane:lane()})).inbox.capped,false);
for(const st of Status.STATES)assert.equal(typeof st,'string');
console.log('person-enrichment-status ok');
