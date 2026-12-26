// AIR-981 (U3): the Monitor's Person Enrichment stream. The real path on the real migrated schema: `readMonitorFacts` (shared lane + the bounded `personProgressAt` tick read) -> the shared `readPersonEnrichmentStatus`
// -> the pure `evaluatePersonEnrichment` / `evaluateAll`. Covered: the documented verdict table (not_activated default, disabled, paused, waiting_film by lease and by hold, idle, active with tick progress, stale, stuck, failing,
// unknown on a read failure), no alert from a normal lease or idle, the shared Film progress, unchanged Film verdicts, and zero writes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as P from '../src/domain/monitor-policy.js';
import {dailyDue} from '../src/domain/orchestration-policy.js';
import {readMonitorFacts,readPersonProgressAt,PERSON_PROGRESS_SQL} from '../src/catalog-enrichment-store.js';
import * as Status from '../src/person-enrichment-status.js';

const MIN=60000,H=3600000;
const NOW_MS=Date.parse('2026-12-21T12:00:00.000Z'),NOW='2026-12-21T12:00:00.000Z';
const T=ms=>new Date(NOW_MS+ms).toISOString();
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const base=migrated();
let copies=0;
// a world: Film control (active|paused|inactive), optional person scope, Person rows, ticks, an optional live lease
const world=({control='active',scope='on',bootstrap='done',persons=[],ticks=[],lease=null}={})=>{
 const file=base.replace(/\.sqlite$/,'-pm'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 exec(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T(-30*H)}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;${control==='active'?'':`UPDATE catalog_enrichment_control SET state='${control}',generation=2,revision=3;`}`);
 for(let i=1;i<=3;i++)exec(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${i}','tmdb_actor/${i}',1,'${T(-H)}');`);
 if(scope!=='none')exec(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,bootstrap_state,revision,updated_at) VALUES ('person',${scope==='notactivated'?0:1},${scope==='on'?1:0},'${bootstrap}',1,'${T(-H)}');`);
 for(const [i,r] of persons.entries()){const {part='name',source='tmdb',status='due',failures=0,retry=null,due=T(-2*MIN),updated=T(-MIN)}=r;
  exec(file,`INSERT INTO person_enrichment_state (person_id,part,source,status,cohort,failures,retry_at,due_since,updated_at) VALUES ('person:tmdb_actor/${1+i%3}','${part}','${source}','${status}','history',${failures},${retry?`'${retry}'`:'NULL'},'${due}','${updated}');`);}
 for(const [i,t] of ticks.entries())exec(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json) VALUES ('t${i}','${t.at}','${t.at}','${t.state||'finished'}','${t.counts}');`);
 if(lease)exec(file,`INSERT INTO projection_run (projection,lease_id,lease_until) VALUES ('catalog_enrichment','L','${lease}')`);
 return file;
};
const due=(n,age=2*MIN)=>Array.from({length:n},(_,i)=>({part:i%2?'portrait':'name',source:i%2?'wikidata':'tmdb',due:T(-age)}));
const tick=(at,progress)=>({at,counts:JSON.stringify({units:1,...(progress?{personProgressAt:progress}:{})})});
// the Monitor's own wiring (src/monitor.js `personEnrichmentFacts`): the catalog facts are the lane, `personProgressAt` the tick clock, shallow only
const judge=async(env,{now=NOW_MS}={})=>{
 const catalog=await readMonitorFacts(env,{now});
 const person=await Status.readPersonEnrichmentStatus(env,{now,sharedLane:catalog,tickProgressAt:typeof catalog.personProgressAt==='string'?catalog.personProgressAt:null,tickClosedAt:catalog.personClosedAt??null});
 return {catalog,person,verdict:P.evaluatePersonEnrichment(person,now,catalog)};
};
const run=async(opts,hooks={})=>{const file=world(opts);const statements=[];const env={DB:d1Standin(file,{onQuery:async text=>{statements.push(text);hooks.onQuery?.(text);}})};return {file,statements,...await judge(env)};};
const keys=v=>v.issues.map(i=>i.key);

