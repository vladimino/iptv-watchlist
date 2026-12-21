// AIR-981 (U1). ONE shared, pure, READ-ONLY status read model of Person Enrichment, so Events, the footer (`integrations.sources`) and the Monitor report the same confirmed Person facts.
// `readPersonEnrichmentStatus(env,{now,sharedLane,deep})` gathers typed facts with bounded D1 reads; `classify(facts)` is a pure function of those facts. Nothing here writes, repairs or reads the whole catalogue.
// The shared lane facts (lease, control, tick, Film hold) are INPUT (`sharedLane`, the shape of `CatalogEnrichmentStore.readMonitorFacts` plus an optional `filmHold`): they are never re-read here.
// VALIDATION GATE: `classify` checks every input it uses (whitelists, finite non-negative integers, real booleans, strict ISO instants, `now` and progress not in the future) BEFORE deriving a state; any invalid verdict input is `unknown` with a typed reasonCode, never a healthy-looking state. Only `disabled`, `not_activated` and a backed-off `failing` (decided from validated Person facts alone) bypass an invalid lane or progress input.
// Unknown is never zero: an absent scope row is `not_activated`, a missing table, a failed read or a count that was not read is `null`. `metrics()` in person-enrichment-store.js answers 0 in those cases and is NOT reused.
// Bounded reads (shallow, the default - footer/Events/Monitor):
//   scope        one primary-key row of `catalog_enrichment_scope`;
//   backlog      the partial index `person_enrichment_state_runnable` (part<>'person' AND status IN ('due','deferred_repair')), read with LIMIT CAP+1: a count is exact up to CAP and a lower bound (`capped:true`) above it;
//   head         per cohort, the first index entry in index order (COALESCE(retry_at,''), due_since): the oldest runnable-now unit, or the next backed-off retry;
//   signals      `enrichment_signal_by_state (state, armed_at)` with LIMIT CAP+1 (the kind filter is applied to index rows; other pending kinds can only make this read slower, never wrong).
// NOT index-bounded, therefore only with `deep:true` (an explicit on-demand call, never the footer): the per-status GROUP BY of `person_enrichment_state` (complete / gaps / needs_attention), `MAX(updated_at)` over the
// work rows (the Person `lastProgressAt`: there is no index on `updated_at`) and the portrait coverage of `person_portrait_source`. Without `deep` those fields are `null` (unknown), never 0.
// DELTAS: no per-Person added/updated/unchanged figure is exposed. A receipt records that a write happened, not whether it changed anything, and `person_enrichment_state` has no changed-vs-unchanged column, so `deltas` is
// always `{known:false}`.
import {database,many,one} from './film-person-authority.js';

export const CAP=10000;
// Documented, tunable judgement thresholds (milliseconds). `stuck` needs due work + a free lease + no Person progress for STUCK_MS.
export const THRESHOLDS=Object.freeze({activeMs:30*60*1000,staleMs:2*60*60*1000,stuckMs:6*60*60*1000});
export const STATES=Object.freeze(['disabled','not_activated','bootstrapping','paused','waiting_film','active','idle','stale','stuck','failing','unknown']);
const absent=error=>/no such table/i.test(String(error?.cause?.message||error?.message||error));
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const ms=value=>{if(typeof value!=='string'||!ISO.test(value))return null;const t=Date.parse(value);return Number.isFinite(t)?t:null;};
const isCount=value=>Number.isInteger(value)&&value>=0;
const cnt=value=>isCount(value)?value:null;
const optIso=value=>value===null||value===undefined||ms(value)!==null;
const unreadableProgress=()=>({read:'unread',at:null});

// The SQL of the shallow read, exported so a test can assert the query plans.
export const QUERIES=Object.freeze({
 scope:"SELECT activated,enabled,bootstrap_state,bootstrap_cursor FROM catalog_enrichment_scope WHERE scope='person'",
 backlog:"SELECT part,COUNT(*) n,SUM(CASE WHEN failures>0 THEN 1 ELSE 0 END) f FROM (SELECT part,failures FROM person_enrichment_state WHERE part<>'person' AND status IN ('due','deferred_repair') LIMIT ?) GROUP BY part",
 head:"SELECT due_since,retry_at FROM person_enrichment_state WHERE cohort=? AND part<>'person' AND status IN ('due','deferred_repair') ORDER BY COALESCE(retry_at,''),due_since LIMIT 1",
 signals:"SELECT COUNT(*) n,MIN(armed_at) oldest FROM (SELECT armed_at FROM enrichment_signal WHERE state='pending' AND kind IN ('person_admitted','person_changed') AND acked_version<version ORDER BY armed_at LIMIT ?)",
 deepStatus:"SELECT part,status,COUNT(*) n FROM person_enrichment_state WHERE part<>'person' GROUP BY part,status",
 deepProgress:"SELECT MAX(updated_at) at FROM person_enrichment_state WHERE part<>'person'",
 deepPortrait:"SELECT cls,COUNT(*) n FROM (SELECT person_id,CASE WHEN SUM(status='present')>0 THEN 'present' WHEN SUM(status='unusable')>0 THEN 'unusable' ELSE 'absent' END AS cls FROM person_portrait_source GROUP BY person_id) GROUP BY cls",
});

