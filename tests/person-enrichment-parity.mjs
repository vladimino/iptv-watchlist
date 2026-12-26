// AIR-981 U5: PARITY of the two lane adaptations of the Person status model. The Monitor path (`readMonitorFacts` lane + `lane.personProgressAt`, as src/monitor.js `personEnrichmentFacts`) and the footer path
// (`readPersonStatusInputs`, as src/enrichment.js `footerPersonView`) are run on the SAME migrated sqlite world through `readPersonEnrichmentStatus` and must give identical model output (the `at` clocks excluded; the
// lane clocks in `sharedLane` excluded for disabled/not_activated, where the footer short-circuits on the scope row without the lane reads). Also proves that short-circuit reads fewer statements. No network, no production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Store from '../src/catalog-enrichment-store.js';
import * as Model from '../src/person-enrichment-status.js';
const H=3600000,MIN=60000,T0=Date.parse('2026-12-21T12:00:00.000Z'),iso=ms=>new Date(ms).toISOString(),T=ms=>iso(T0+ms);
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const base=migrated();let n=0;
function world({scope='on',bootstrap='done',control='active',lease=null,rows=[],ticks=[],tickStates}={}){
 const file=base.replace(/\.sqlite$/,'-par'+(n++)+'.sqlite');fs.copyFileSync(base,file);
 for(let i=1;i<=4;i++)exec(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${i}','tmdb_actor/${i}',1,'${T(-H)}');`);
 if(control!=='none'){exec(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T(-24*H)}','owner');`);
  if(control!=='inactive')exec(file,`UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;`);
  if(control==='paused')exec(file,"UPDATE catalog_enrichment_control SET state='paused',generation=2,revision=3;");}
 if(scope!=='none')exec(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,bootstrap_state,revision,updated_at) VALUES ('person',${scope==='notactivated'?0:1},${scope==='on'?1:0},'${bootstrap}',1,'${T(-H)}');`);
 for(const [i,r] of rows.entries()){const {person=1+i%4,part='name',source='tmdb',status='due',failures=0,retry=null,due=T(-2*MIN),updated=T(-MIN)}=r;
  exec(file,`INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,cohort,failures,retry_at,due_since,updated_at) VALUES ('person:tmdb_actor/${person}','${part}','${source}','${status}','history',${failures},${retry?`'${retry}'`:'NULL'},'${due}','${updated}');`);}
 if(lease)exec(file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-1','${lease}','${T(-MIN)}');`);
 for(const [i,t] of ticks.entries()){const started=T(-t.ageMs),st=t.state||'finished';
  const counts=JSON.stringify(t.person?{units:1,personProgressAt:t.person}:{units:1});
  exec(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json) VALUES ('tick-${i}','${started}','${started}','${st}','${counts}');`);}
 return file;}
const due=(k,d=-2*MIN)=>Array.from({length:k},(_,i)=>({part:i%2?'portrait':'name',source:i%2?'wikidata':'tmdb',due:T(d)}));
const fresh=[{ageMs:10*MIN,person:T(-10*MIN)}];
const sc={
 default_absent:{scope:'none',control:'none'},
 absent_scope_ctrl:{scope:'none'},
 notactivated:{scope:'notactivated'},disabled:{scope:'off'},
 idle:{rows:[]},
 active_fresh:{rows:due(4),ticks:fresh},
 active_paused:{control:'paused',rows:due(4),ticks:fresh},
 active_inactive_ctrl:{control:'inactive',rows:due(4),ticks:fresh},
 ctrl_none_scope_on:{control:'none',rows:due(4),ticks:fresh},
 lease_live:{lease:T(5*MIN),rows:due(4),ticks:fresh},
 lease_expired:{lease:T(-5*MIN),rows:due(4),ticks:fresh},
 lease_boundary:{lease:T(0),rows:due(4),ticks:fresh},
 stale:{rows:due(4,-3*H),ticks:[{ageMs:3*H,person:T(-3*H)}]},
 stuck:{rows:due(4,-9*H),ticks:[{ageMs:7*H,person:T(-7*H)}]},
 stuck_noclock:{rows:due(4,-9*H)},
 stuck_notick_but_lasttick_recent:{rows:due(4,-9*H),ticks:[{ageMs:5*MIN}]},
 old_tick_outside_window:{rows:due(4,-9*H),ticks:[{ageMs:9*H,person:T(-9*H)}]},
 tick_started_state:{rows:due(4,-9*H),ticks:[{ageMs:7*H,person:T(-7*H),state:'started'}]},
 failing:{rows:[{status:'deferred_repair',failures:3,retry:T(20*MIN)}],ticks:fresh},
 backoff:{rows:[{status:'due',retry:T(20*MIN)}]},
 bootstrapping:{bootstrap:'running',rows:due(2),ticks:fresh},
 bootstrap_none:{bootstrap:'none',rows:due(2),ticks:fresh},
 paused_stuck:{control:'paused',rows:due(4,-9*H),ticks:[{ageMs:7*H,person:T(-7*H)}]},
 lease_stuck:{lease:T(5*MIN),rows:due(4,-9*H),ticks:[{ageMs:7*H,person:T(-7*H)}]},
};
const strip=(s)=>JSON.stringify(s,(k,v)=>k==='at'||(k==='sharedLane'&&(s.state==='disabled'||s.state==='not_activated'))?undefined:v);
let checked=0;
for(const [name,o] of Object.entries(sc)){
 const file=world(o);
 const counted=()=>{const log=[];return {env:{DB:d1Standin(file,{onQuery:q=>log.push(q)})},log};};
 const M=counted(),F=counted();
 const lane=await Store.readMonitorFacts(M.env,{now:T0});
 // as src/monitor.js: the lane is the executor's when the catalog read is configured
 const own=lane?.configured?await Store.readPersonLane(M.env,lane.control?.state):lane;
 const m=await Model.readPersonEnrichmentStatus(M.env,{now:T0,sharedLane:own,tickProgressAt:typeof lane?.personProgressAt==='string'?lane.personProgressAt:null});
 const nowIso=iso(T0);
 const inp=await Store.readPersonStatusInputs(F.env,{now:nowIso});
 const f=await Model.readPersonEnrichmentStatus(F.env,{now:nowIso,sharedLane:inp.sharedLane,tickProgressAt:inp.tickProgressAt,deep:false});
 assert.equal(strip(f),strip(m),`parity ${name}`);
 if(f.state==='disabled'||f.state==='not_activated'){
  assert.equal(inp.sharedLane,null,`${name}: footer short-circuit hands no lane`);
  assert.ok(F.log.length<=2,`${name}: footer answers off from the scope row alone (${F.log.length} statements)`);
 }
 checked++;
}
assert.ok(checked>=24,'scenario count');
console.log('person-enrichment-parity ok: '+checked+' scenarios');