// -- not_activated (production default: no person scope) and disabled: never an alert
let r=await run({scope:'none'});
assert.deepEqual([r.person.state,r.verdict.state,r.verdict.facts.status,keys(r.verdict)],['not_activated','waiting','not_activated',[]]);
r=await run({scope:'notactivated'});assert.deepEqual([r.verdict.state,keys(r.verdict)],['waiting',[]]);
r=await run({scope:'off',persons:due(3)});assert.deepEqual([r.person.state,r.verdict.state,r.verdict.facts.status,keys(r.verdict)],['disabled','waiting','disabled',[]]);
// -- idle: healthy, no alert, even with an old tick
r=await run({ticks:[tick(T(-9*H),null)]});assert.deepEqual([r.person.state,r.verdict.state,keys(r.verdict)],['idle','healthy',[]],'idle never alerts');
// -- paused: the owner's choice, delayed, whatever is due
r=await run({control:'paused',persons:due(4,9*H)});assert.deepEqual([r.person.state,r.verdict.state,keys(r.verdict)],['paused','delayed',[]]);
// -- waiting_film: a LIVE lease (and an old backlog) is an honest wait, never an alert
r=await run({persons:due(4,9*H),lease:T(4*MIN),ticks:[tick(T(-9*H),T(-9*H))]});
assert.deepEqual([r.person.state,r.person.reasonCode,r.verdict.state,keys(r.verdict)],['waiting_film','lease_held','waiting',[]],'a live lease alone is no alert');
// the Film hold is part of the shared lane contract (`filmHold`); the Monitor reader does not produce one today, so it is proven through the same model with the catalog facts as the lane
{const file=world({persons:due(2,9*H)});const catalog=await readMonitorFacts({DB:d1Standin(file)},{now:NOW_MS});
 const person=await Status.readPersonEnrichmentStatus({DB:d1Standin(file)},{now:NOW_MS,sharedLane:{...catalog,filmHold:{until:T(5*MIN)}},tickProgressAt:T(-9*H)});
 const v=P.evaluatePersonEnrichment(person,NOW_MS);assert.deepEqual([person.reasonCode,v.state,keys(v)],['film_hold','waiting',[]]);}