const emptyFacts=now=>({now,scope:{read:'unreadable'},state:{read:'unread'},backlog:{total:null,capped:false,name:{backlog:null,failing:null},portrait:{backlog:null,failing:null}},head:{dueNow:null,oldestDueAt:null,nextRetryAt:null},signals:{pending:null,oldestAt:null,capped:false,read:'unread'},lastProgressAt:null,progress:unreadableProgress(),deep:null,deepRead:null,shared:null});

// -> facts. A read problem is carried in the facts (never thrown); an unusable `now` is `facts.now===null` and reads nothing.
export async function readFacts(env,{now,sharedLane=null,deep=false}={}){
 let at=null;
 try{at=new Date(now).toISOString();}catch{at=null;}
 const facts=emptyFacts(at);
 facts.shared=normalizeShared(sharedLane);
 if(at===null){facts.scope={read:'unreadable',reason:'now_unreadable'};return facts;}
 let handle;
 try{handle=database(env);}catch{handle=null;}
 if(!handle){facts.scope={read:'unreadable',reason:'no_database'};return facts;}
 try{
  const row=await one(handle,QUERIES.scope);
  facts.scope=row?{read:'ok',present:true,activated:Number(row.activated),enabled:Number(row.enabled),bootstrapState:row.bootstrap_state,cursor:row.bootstrap_cursor??null}:{read:'ok',present:false,activated:0,enabled:0,bootstrapState:'none',cursor:null};
 }catch(error){facts.scope=absent(error)?{read:'missing_schema'}:{read:'unreadable',reason:'scope_read_failed'};return facts;}
 // a scope that is absent or off needs no further read: the honest answer is its own state
 if(!facts.scope.present||!facts.scope.activated||!facts.scope.enabled)return facts;
 try{
  const rows=await many(handle,QUERIES.backlog,[CAP+1]);
  const part=name=>{const r=rows.find(x=>x.part===name);return {backlog:Number(r?.n??0),failing:Number(r?.f??0)};};
  const total=rows.reduce((sum,x)=>sum+Number(x.n),0);
  facts.backlog={total:Math.min(total,CAP),capped:total>CAP,name:part('name'),portrait:part('portrait')};
  let dueNow=false,oldestDueAt=null,nextRetryAt=null;
  for(const cohort of ['live','new','history']){
   const h=await one(handle,QUERIES.head,[cohort]);
   if(!h)continue;
   // a stored instant that is not a strict ISO time is a corrupt fact, carried as is for the gate to refuse
   if(ms(h.retry_at??null)===null&&h.retry_at!=null||ms(h.due_since)===null){dueNow=null;oldestDueAt=h.due_since;break;}
   if(!h.retry_at||h.retry_at<=at){dueNow=true;if(oldestDueAt===null||h.due_since<oldestDueAt)oldestDueAt=h.due_since;}
   else if(nextRetryAt===null||h.retry_at<nextRetryAt)nextRetryAt=h.retry_at;
  }
  facts.head={dueNow,oldestDueAt,nextRetryAt};
  facts.state={read:'ok'};
 }catch(error){facts.state={read:absent(error)?'missing_schema':'unreadable'};return facts;}
 try{
  const s=await one(handle,QUERIES.signals,[CAP+1]);
  facts.signals={pending:Math.min(Number(s?.n??0),CAP),oldestAt:s?.oldest??null,capped:Number(s?.n??0)>CAP,read:'ok'};
 }catch{facts.signals={pending:null,oldestAt:null,capped:false,read:'unreadable'};}
 if(deep)await readDeep(handle,facts);
 return facts;
}
// every deep sub-read records its own success: a failed one leaves its fields null and `deepRead.<x>` false
async function readDeep(handle,facts){
 const deepRead={status:false,progress:false,portrait:false};
 const deep={names:{complete:null,gaps:null,attention:null},portraits:{complete:null,attention:null,presentPersons:null,absentPersons:null,unusablePersons:null}};
 try{
  const rows=await many(handle,QUERIES.deepStatus,[]);
  const by=(part,statuses)=>statuses.reduce((sum,status)=>sum+Number(rows.find(r=>r.part===part&&r.status===status)?.n??0),0);
  deep.names={complete:by('name',['complete']),gaps:by('name',['complete_with_gaps']),attention:by('name',['needs_attention'])};
  deep.portraits={...deep.portraits,complete:by('portrait',['complete','complete_with_gaps']),attention:by('portrait',['needs_attention'])};
  deepRead.status=true;
 }catch{/* stays null */}
 try{const r=await one(handle,QUERIES.deepProgress);facts.lastProgressAt=r?.at??null;facts.progress={read:'ok',at:facts.lastProgressAt};deepRead.progress=true;}catch{facts.progress={read:'failed',at:null};}
 try{
  const rows=await many(handle,QUERIES.deepPortrait,[]);
  const get=c=>Number(rows.find(r=>r.cls===c)?.n??0);
  deep.portraits={...deep.portraits,presentPersons:get('present'),absentPersons:get('absent'),unusablePersons:get('unusable')};
  deepRead.portrait=true;
 }catch{/* a schema without the portrait table, or a failed read: unknown, never 0 */}
 facts.deep=deep;facts.deepRead=deepRead;
}
// the lane is carried RAW: its validation is the gate's, not the reader's
function normalizeShared(lane){
 if(!lane||typeof lane!=='object'||Array.isArray(lane))return null;
 return {configured:lane.configured,controlState:lane.control&&typeof lane.control==='object'?lane.control.state:undefined,leaseUntil:lane.leaseUntil,filmHold:lane.filmHold,lastTickAt:lane.lastTick?.startedAt??lane.lastTickAt??null};
}

