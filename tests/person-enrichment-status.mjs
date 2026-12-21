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
const aged=ageMs=>[...due(2).map(r=>({...r,updated:T(-ageMs)})),{person:3,part:'name',source:'ai',status:'complete',updated:T(-ageMs)}];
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
// -- classify is pure and total
assert.equal(Status.classify({now:NOW,scope:{read:'ok',present:true,activated:1,enabled:1,bootstrapState:'done'},state:{read:'ok'},backlog:{total:0,name:{failing:0},portrait:{failing:0}},head:{},signals:{pending:0},shared:null}).reasonCode,'shared_lane_unreadable');
for(const st of Status.STATES)assert.equal(typeof st,'string');
console.log('person-enrichment-status ok');