// -- active: due work with recent Person tick progress, free lease
r=await run({persons:due(4),ticks:[tick(T(-10*MIN),T(-10*MIN))]});
assert.deepEqual([r.person.state,r.person.reasonCode,r.verdict.state,keys(r.verdict),r.catalog.personProgressAt],['active','progressing','healthy',[],T(-10*MIN)]);
// the newest of several ticks wins; a malformed value is skipped, never progress
r=await run({persons:due(2),ticks:[tick(T(-3*H),T(-3*H)),tick(T(-20*MIN),T(-15*MIN)),{at:T(-10*MIN),counts:'{"personProgressAt":"yesterday"}'},{at:T(-5*MIN),counts:'{"personProgressAt":123}'}]});
assert.equal(r.catalog.personProgressAt,T(-15*MIN));assert.equal(r.verdict.state,'healthy');
// AIR-1193: the drain records progress after the Monitor captured its nominal `now`; with the read time it is progress, without it (or past it) still the future
{const file=world({persons:due(2),ticks:[tick(T(40000),T(40000))]});const env={DB:d1Standin(file)};const catalog=await readMonitorFacts(env,{now:NOW_MS});
 const read=readAt=>Status.readPersonEnrichmentStatus(env,{now:NOW_MS,readAt,sharedLane:catalog,tickProgressAt:catalog.personProgressAt});
 assert.equal((await read(NOW_MS+MIN)).state,'active');assert.equal((await read(null)).reasonCode,'progress_future');assert.equal((await read(NOW_MS+1000)).reasonCode,'progress_future');
 assert.match(fs.readFileSync('src/monitor.js','utf8'),/readPersonEnrichmentStatus\(env,\{now,readAt:Date\.now\(\),/);}
// an open bootstrap is `bootstrapping`, healthy
r=await run({bootstrap:'running',persons:due(2),ticks:[tick(T(-10*MIN),T(-10*MIN))]});assert.deepEqual([r.person.state,r.verdict.state,keys(r.verdict)],['bootstrapping','healthy',[]]);
// -- stale: a visible warning (delayed), not an alert
r=await run({persons:due(2,3*H),ticks:[tick(T(-3*H),T(-3*H))]});assert.deepEqual([r.person.state,r.verdict.state,r.verdict.facts.status,keys(r.verdict)],['stale','delayed','stale',[]]);
// -- stuck: due work, free lease, no Person progress for 6 h+ -> ordinary alert issue, typed
r=await run({persons:due(2,9*H),ticks:[tick(T(-7*H),T(-7*H))]});
assert.deepEqual([r.person.state,r.verdict.state,keys(r.verdict)],['stuck','degraded',['person_enrichment_stuck']]);
assert.equal(r.verdict.issues[0].metrics.reason,'no_person_progress');assert.ok(!r.verdict.issues[0].critical,'ordinary: confirmed on the second snapshot');
// no Person tick clock at all and old work: progress was NOT proven absent by a deep read -> unknown, never a false stuck
r=await run({persons:due(2,9*H)});assert.deepEqual([r.person.state,r.person.reasonCode,r.verdict.state],['unknown','progress_unread','degraded']);
assert.deepEqual(keys(r.verdict),['person_enrichment_unreadable'],'unknown is visible and not green');assert.equal(r.verdict.issues[0].metrics.reason,'progress_unread');
// -- failing: all remaining work backed off after failures. It alerts only with 10+ failing rows and no progress for 6 h; otherwise visible (delayed), no alert (ADR 0211 Addendum 1)
{const failingRows=n=>['name','portrait'].flatMap(part=>['tmdb','wikidata'].flatMap(source=>[0,1,2].map(()=>({part,source,status:'due',failures:1,retry:T(10*MIN)})))).slice(0,n);
 for(const ago of [10*MIN,2*H,6*H-MIN]){r=await run({persons:failingRows(12),ticks:[tick(T(-ago),T(-ago))]});assert.deepEqual([r.person.state,r.verdict.state,r.verdict.facts.status,keys(r.verdict)],['failing','delayed','failing',[]],'progress '+ago/MIN+' min ago');}
 for(const ticks of [[tick(T(-7*H),T(-7*H))],[]])for(const [n,state,expected] of [[1,'delayed',[]],[9,'delayed',[]],[10,'degraded',['person_enrichment_failing']],[12,'degraded',['person_enrichment_failing']]]){
  r=await run({persons:failingRows(n),ticks});assert.deepEqual([r.person.state,r.verdict.state,keys(r.verdict)],['failing',state,expected],n+' failing rows');
  if(expected.length)assert.equal(r.verdict.issues[0].metrics.nameFailing+r.verdict.issues[0].metrics.portraitFailing,n);}
 // one failed item beside due work, 45 minutes between runs: the shape of a quiet night
 r=await run({persons:[...due(3,9*H),{part:'portrait',status:'due',failures:1,retry:T(10*MIN)}],ticks:[tick(T(-45*MIN),T(-45*MIN))]});assert.deepEqual([r.person.state,keys(r.verdict)],['failing',[]]);
 // the production wiring: `evaluateAll` hands the catalog read's clock to the Person verdict
 r=await run({persons:failingRows(12),ticks:[tick(T(-45*MIN),T(-45*MIN))]});
 const all=(x,clock)=>P.evaluateAll({epg:{error:true},discovery:{error:true},ratings:{error:true},predictions:{error:true},catalogEnrichment:{...x.catalog,personProgressAt:clock},personEnrichment:x.person},null,NOW_MS,{dailyDue}).streams.find(s=>s.stream==='person_enrichment');
 assert.deepEqual(keys(all(r,T(-45*MIN))),[]);for(const clock of [T(-7*H),null,undefined])assert.deepEqual(keys(all(r,clock)),['person_enrichment_failing'],'no progress in 6 h');}
// -- keyless Persons are closed without asking a source: the lane runs, whatever fails beside it (a dead source alone is no stop); the settled clock stays its own fact
{const t=(ago,over)=>({at:T(-ago),counts:JSON.stringify({units:1,personFailed:0,personDeferred:0,...over})});
 const closures=Array.from({length:8},(_,i)=>t(i*H+5*MIN,{personClosedAt:T(-i*H-5*MIN)}));
 r=await run({persons:due(2,9*H),ticks:closures});assert.deepEqual([r.catalog.personProgressAt,r.catalog.personClosedAt,r.person.state,r.verdict.state,keys(r.verdict)],[null,T(-5*MIN),'active','healthy',[]],'eight hours of closures only');
 r=await run({persons:due(2,9*H),ticks:[...closures,t(2*H+MIN,{personFailed:50,personDeferred:50})]});assert.deepEqual(keys(r.verdict),[],'failures beside closures');
 r=await run({persons:due(2,9*H),ticks:[t(5*MIN,{personClosedAt:T(-5*MIN)}),t(7*H,{personProgressAt:T(-7*H)})]});assert.deepEqual([r.catalog.personProgressAt,r.person.state,keys(r.verdict)],[T(-7*H),'active',[]]);
 // the closures ended long ago too: the lane is stopped
 r=await run({persons:due(2,9*H),ticks:[t(7*H,{personClosedAt:T(-7*H)})]});assert.deepEqual(keys(r.verdict),['person_enrichment_stuck']);
 r=await run({persons:due(2,9*H),ticks:[t(5*MIN,{personClosedAt:'yesterday'})]});assert.deepEqual([r.catalog.personClosedAt,keys(r.verdict)],[null,['person_enrichment_unreadable']],'a malformed closure is no sign of life');}
// -- the whole remaining backlog is a few failing rows whose retry is due: particular items, no alert; ten of them, or any other due work beside them, still alert
{const failed=n=>['name','portrait'].flatMap(part=>['tmdb','wikidata'].flatMap(source=>[0,1,2].map(()=>({part,source,status:'due',failures:4,retry:T(-MIN),due:T(-9*H)})))).slice(0,n);
 for(const [ticks,key] of [[[],'person_enrichment_unreadable'],[[tick(T(-7*H),T(-7*H))],'person_enrichment_stuck']]){
  for(const [n,expected] of [[1,[]],[9,[]],[10,[key]]]){r=await run({persons:failed(n),ticks});assert.deepEqual([r.verdict.state,keys(r.verdict)],[expected.length?'degraded':'delayed',expected],n+' failing rows left');}
  // an untried AI row waits for the failing lookup of its Person; more AI rows than failing ones cannot all be waiting
  r=await run({persons:[...failed(1),{part:'name',source:'ai',due:T(-9*H)}],ticks});assert.deepEqual(keys(r.verdict),[],'one failing row and its AI row');
  r=await run({persons:[...failed(1),{part:'name',source:'ai',due:T(-9*H)},{part:'name',source:'ai',due:T(-9*H)}],ticks});assert.deepEqual(keys(r.verdict),[key]);
  r=await run({persons:[...failed(3),{part:'portrait',source:'wikidata',due:T(-9*H)}],ticks});assert.deepEqual(keys(r.verdict),[key],'other due work is not done either');}}
// backed off without failures is idle, not failing
r=await run({persons:[{status:'due',retry:T(20*MIN)}]});assert.deepEqual([r.person.state,keys(r.verdict)],['idle',[]]);
// -- unknown on a read failure: typed, visible, alerts like every unreadable stream (two snapshots); never zero
{const file=world({persons:due(2)});const env={DB:d1Standin(file,{onQuery:async t=>{if(/person_enrichment_state/.test(t))throw new Error('D1_ERROR: boom');}})};
 const v=(await judge(env));assert.deepEqual([v.person.state,v.person.reasonCode,v.verdict.state,keys(v.verdict),v.person.names.backlog],['unknown','state_unreadable','degraded',['person_enrichment_unreadable'],null]);
 const first=P.planAlerts(v.verdict.issues,null,NOW_MS);assert.equal(first.sends.length,0,'a transient unreadable read does not alert on the first snapshot');
 assert.equal(P.planAlerts(v.verdict.issues,first.state,NOW_MS+H).sends.length,1,'a persistent one alerts on the second');}
// a pre-0065 schema is neutral (like the Film stream's missing schema); a failed LANE read is visible (delayed) but not a second alert
{const old=P.evaluatePersonEnrichment({state:'unknown',reasonCode:'schema_missing',readable:false},NOW_MS);assert.deepEqual([old.state,keys(old)],['waiting',[]]);
 const lane=P.evaluatePersonEnrichment({state:'unknown',reasonCode:'shared_lane_unreadable',readable:false},NOW_MS);assert.deepEqual([lane.state,keys(lane)],['delayed',[]]);
 assert.deepEqual(keys(P.evaluatePersonEnrichment(null,NOW_MS)),['person_enrichment_unreadable']);assert.deepEqual(keys(P.evaluatePersonEnrichment({error:true},NOW_MS)),['person_enrichment_unreadable']);
 assert.deepEqual(keys(P.evaluatePersonEnrichment({state:'bogus'},NOW_MS)),['person_enrichment_unreadable'],'an unmapped state is unreadable, never green');}
// a failed tick read is unknown progress, never "no progress": the facts carry `undefined` and the model reads it as unread
{const file=world({persons:due(2,9*H)});const env={DB:d1Standin(file,{onQuery:async t=>{if(/FROM catalog_enrichment_tick WHERE started_at/.test(t))throw new Error('D1_ERROR: boom');}})};
 const catalog=await readMonitorFacts(env,{now:NOW_MS});assert.equal(catalog.personProgressAt,undefined);
 const v=await judge(env);assert.notEqual(v.person.state,'stuck');}

// -- shared Film progress: the Film tick's own clock is untouched, and a Film-only tick never counts as Person progress
r=await run({persons:due(2,9*H),ticks:[tick(T(-10*MIN),null)]});
assert.equal(r.catalog.progressAt,T(-10*MIN),'the Film progress clock is the same shared read');assert.equal(r.catalog.personProgressAt,null);
assert.notEqual(r.person.state,'active','Film units are not Person progress');

// -- the stream joins evaluateAll only when supplied; a Person alert never changes a Film verdict
{const film=await readMonitorFacts({DB:d1Standin(world({persons:due(2)}))},{now:NOW_MS});
 const {personProgressAt,...filmOnly}=film;
 assert.deepEqual(P.evaluateCatalogEnrichment(film,NOW_MS),P.evaluateCatalogEnrichment(filmOnly,NOW_MS),'golden: the Film verdict is byte-identical with and without the Person clock');
 const common={epg:{authority:'d1',publishedRunId:'r',publishedAt:T(-H),runError:false,resourceLimit:false,stage:'complete'},discovery:{error:true},ratings:{error:true},predictions:{error:true},catalogEnrichment:film};
 const without=P.evaluateAll(common,null,NOW_MS,{dailyDue});assert.ok(!without.streams.some(s=>s.stream==='person_enrichment'),'absent facts add no stream');
 const stuck=(await run({persons:due(2,9*H),ticks:[tick(T(-7*H),T(-7*H))]})).person;
 const withPerson=P.evaluateAll({...common,personEnrichment:stuck},null,NOW_MS,{dailyDue});
 assert.deepEqual(withPerson.streams.find(s=>s.stream==='catalog_enrichment'),without.streams.find(s=>s.stream==='catalog_enrichment'),'Film stream unchanged');
 assert.ok(withPerson.issues.some(i=>i.key==='person_enrichment_stuck'));
 const quiet=P.evaluateAll({...common,personEnrichment:(await run({scope:'none'})).person},null,NOW_MS,{dailyDue});
 assert.deepEqual(quiet.issues.map(i=>i.key),without.issues.map(i=>i.key),'the production default adds no issue');}

// -- zero writes: every statement of the Monitor path is a SELECT, no table changes, shallow only (no deep scans)
{const file=world({persons:due(4),ticks:[tick(T(-10*MIN),T(-10*MIN))]});const seen=[];
 const env={DB:d1Standin(file,{onQuery:async t=>{seen.push(t);}})};
 const tables="SELECT (SELECT COUNT(*) FROM person_enrichment_state)||'/'||(SELECT COUNT(*) FROM catalog_enrichment_tick)||'/'||(SELECT COUNT(*) FROM projection_run)||'/'||(SELECT COUNT(*) FROM catalog_enrichment_scope)||'/'||(SELECT COUNT(*) FROM enrichment_signal) AS n";
 const before=rows(file,tables)[0].n;await judge(env);
 assert.equal(rows(file,tables)[0].n,before,'the Monitor path writes nothing');
 assert.ok(seen.length>0&&seen.every(t=>/^\s*(SELECT|WITH)\b/i.test(t)),'every statement is read-only');
 assert.ok(!seen.some(t=>/GROUP BY part,status|MAX\(updated_at\)|person_portrait_source/.test(t)),'shallow only: no unindexed deep scan');
 assert.ok(seen.filter(t=>/FROM catalog_enrichment_tick WHERE started_at/.test(t)).every(t=>/LIMIT 500/.test(t)&&/started_at>=/.test(t)),'the tick read is bounded');}
// -- the success clock is a TIME window (8 h), not a tick count: a success 3 h ago stays visible after hundreds of Film-only ticks
{r=await run({persons:due(2,8*H),ticks:[tick(T(-3*H),T(-3*H)),...Array.from({length:120},(_,i)=>tick(T(-2*H+i*MIN),null))]});
 assert.equal(r.catalog.personProgressAt,T(-3*H));
 assert.deepEqual([r.person.state,keys(r.verdict)],['stale',[]],'success 3h ago behind >48 Film-only ticks, work 8h old: no alert');}
r=await run({persons:due(2,8*H),ticks:[tick(T(-7*H),T(-7*H))]});assert.deepEqual([r.person.state,keys(r.verdict)],['stuck',['person_enrichment_stuck']],'success 7h ago, work 8h old: stuck');
// a success older than the window is outside it: null clock, old work => progress_unread (documented: the window covers the 6 h stuck threshold plus a margin)
r=await run({persons:due(2,9*H),ticks:[tick(T(-9*H),T(-9*H))]});assert.equal(r.catalog.personProgressAt,null);assert.deepEqual([r.person.reasonCode,keys(r.verdict)],['progress_unread',['person_enrichment_unreadable']]);
// a tick left in `started` is excluded (no counts are written until the terminal transition)
r=await run({persons:due(2,9*H),ticks:[{...tick(T(-10*MIN),T(-10*MIN)),state:'started'}]});assert.equal(r.catalog.personProgressAt,null);
// the helper is reusable on its own and its plan is the bounded index range
{const file=world({ticks:[tick(T(-2*H),T(-2*H))]});assert.equal(await readPersonProgressAt({DB:d1Standin(file)},{now:NOW_MS}),T(-2*H));
 const plan=(await d1Standin(file).prepare("EXPLAIN QUERY PLAN "+PERSON_PROGRESS_SQL).bind(T(-8*H)).all()).results.map(x=>x.detail).join(' ');
 assert.match(plan,/catalog_enrichment_tick_recent/);assert.match(plan,/started_at>\?/);}
console.log('person enrichment monitor: ok');