// ---- the validation gate and the pure judgement ----
const result=(state,reasonCode)=>({state,reasonCode});
const unknown=code=>result('unknown',code);
const CONTROL=new Set(['active','paused','inactive']);
const BOOTSTRAP=new Set(['none','running','done']);
// -> null when the scope facts are valid and enabled; otherwise the verdict
function scopeVerdict(scope){
 if(!scope||typeof scope!=='object')return unknown('scope_unreadable');
 if(scope.read==='missing_schema')return unknown('schema_missing');
 if(scope.read!=='ok')return unknown(typeof scope.reason==='string'?scope.reason:'scope_unreadable');
 if(typeof scope.present!=='boolean'||(scope.activated!==0&&scope.activated!==1)||(scope.enabled!==0&&scope.enabled!==1)||!BOOTSTRAP.has(scope.bootstrapState))return unknown('scope_invalid');
 if(!scope.present||!scope.activated)return result('not_activated',scope.present?'scope_not_activated':'scope_absent');
 if(!scope.enabled)return result('disabled','scope_disabled');
 return null;
}
// the lane: a verdict-relevant input, valid only when every part of it is
function laneVerdict(shared,now){
 if(!shared||shared.configured===false)return {bad:true};
 if(shared.configured!==undefined&&shared.configured!==true)return {bad:true};
 if(!CONTROL.has(shared.controlState))return {bad:true};
 if(!optIso(shared.leaseUntil))return {bad:true};
 const hold=shared.filmHold;
 let holdActive=false;
 if(hold!==undefined&&hold!==null&&hold!==false){
  if(hold===true)holdActive=true;
  else if(typeof hold==='object'&&!Array.isArray(hold)&&ms(hold.until)!==null)holdActive=ms(hold.until)>now;
  else return {bad:true};
 }
 return {bad:false,paused:shared.controlState!=='active',control:shared.controlState,leaseLive:shared.leaseUntil!=null&&ms(shared.leaseUntil)>now,holdActive};
}
export function classify(facts,thresholds=THRESHOLDS){
 const now=ms(facts?.now);
 if(now===null)return unknown('now_unreadable');
 const scopeV=scopeVerdict(facts.scope);
 if(scopeV)return scopeV;
 if(facts.state?.read==='missing_schema')return unknown('state_table_missing');
 if(facts.state?.read!=='ok')return unknown('state_unreadable');
 // Person facts: every one is validated before any state is derived from them
 const b=facts.backlog,h=facts.head,sg=facts.signals;
 const counts=[b?.total,b?.name?.backlog,b?.name?.failing,b?.portrait?.backlog,b?.portrait?.failing];
 if(!counts.every(isCount)||typeof h?.dueNow!=='boolean'||!optIso(h.oldestDueAt)||!optIso(h.nextRetryAt)||(b.capped!==undefined&&typeof b.capped!=='boolean'))return unknown('facts_invalid');
 if(sg===null||typeof sg!=='object'||!(sg.pending===null||isCount(sg.pending))||(sg.capped!==undefined&&typeof sg.capped!=='boolean'))return unknown('facts_invalid');
 const signals=sg.pending;
 const bootstrapOpen=facts.scope.bootstrapState!=='done';
 const failingRows=b.name.failing+b.portrait.failing;
 const work=h.dueNow||signals>0||bootstrapOpen;
 if(!work&&signals===null)return unknown('signals_unreadable');
 // decided from validated Person facts alone: allowed without a valid lane
 if(!work&&b.total>0&&failingRows>0)return result('failing','retry_backoff');
 const lane=laneVerdict(facts.shared,now);
 if(lane.bad)return unknown('shared_lane_unreadable');
 if(lane.paused)return result('paused','control_'+lane.control);
 if(!work)return result('idle',b.total>0?'backoff_wait':'no_work');
 // progress: unread (shallow, or an empty table) is unknown evidence, a failed or malformed read is refused
 const pr=facts.progress,at=facts.lastProgressAt;
 if(!pr||!['unread','ok','failed'].includes(pr.read))return unknown('progress_unread');
 if(pr.read==='failed')return unknown('progress_unread');
 let age=null;
 if(at!==null&&at!==undefined){
  const t=ms(at);
  if(t===null)return unknown('progress_unread');
  if(t>now)return unknown('progress_future');
  age=now-t;
 }
 if(lane.leaseLive||lane.holdActive){
  // an honest Film wait (a held slot, a Film hold or a normal lease) is never a failure; recent Person progress under the lease is simply active
  if(age!==null&&age<=thresholds.activeMs)return result(bootstrapOpen?'bootstrapping':'active','progressing');
  return result('waiting_film',lane.holdActive?'film_hold':'lease_held');
 }
 // work is due and the lease is free
 if(age!==null){
  if(age>thresholds.stuckMs)return result('stuck','no_person_progress');
  if(age>thresholds.staleMs)return result('stale','person_progress_old');
  if(failingRows>0&&age>thresholds.activeMs)return result('failing','retry_backoff');
  return result(bootstrapOpen?'bootstrapping':'active',age<=thresholds.activeMs?'progressing':'between_runs');
 }
 // Person progress was not read (shallow): never claim stuck from missing evidence
 const oldest=ms(h.oldestDueAt);
 if(oldest!==null&&now-oldest>thresholds.stuckMs)return unknown('progress_unread');
 return result(bootstrapOpen?'bootstrapping':'active','work_pending');
}

