// AIR-981 (U2). «Обогащение персон» in the status footer: the `person_enrichment` source of GET /api/enrichment/footer/status over the real Worker, the real
// shared Person status model (src/person-enrichment-status.js), the real CatalogEnrichmentStore input reader and the REAL migrated D1 schema (no Cloudflare, no network).
// It proves: every model state maps to the documented footer state/code (production default `not_activated` is a calm `off`, never attention); a failed read is typed
// unknown, never healthy and never 0; names and portraits are separate and a null is «нет данных»; a shared Film lease or hold is an honest wait; the footer feeds the model
// the newest `personProgressAt` of the recent ticks (so stale/stuck are judgeable without a deep read); the GET is zero-write and runs SELECTs only, never the deep scans;
// and the compact aggregate and the detailed row (programme page and admin pages) read the same payload the same way.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped,scopedImports} from '../scripts/bundle-scope.mjs';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,plain} from './ratings-harness.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Model from '../src/person-enrichment-status.js';
import {drain} from '../src/catalog-enrichment-drain.js';
import {writeRecordEvidence} from '../src/canonical-person-store.js';

import {workerBundle} from './worker-bundle.mjs';
const H=3600000,MIN=60000,T0=Date.parse('2026-12-21T12:00:00.000Z'),iso=ms=>new Date(ms).toISOString(),T=ms=>iso(T0+ms);
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const base=migrated();
let copies=0;
// A real-schema world. `control`: 'none' | 'active' | 'paused'. `ticks`: [{ageMs,person?:iso|false}] (finished ticks; `person` is the personProgressAt carried in counts_json).
function world({scope='on',bootstrap='done',control='active',lease=null,rows=[],persons=4,signals=0,ticks=[]}={}){
 const file=base.replace(/\.sqlite$/,'-fp'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 for(let i=1;i<=persons;i++)exec(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${i}','tmdb_actor/${i}',1,'${T(-H)}');`);
 if(control!=='none'){
  exec(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T(-24*H)}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;`);
  if(control==='paused')exec(file,"UPDATE catalog_enrichment_control SET state='paused',generation=2,revision=3;");
 }
 if(scope!=='none')exec(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,bootstrap_state,revision,updated_at) VALUES ('person',${scope==='notactivated'?0:1},${scope==='on'?1:0},'${bootstrap}',1,'${T(-H)}');`);
 for(const [i,r] of rows.entries()){const {person=1+i%persons,part='name',source='tmdb',status='due',failures=0,retry=null,due=T(-2*MIN),updated=T(-MIN)}=r;
  exec(file,`INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,cohort,failures,retry_at,due_since,updated_at) VALUES ('person:tmdb_actor/${person}','${part}','${source}','${status}','history',${failures},${retry?`'${retry}'`:'NULL'},'${due}','${updated}');`);}
 for(let i=0;i<signals;i++)exec(file,`INSERT OR IGNORE INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_changed','person:tmdb_actor/${i+1}','','',1,'pending','${T(-MIN)}');`);
 if(lease)exec(file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-1','${lease}','${T(-MIN)}');`);
 for(const [i,t] of ticks.entries()){
  const started=T(-t.ageMs),counts=JSON.stringify(t.person===undefined||t.person===false?{units:1,...(t.closed?{personClosedAt:t.closed}:{})}:{units:1,personAttempted:1,personCommitted:1,personNamesWritten:1,personPortraitsWritten:0,personFailed:0,personDeferred:0,personProgressAt:t.person,...(t.closed?{personClosedAt:t.closed}:{})});
  exec(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json) VALUES ('tick-${i}','${started}','${started}','finished','${counts}');`);
 }
 return file;
}
const due=(n,over={})=>Array.from({length:n},(_,i)=>({person:1+i%4,part:i<n/2?'name':'portrait',source:i%2?'tmdb':'wikidata',...over}));

function setup(file,{onQuery=null}={}){
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 const statements=[];
 vm.runInContext(scoped('src/film-person-authority.js','FilmPersonAuthority')+'\n'+scoped('src/catalog-enrichment-plan.js','CatalogEnrichmentPlan'),ctx);
 vm.runInContext(scopedImports('src/catalog-enrichment-store.js','CatalogEnrichmentStore','const {database,failed,many,one,reuseSchemaFact}=FilmPersonAuthority;\nconst {controlGuard,leaseGuard}=CatalogEnrichmentPlan;\n')+'\n'+scopedImports('src/person-enrichment-status.js','PersonEnrichmentStatus','const {database}=FilmPersonAuthority;'),ctx);
 ctx.fetch=async()=>new Response('',{status:200});
 const env=baseEnv(bucket,{DB:file?d1Standin(file,{onQuery:async text=>{statements.push(text);if(onQuery)await onQuery(text);},onBatch:async()=>{throw new Error('the footer GET must not batch-write');}}):undefined});
 const footer=async()=>{const before=bucket.log.length;const response=await ctx.worker.fetch(new Request('https://site.example/api/enrichment/footer/status'),env);assert.equal(response.status,200);const body=plain(await response.json());
  return {body,source:body.integrations.sources.find(item=>item.id==='person_enrichment')||null,log:bucket.log.slice(before)};};
 return {footer,statements,ctx,bucket,env};
}
const SQL_WRITE=/^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA\s+\w+\s*=)/i;

// The app's footer renderers: the programme page (public/app.js) and the admin pages (public/status-footer.js).
const app=fs.readFileSync('public/app.js','utf8'),adminScript=fs.readFileSync('public/status-footer.js','utf8'),html=fs.readFileSync('public/index.html','utf8');
const ui=vm.createContext({Date,Intl,URL,Set,Map});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+app.replace(/init\(\);\s*$/,''),ui);
const render=body=>{ui.payload=body;return vm.runInContext('footerStatusText(payload)',ui);};
async function adminRender(body){
 const nodes=new Map(),node=()=>({textContent:'',hidden:false,open:false,dataset:{},classList:{remove(){},add(){}},addEventListener(){}});
 let mounted=false;
 const get=selector=>{if(!nodes.has(selector))nodes.set(selector,node());return nodes.get(selector);};
 const shell={insertAdjacentHTML(_p,markup){mounted=true;assert.match(markup,/data-integration="person_enrichment"[^>]*><dt[^>]*>Обогащение персон<\/dt><dd id="integration-person">/,'the admin footer markup has the person row');}};
 const document={visibilityState:'visible',body:{classList:{contains:name=>name==='admin-page'}},addEventListener(){},querySelector(selector){if(selector==='main.admin-shell')return shell;if(selector==='.status-footer')return mounted?{className:'status-footer'}:null;return get(selector);}};
 const ctx=vm.createContext({Date,Intl,document,setInterval(){},fetch:async()=>({ok:true,json:async()=>body})});
 vm.runInContext(adminScript,ctx);
 for(let i=0;i<10&&get('#summary-automation').textContent===''  ;i++)await new Promise(resolve=>setImmediate(resolve));
 return {person:get('#integration-person').textContent,row:get('[data-integration="person_enrichment"]'),automation:get('#summary-automation').textContent,personNode:get('#integration-person')};
}

// ---- 1. every model state, on the real schema, through the real Worker
const live=T(10*MIN);
const CASES=[
 // name,world,state,code,model state
 ['production default: the person scope row is absent',{scope:'none'},'off','person_not_activated','not_activated'],
 ['scope row present but not activated',{scope:'notactivated'},'off','person_not_activated','not_activated'],
 ['scope disabled',{scope:'off'},'off','person_disabled','disabled'],
 ['not activated and no control row at all',{scope:'none',control:'none'},'off','person_not_activated','not_activated'],
 ['idle: nothing due, bootstrap done',{ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]},'healthy','person_idle','idle'],
 ['idle behind a backoff: every remaining unit waits for retry',{rows:[{status:'due',retry:T(20*MIN)}],ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]},'waiting','person_backoff_wait','idle'],
 ['active: due work and Person progress 5 min ago (also under a live lease)',{rows:due(4),ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]},'running','person_active','active'],
 ['active between runs: due work, last progress 45 min ago',{rows:due(4),ticks:[{ageMs:45*MIN,person:T(-45*MIN)}]},'waiting','person_between_runs','active'],
 ['bootstrapping with recent progress',{bootstrap:'running',rows:due(4),ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]},'running','person_bootstrapping','bootstrapping'],
 ['waiting for the Film lease (no recent Person progress under it)',{rows:due(4),lease:live,ticks:[{ageMs:45*MIN,person:T(-45*MIN)}]},'waiting','person_waiting_film','waiting_film'],
 ['paused shared control',{control:'paused',rows:due(4),ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]},'waiting','person_paused','paused'],
 ['stale: due work for 3 h, no Person progress for 3 h',{rows:due(4,{due:T(-3*H),updated:T(-3*H)}),ticks:[{ageMs:3*H,person:T(-3*H)}]},'degraded','person_stale','stale'],
 ['stuck: due work for 8 h, no Person progress for 8 h',{rows:due(4,{due:T(-8*H),updated:T(-8*H)}),ticks:[{ageMs:8*H,person:T(-8*H)}]},'degraded','person_stuck','stuck'],
 ['failing: only backed-off units after failures',{rows:[{status:'deferred_repair',failures:3,retry:T(20*MIN)},{part:'portrait',source:'wikidata',status:'due',failures:1,retry:T(10*MIN)}],ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]},'degraded','person_failing','failing'],
 ['unknown: work waiting 9 h and no tick carries Person progress',{rows:due(4,{due:T(-9*H)}),ticks:[{ageMs:5*MIN}]},'unknown','person_progress_unread','unknown'],
 ['unknown: no tick at all and old work',{rows:due(4,{due:T(-9*H)})},'unknown','person_progress_unread','unknown'],
];
const seen=new Set();
for(const [name,spec,state,code,model] of CASES){
 const t=setup(world(spec));
 const {body,source,log}=await t.footer();
 assert.ok(source,name+': the row is present');
 assert.deepEqual([source.state,source.code,source.status],[state,code,model],name);
 assert.equal(source.role,'capability',name);
 assert.equal(log.filter(item=>item.op==='put').length,0,name+': no R2 write');
 assert.deepEqual(t.statements.filter(text=>SQL_WRITE.test(text)),[],name+': the GET runs no writing statement');
 // the compact aggregate counts exactly the states the other rows count as attention
 const attention=body.integrations.sources.filter(item=>!['healthy','off','running','waiting'].includes(item.state)).length;
 assert.equal(body.integrations.attentionCount,attention,name+': the aggregate counts the person row like every other row');
 if(state==='off')assert.equal(source.names.backlog,null,name+': an off state carries no count, not 0');
 seen.add(model);
 // compact and detailed: the same payload reads the same on the programme page and on the admin pages
 const programme=render(body),admin=await adminRender(body);
 assert.equal(admin.person,programme.integrations.person_enrichment,name+': programme page and admin footer show the same row');
 assert.equal(admin.row.hidden,false,name+': the row is shown');
 assert.equal(admin.automation,programme.integrationAggregate,name+': the compact aggregate is the same on both');
 assert.doesNotMatch(JSON.stringify(source),/person:tmdb|cursor|lease-1|tick-/,name+': no identifier leaves the footer');
}
assert.deepEqual([...seen].sort(),['active','bootstrapping','disabled','failing','idle','not_activated','paused','stale','stuck','unknown','waiting_film'],'every model state is covered');

// ---- 2. production default is calm: off, and never raises the compact aggregate
{const t=setup(world({scope:'none'}));const {body,source}=await t.footer();
 assert.equal(source.state,'off');
 const without={...body,integrations:{...body.integrations,sources:body.integrations.sources.filter(item=>item.id!=='person_enrichment')}};
 assert.equal(render(body).integrationAggregate,render(without).integrationAggregate,'adding the off person row changes nothing in the compact aggregate');
 assert.equal(render(body).integrations.person_enrichment,'выключено · не активировано');
 assert.equal(body.integrations.failedCount,without.integrations.failedCount);}

// ---- 3. names and portraits are separate; a missing count is «нет данных», never 0
{const t=setup(world({rows:[...due(3,{part:'name'}),{person:1,part:'portrait',source:'wikidata'}],ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]}));
 const {body,source}=await t.footer();
 assert.deepEqual([source.names.backlog,source.portraits.backlog,source.lowerBound],[3,1,false],'names and portraits are separate counts');
 assert.equal(source.names.complete,null,'coverage needs a deep read: unknown, not 0');assert.equal(source.portraits.present,null);
 assert.equal(source.lastSuccessAt,T(-5*MIN),'the last success is the newest Person progress of the ticks');
 const line=render(body).integrations.person_enrichment;
 assert.equal(line,'выполняется · имена: ждут 3 · портреты: ждут 1 · успех 21 дек., 12:55');}
{const t=setup(world({rows:[],ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]}));const {body,source}=await t.footer();
 assert.deepEqual([source.names.backlog,source.portraits.backlog],[0,0]);
 assert.match(render(body).integrations.person_enrichment,/^работает · работы нет · имена: очередь пуста · портреты: очередь пуста · успех /,'a known empty backlog is stated as known');}
// a failed read of the Person tables: typed unknown, the counts are null and read «нет данных»/are not shown, never 0
{const t=setup(world({rows:due(4)}),{});const f=t.env.DB;
 const dead=setup(world({rows:due(4)}),{onQuery:async text=>{if(/person_enrichment_state/.test(text))throw new Error('D1_ERROR: boom');}});
 const {body,source}=await dead.footer();
 assert.deepEqual([source.state,source.code,source.status],['unknown','person_unreadable','unknown']);
 assert.deepEqual([source.names.backlog,source.names.failing,source.portraits.backlog,source.portraits.failing],[null,null,null,null]);
 const line=render(body).integrations.person_enrichment;
 assert.equal(line,'нет данных · статус не прочитан');
 assert.doesNotMatch(line,/\b0\b|работает|очередь пуста/,'unknown is never healthy and never 0');
 assert.ok(['attention'].includes(body.integrations.aggregate)||body.integrations.attentionCount>=1,'an unreadable person row asks for attention');}
// the whole person read failing (every statement) leaves the footer alive: the row is unknown and the source is named in `degraded`
{const t=setup(world({rows:due(4)}),{onQuery:async text=>{if(/person_enrichment_state|enrichment_signal|catalog_enrichment_scope|catalog_enrichment_control|catalog_enrichment_tick/.test(text))throw new Error('D1_ERROR: boom');}});
 const {source}=await t.footer();
 assert.equal(source.state,'unknown');assert.notEqual(source.state,'healthy');}
// the lane input failing (control/tick unreadable) while the Person tables answer: the model says unknown for the lease-dependent states, never active/healthy
{const t=setup(world({rows:due(4),ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]}),{onQuery:async text=>{if(/FROM catalog_enrichment_control/.test(text))throw new Error('D1_ERROR: boom');}});
 const {source}=await t.footer();assert.equal(source.state,'unknown','an unreadable shared lane is unknown, not healthy');assert.equal(source.code,'person_unreadable');}
// absent module or no D1 binding: the row is absent (the UI hides it), not a fake source
{const t=setup(undefined);const {source}=await t.footer();assert.equal(source,null,'no D1 binding: no person row');}

// ---- 4. shared Film waiting with a Film hold (not a failure)
{const spec={rows:due(4,{due:T(-3*H),updated:T(-3*H)}),ticks:[{ageMs:3*H,person:T(-3*H)}]};
 const t=setup(world(spec));const {source}=await t.footer();assert.equal(source.state,'degraded','without a lease the same facts are stale');
 const w=setup(world({...spec,lease:live}));const waited=(await w.footer()).source;
 assert.deepEqual([waited.state,waited.code],['waiting','person_waiting_film'],'a live Film lease turns the same facts into an honest wait');
 assert.match(render((await w.footer()).body).integrations.person_enrichment,/^ожидает · ждёт очередь фильмов · имена: ждут 2 · портреты: ждут 2/);}

// ---- 5. the footer feeds the model the NEWEST personProgressAt of the recent ticks (a tick without the key and a malformed value are not progress)
{const t=setup(world({rows:due(4,{due:T(-8*H),updated:T(-8*H)}),ticks:[{ageMs:7*H,person:T(-7*H)},{ageMs:2*MIN},{ageMs:30*MIN,person:T(-20*MIN)},{ageMs:50*MIN,person:'not-a-date'}]}));
 const {source}=await t.footer();
 assert.equal(source.lastSuccessAt,T(-20*MIN),'the newest valid personProgressAt, not the newest tick');
 assert.equal(source.code,'person_active','recent progress keeps old waiting work from being called stuck');}
{// closures without a request: the lane runs, but no source answered, so no success time is shown
 const t=setup(world({rows:due(4,{due:T(-8*H),updated:T(-8*H)}),ticks:[{ageMs:2*MIN,closed:T(-MIN)},{ageMs:7*H,person:T(-7*H)}]}));const {source}=await t.footer();
 assert.deepEqual([source.code,source.lastSuccessAt],['person_active',T(-7*H)]);
 const n=setup(world({rows:due(4,{due:T(-8*H),updated:T(-8*H)}),ticks:[{ageMs:2*MIN,closed:T(-MIN)}]}));const only=(await n.footer()).source;assert.deepEqual([only.code,only.lastSuccessAt],['person_active',null]);}
{// a future progress stamp is refused by the model (unknown), never shown as a success
 const t=setup(world({rows:due(4),ticks:[{ageMs:MIN,person:T(2*H)}]}));const {source}=await t.footer();
 assert.equal(source.state,'unknown');assert.equal(source.lastSuccessAt,null);}

// success 3 h ago, then 120 Film-only ticks, old due work: a TIME window keeps the success, so the row is not unknown/progress_unread
{const ticks=[{ageMs:3*H,person:T(-3*H)},...Array.from({length:120},(_,i)=>({ageMs:(i+1)*MIN}))];
 const t=setup(world({rows:due(4,{due:T(-3*H),updated:T(-3*H)}),ticks}));const {source}=await t.footer();
 assert.equal(source.lastSuccessAt,T(-3*H));assert.notEqual(source.code,'person_progress_unread');assert.equal(source.code,'person_stale','judged from the 3 h old success');}
// a success older than the window is not evidence: unknown, never a guessed progress
{const t=setup(world({rows:due(4,{due:T(-9*H)}),ticks:[{ageMs:9*H,person:T(-9*H)}]}));const {source}=await t.footer();assert.equal(source.code,'person_progress_unread');}

// ---- 6. zero-write and bounded: SELECTs only, the shallow model reads only, never the deep scans; tick window is bounded
{const t=setup(world({rows:due(6),signals:2,ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]}));
 await t.footer();
 assert.deepEqual(t.statements.filter(text=>SQL_WRITE.test(text)),[],'no writing statement');
 for(const key of ['deepStatus','deepProgress','deepPortrait'])assert.ok(!t.statements.some(text=>text===Model.QUERIES[key]),'the footer never runs the unbounded '+key+' scan');
 const tickReads=t.statements.filter(text=>/FROM catalog_enrichment_tick/.test(text)&&/personProgressAt|counts_json/.test(text));
 assert.ok(tickReads.length>=1&&tickReads.every(text=>/ORDER BY started_at DESC LIMIT (\?|500)/.test(text)),'the Person progress read is an index-ordered, bounded window');
 const state=t.statements.filter(text=>/person_enrichment_state/.test(text));
 assert.ok(state.length>0&&state.every(text=>/^\s*SELECT/i.test(text)),'only SELECTs of the Person tables');
 assert.ok(state.some(text=>/SELECT part,COUNT\(\*\) n.*LIMIT/.test(text))&&state.some(text=>/ORDER BY COALESCE\(retry_at,''\),due_since LIMIT 1/.test(text)),'the shallow model queries are the exported ones');}
// one footer read makes one Person read (no loop, no fan-out per person)
{const t=setup(world({rows:due(40),persons:20,ticks:[{ageMs:5*MIN,person:T(-5*MIN)}]}));await t.footer();
 assert.equal(t.statements.filter(text=>/SELECT part,COUNT\(\*\) n/.test(text)).length,1);assert.equal(t.statements.filter(text=>/FROM catalog_enrichment_scope WHERE scope='person'/.test(text)).length,2,'the scope row: the short-circuit probe, then the model read');}

// ---- 7. wording samples, compact vs detailed
{const body={generatedAt:iso(T0),integrations:{aggregate:'attention',attentionCount:1,failedCount:0,sources:[
 {id:'person_enrichment',role:'capability',state:'degraded',code:'person_stale',lastSuccessAt:T(-3*H),lastFailureAt:null,status:'stale',names:{backlog:12000,failing:null,complete:null},portraits:{backlog:null,failing:0,present:null},lowerBound:true,inboxPending:3,nextRetryAt:null,oldestDueAt:T(-3*H),bootstrap:'done',progressAt:T(-3*H)}]}};
 const line=render(body).integrations.person_enrichment.replace(/[\u00a0\u202f]/g,' ');
 assert.equal(line,'требует внимания · нет подтверждённого прогресса больше 2 ч · имена: ждут не менее 12 000 · портреты: нет данных · сигналов в очереди: 3 · успех 21 дек., 10:00','nulls are «нет данных», a capped count is «не менее»');
 assert.equal(render(body).integrationAggregate,'1 требует внимания');
 assert.equal((await adminRender(body)).person.replace(/[\u00a0\u202f]/g,' '),line);}
{const make=extra=>({integrations:{aggregate:'healthy',attentionCount:0,failedCount:0,sources:[{id:'person_enrichment',role:'capability',lastSuccessAt:null,lastFailureAt:null,...extra}]}});
 const text=extra=>render(make(extra)).integrations.person_enrichment;
 assert.equal(text({state:'off',code:'person_disabled'}),'выключено · отключено в настройках');
 assert.equal(text({state:'waiting',code:'person_paused',names:{backlog:5,failing:0},portraits:{backlog:7,failing:0}}),'ожидает · общий запуск каталога приостановлен · имена: ждут 5 · портреты: ждут 7');
 assert.equal(text({state:'running',code:'person_bootstrapping',names:{backlog:5},portraits:{backlog:null},lastSuccessAt:'2026-12-21T11:55:00.000Z'}),'выполняется · первичный обход персон · имена: ждут 5 · портреты: нет данных · успех 21 дек., 12:55');
 assert.equal(text({state:'unknown',code:'person_progress_unread'}),'нет данных · прогресс не подтверждён');
 assert.equal(text({state:'unknown',code:'person_unreadable'}),'нет данных · статус не прочитан');
 // 0 is stated only when it was read; a capped zero is never «очередь пуста»
 assert.match(text({state:'healthy',code:'person_idle',names:{backlog:0},portraits:{backlog:null}}),/имена: очередь пуста · портреты: нет данных/);
 assert.doesNotMatch(text({state:'healthy',code:'person_idle',names:{backlog:null},portraits:{backlog:null}}),/очередь пуста/);
 assert.match(text({state:'degraded',code:'person_failing',names:{backlog:1,failing:1},portraits:{backlog:1,failing:2},nextRetryAt:'2026-12-21T12:10:00.000Z'}),/повторы после ошибок, не менее: имена 1, портреты 2 · повтор не раньше 21 дек., 13:10/);}
// the row is a SEPARATE row, beside the resolver and the Producer, in the programme page markup
assert.match(html,/<div data-integration="resolver">[\s\S]*?<div data-integration="canonical_producer">[\s\S]*?<div data-integration="person_enrichment" hidden><dt[^>]*>Обогащение персон<\/dt><dd id="integration-person">—<\/dd><\/div>[\s\S]*?<div data-integration="predictions">/,'a separate row in the programme footer');
assert.doesNotMatch(html.match(/<div data-integration="resolver">.*?<\/div>/)[0],/персон/i,'not folded into the resolver row');
// the Worker bundle really contains the module the footer path calls (same entry as the Monitor PR), not only the unit-test import
const buildSource=fs.readFileSync('build.mjs','utf8');
assert.match(buildSource,/scopedImports\('src\/person-enrichment-status\.js','PersonEnrichmentStatus','const \{database\}=FilmPersonAuthority;'\)/,'build.mjs bundles PersonEnrichmentStatus');
{const bundle=fs.readFileSync(workerBundle().index,'utf8');assert.match(bundle,/const PersonEnrichmentStatus=\(\(\)=>/);assert.match(bundle,/CatalogEnrichmentStore\.readPersonStatusInputs/);}
// ---- the real drain with EVERY lookup failing: the footer never reports fresh progress
{
 const file=world({persons:0,bootstrap:'done'});
 exec(file,`UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'${T(-30*H)}');
  INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','${T(-30*H)}');`);
 const env={DB:d1Standin(file)},id='person:tmdb_actor/77',at=T(-9*H);
 exec(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','tmdb_actor/77',1,'${at}')`);
 await writeRecordEvidence(env,{at,personId:id,expectedRevision:0,records:[{recordId:id,source:'tmdb',externalIds:[{scheme:'tmdb_person',value:'77',trusted:true,source:'tmdb',obtained:'credit',observedAt:at}],aliases:[{value:'N',source:'tmdb',type:'credit',observedAt:at}],credits:[]}]});
 const down=async()=>({status:503,ok:false,headers:{get:()=>null},text:async()=>'',json:async()=>({}),body:null});
 for(let h=9,run=0;h>=0;h--){let k=0;await drain(env,{runId:'footer-'+(run++),clock:()=>iso(T0-h*H-60000+(k++)),tools:{},fetchImpl:down});
  if(h===7||h===0){const {source}=await setup(file).footer();
   assert.equal(source.lastSuccessAt??null,null,'no success time while every lookup fails');assert.equal(source.progressAt??null,null);
   assert.ok(!['running','healthy'].includes(source.state),source.state+'/'+source.code);}}
}

console.log('Footer person enrichment: every state on the real schema, calm production default, typed unknown, separate names and portraits, honest Film wait, tick progress input, zero-write and bounded reads, programme and admin rendering passed');