// ---- the read model ----
export function present(facts,verdict=classify(facts)){
 const d=facts.deep,dr=facts.deepRead;
 const known=facts.state?.read==='ok';
 const nm=facts.backlog?.name,pt=facts.backlog?.portrait;
 const statusOk=Boolean(d&&dr?.status),allDeep=Boolean(d&&dr?.status&&dr?.progress&&dr?.portrait);
 // failing = backed-off rows (index-bounded) plus, when the deep status read succeeded, rows that need attention; otherwise a lower bound
 const failName=known?cnt(nm?.failing)===null?null:nm.failing+(statusOk?d.names.attention:0):null;
 const failPortrait=known?cnt(pt?.failing)===null?null:pt.failing+(statusOk?d.portraits.attention:0):null;
 const progressOk=facts.progress?.read==='ok'&&ms(facts.lastProgressAt)!==null;
 return {
  state:verdict.state,reasonCode:verdict.reasonCode,
  readable:verdict.state!=='unknown',
  names:{backlog:known?cnt(nm?.backlog):null,complete:statusOk?d.names.complete:null,gaps:statusOk?d.names.gaps:null,failing:failName},
  portraits:{backlog:known?cnt(pt?.backlog):null,presentPersons:d?.portraits.presentPersons??null,absentPersons:d?.portraits.absentPersons??null,unusablePersons:d?.portraits.unusablePersons??null,failing:failPortrait},
  // capped: names.backlog and portraits.backlog are LOWER BOUNDS (the capped subquery has no ORDER BY, so the per-part split is arbitrary)
  bounds:{cap:CAP,capped:Boolean(facts.backlog?.capped),lowerBound:Boolean(facts.backlog?.capped),failingLowerBound:Boolean(facts.backlog?.capped)||!statusOk,deep:allDeep},
  lastProgressAt:progressOk?facts.lastProgressAt:null,
  oldestDueAt:known&&ms(facts.head?.oldestDueAt)!==null?facts.head.oldestDueAt:null,
  nextRetryAt:known&&ms(facts.head?.nextRetryAt)!==null?facts.head.nextRetryAt:null,
  inbox:{pending:cnt(facts.signals?.pending),oldestAt:facts.signals?.oldestAt??null,capped:facts.signals?.capped===true},
  bootstrap:{state:facts.scope?.read==='ok'&&BOOTSTRAP.has(facts.scope.bootstrapState)?facts.scope.bootstrapState:null,cursor:facts.scope?.cursor??null},
  sharedLane:{leaseUntil:facts.shared?.leaseUntil??null,filmHold:facts.shared?.filmHold??null,lastTickAt:facts.shared?.lastTickAt??null},
  deltas:{known:false},
 };
}
export async function readPersonEnrichmentStatus(env,{now,sharedLane=null,deep=false}={}){
 const facts=await readFacts(env,{now,sharedLane,deep});
 return present(facts);
}
