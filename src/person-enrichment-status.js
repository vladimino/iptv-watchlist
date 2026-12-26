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
import {database} from './film-person-authority.js';

export const CAP=10000;
// Documented, tunable judgement thresholds (milliseconds). `stuck` needs due work + a free lease + no Person progress for STUCK_MS AND the oldest waiting work (due row, signal, open bootstrap) older than STUCK_MS too; `stale` is the same with staleMs.
export const THRESHOLDS=Object.freeze({activeMs:30*60*1000,staleMs:2*60*60*1000,stuckMs:6*60*60*1000});
export const STATES=Object.freeze(['disabled','not_activated','bootstrapping','paused','waiting_film','active','idle','stale','stuck','failing','unknown']);
const absent=error=>/no such table/i.test(String(error?.cause?.message||error?.message||error));
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const ms=value=>{if(typeof value!=='string'||!ISO.test(value))return null;const t=Date.parse(value);return Number.isFinite(t)?t:null;};
const isCount=value=>Number.isInteger(value)&&value>=0;
const cnt=value=>isCount(value)?value:null;
const optIso=value=>value===null||value===undefined||ms(value)!==null;
// Strict readers: a missing `results`, a non-object row or any malformed value THROWS, so the sub-read is marked failed (null, never 0).
const binding=db=>typeof db?.prepare==='function';
async function readAll(db,sql,params=[]){
 const out=binding(db)?(await db.prepare(sql).bind(...params).all())?.results:await db.all(sql,params);
 if(!Array.isArray(out)||!out.every(row=>row!==null&&typeof row==='object'&&!Array.isArray(row)))throw new Error('malformed_rows');
 return out;
}
async function readOne(db,sql,params=[]){
 const row=binding(db)?await db.prepare(sql).bind(...params).first():await db.get(sql,params);
 if(row===null||row===undefined)return null;
 if(typeof row!=='object'||Array.isArray(row))throw new Error('malformed_row');
 return row;
}
const need=(condition)=>{if(!condition)throw new Error('malformed_value');};
const PARTS=new Set(['name','portrait']);
const STATUSES=new Set(['active','due','complete','complete_with_gaps','not_applicable','needs_attention','deferred_repair']);
const CLASSES=new Set(['present','absent','unusable']);
const unreadableProgress=()=>({read:'unread',at:null});

// The SQL of the shallow read, exported so a test can assert the query plans.
export const QUERIES=Object.freeze({
 scope:"SELECT activated,enabled,bootstrap_state,bootstrap_cursor,updated_at FROM catalog_enrichment_scope WHERE scope='person'",
 backlog:"SELECT part,COUNT(*) n,SUM(CASE WHEN failures>0 THEN 1 ELSE 0 END) f,SUM(CASE WHEN source='ai' AND failures=0 THEN 1 ELSE 0 END) w FROM (SELECT part,source,failures FROM person_enrichment_state WHERE part<>'person' AND status IN ('due','deferred_repair') LIMIT ?) GROUP BY part",
 head:"SELECT due_since,retry_at FROM person_enrichment_state WHERE cohort=? AND part<>'person' AND status IN ('due','deferred_repair') ORDER BY COALESCE(retry_at,''),due_since LIMIT 1",
 signals:"SELECT COUNT(*) n,MIN(armed_at) oldest FROM (SELECT armed_at FROM enrichment_signal WHERE state='pending' AND kind IN ('person_admitted','person_changed') AND acked_version<version ORDER BY armed_at LIMIT ?)",
 deepStatus:"SELECT part,status,COUNT(*) n FROM person_enrichment_state WHERE part<>'person' GROUP BY part,status",
 deepProgress:"SELECT MAX(updated_at) at FROM person_enrichment_state WHERE part<>'person'",
 deepPortrait:"SELECT cls,COUNT(*) n FROM (SELECT person_id,CASE WHEN SUM(status='present')>0 THEN 'present' WHEN SUM(status='unusable')>0 THEN 'unusable' ELSE 'absent' END AS cls FROM person_portrait_source GROUP BY person_id) GROUP BY cls",
});

const emptyFacts=now=>({now,scope:{read:'unreadable'},state:{read:'unread'},backlog:{total:null,capped:false,name:{backlog:null,failing:null},portrait:{backlog:null,failing:null}},head:{dueNow:null,oldestDueAt:null,nextRetryAt:null},signals:{pending:null,oldestAt:null,capped:false,read:'unread'},lastProgressAt:null,progress:unreadableProgress(),deep:null,deepRead:null,shared:null});

// -> facts. A read problem is carried in the facts (never thrown); an unusable `now` is `facts.now===null` and reads nothing.
// `now` is the caller's judgement instant (e.g. the cron tick), and the facts are read after it: `readAt` is the clock when the reading ended (never before `now`). Only the future-progress gate uses it, so a tick the
// executor writes while the caller is still reading is not "future".
export async function readFacts(env,options={}){
 const facts=await gatherFacts(env,options);
 const at=ms(facts.now),end=(options.clock??Date.now)();
 if(at!==null)facts.readAt=new Date(Number.isFinite(end)?Math.max(at,end):at).toISOString();
 return facts;
}
async function gatherFacts(env,{now,sharedLane=null,deep=false,tickProgressAt=null,tickClosedAt=null}={}){
 let at=null;
 try{at=new Date(now).toISOString();}catch{at=null;}
 const facts=emptyFacts(at);
 facts.shared=normalizeShared(sharedLane);
 // the lane ran at the later of the two tick clocks: a settled lookup, or a closure of a Person no source can be asked about (ADR 0211 Addendum 1)
 facts.tickProgressAt=ms(tickClosedAt)!==null&&(tickProgressAt===null||(ms(tickProgressAt)!==null&&ms(tickClosedAt)>ms(tickProgressAt)))?tickClosedAt:tickProgressAt;
 if(at===null){facts.scope={read:'unreadable',reason:'now_unreadable'};return facts;}
 let handle;
 try{handle=database(env);}catch{handle=null;}
 if(!handle){facts.scope={read:'unreadable',reason:'no_database'};return facts;}
 try{
  const row=await readOne(handle,QUERIES.scope);
  facts.scope=row?{read:'ok',present:true,activated:row.activated,enabled:row.enabled,bootstrapState:row.bootstrap_state,cursor:row.bootstrap_cursor??null,updatedAt:ms(row.updated_at)!==null?row.updated_at:null}:{read:'ok',present:false,activated:0,enabled:0,bootstrapState:'none',cursor:null};
 }catch(error){facts.scope=absent(error)?{read:'missing_schema'}:{read:'unreadable',reason:'scope_read_failed'};return facts;}
 // a scope that is absent or off needs no further read: the honest answer is its own state
 if(!facts.scope.present||facts.scope.activated!==1||facts.scope.enabled!==1||!BOOTSTRAP.has(facts.scope.bootstrapState))return facts;
 try{
  // the two reads are not atomic: a contradiction between them is read ONCE more before it is reported
  for(let attempt=0;attempt<2;attempt++){
  const rows=await readAll(handle,QUERIES.backlog,[CAP+1]);
  for(const r of rows)need(PARTS.has(r.part)&&isCount(r.n)&&isCount(r.f));
  const part=name=>{const r=rows.find(x=>x.part===name);return {backlog:r?r.n:0,failing:r?r.f:0,...(name==='name'?{ai:r?r.w??0:0}:{})};};
  const total=rows.reduce((sum,x)=>sum+x.n,0);
  facts.backlog={total:Math.min(total,CAP),capped:total>CAP,name:part('name'),portrait:part('portrait')};
  let dueNow=false,oldestDueAt=null,nextRetryAt=null;
  for(const cohort of ['live','new','history']){
   const h=await readOne(handle,QUERIES.head,[cohort]);
   if(!h)continue;
   // a stored instant that is not a strict ISO time is a corrupt fact, carried as is for the gate to refuse
   if(ms(h.due_since)===null||(h.retry_at!==null&&h.retry_at!==undefined&&ms(h.retry_at)===null)){dueNow=null;oldestDueAt=h.due_since;break;}
   if(!h.retry_at||h.retry_at<=at){dueNow=true;if(oldestDueAt===null||h.due_since<oldestDueAt)oldestDueAt=h.due_since;}
   else if(nextRetryAt===null||h.retry_at<nextRetryAt)nextRetryAt=h.retry_at;
  }
  facts.head={dueNow,oldestDueAt,nextRetryAt};
  const t=facts.backlog.total;
  if(!((t>0&&dueNow===false&&nextRetryAt===null)||(dueNow===true&&t===0)))break;
  }
  facts.state={read:'ok'};
 }catch(error){facts.state={read:absent(error)?'missing_schema':'unreadable'};return facts;}
 try{
  const s=await readOne(handle,QUERIES.signals,[CAP+1]);
  need(s&&isCount(s.n));
  facts.signals={pending:Math.min(s.n,CAP),oldestAt:ms(s.oldest)!==null?s.oldest:null,capped:s.n>CAP,read:'ok'};
 }catch{facts.signals={pending:null,oldestAt:null,capped:false,read:'unreadable'};}
 if(deep)await readDeep(handle,facts);
 return facts;
}
// every deep sub-read records its own success: a failed one leaves its fields null and `deepRead.<x>` false
async function readDeep(handle,facts){
 const deepRead={status:false,progress:false,portrait:false};
 const deep={names:{complete:null,gaps:null,attention:null},portraits:{complete:null,attention:null,presentPersons:null,absentPersons:null,unusablePersons:null}};
 try{
  const rows=await readAll(handle,QUERIES.deepStatus,[]);
  for(const r of rows)need(PARTS.has(r.part)&&STATUSES.has(r.status)&&isCount(r.n));
  const by=(part,statuses)=>statuses.reduce((sum,status)=>sum+(rows.find(r=>r.part===part&&r.status===status)?.n??0),0);
  deep.names={complete:by('name',['complete']),gaps:by('name',['complete_with_gaps']),attention:by('name',['needs_attention'])};
  deep.portraits={...deep.portraits,complete:by('portrait',['complete','complete_with_gaps']),attention:by('portrait',['needs_attention'])};
  deepRead.status=true;
 }catch{/* stays null */}
 try{const r=await readOne(handle,QUERIES.deepProgress);need(r===null||r.at===null||ms(r.at)!==null);facts.lastProgressAt=r?.at??null;facts.progress={read:'ok',at:facts.lastProgressAt};deepRead.progress=true;}catch{facts.progress={read:'failed',at:null};}
 try{
  const rows=await readAll(handle,QUERIES.deepPortrait,[]);
  for(const r of rows)need(CLASSES.has(r.cls)&&isCount(r.n));
  const get=c=>rows.find(r=>r.cls===c)?.n??0;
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
 // rows can complete between the reads: a contradiction between the counts and the head is unknown, never idle or a healthy backlog 0
 if((b.total>0&&!h.dueNow&&h.nextRetryAt===null)||(h.dueNow&&b.total===0))return unknown('facts_invalid');
 const signals=sg.pending;
 const bootstrapOpen=facts.scope.bootstrapState!=='done';
 const failingRows=b.name.failing+b.portrait.failing;
 const work=h.dueNow||signals>0||bootstrapOpen;
 if(!work&&signals===null)return unknown('signals_unreadable');
 const lane=laneVerdict(facts.shared,now);
 // a VALID paused/inactive control wins over every other lane-dependent verdict, including a backed-off failing
 if(!lane.bad&&lane.paused)return result('paused','control_'+lane.control);
 // decided from validated Person facts alone: allowed without a valid lane
 if(!work&&b.total>0&&failingRows>0)return result('failing','retry_backoff');
 if(lane.bad)return unknown('shared_lane_unreadable');
 if(!work)return result('idle',b.total>0?'backoff_wait':'no_work');
 // progress. Preferred source: the success clock `tickProgressAt` (the Person progress of the drain ticks, strict ISO). Otherwise the row activity `MAX(updated_at)` of a deep read, which also moves on retries and admissions.
 // A small clock skew is tolerated; a failed or malformed read is refused, and "unread" is unknown evidence, never health.
 // "Future" is judged against the end of the reading (`readAt`, absent in hand-built facts: `now`): progress written between `now` and the read is legitimate.
 const SKEW=5000,tick=facts.tickProgressAt,latest=Math.max(now,ms(facts.readAt)??now)+SKEW;
 const pr=facts.progress,at=facts.lastProgressAt;
 let age=null,progressRead=false;
 if(tick!==null&&tick!==undefined){
  const t=ms(tick);
  if(t===null)return unknown('progress_unread');
  if(t>latest)return unknown('progress_future');
  age=Math.max(0,now-t);progressRead=true;
 }else{
  if(!pr||!['unread','ok','failed'].includes(pr.read))return unknown('progress_unread');
  if(pr.read==='failed')return unknown('progress_unread');
  progressRead=pr.read==='ok';
  if(at!==null&&at!==undefined){
   const t=ms(at);
   if(t===null)return unknown('progress_unread');
   if(t>latest)return unknown('progress_future');
   age=Math.max(0,now-t);
  }
 }
 if(lane.leaseLive||lane.holdActive){
  // an honest Film wait (a held slot, a Film hold or a normal lease) is never a failure; recent Person progress under the lease is simply active
  if(age!==null&&age<=thresholds.activeMs)return result(bootstrapOpen?'bootstrapping':'active','progressing');
  return result('waiting_film',lane.holdActive?'film_hold':'lease_held');
 }
 // work is due and the lease is free
 // The oldest evidence of waiting work: the oldest due row, the oldest pending signal and, for an open bootstrap (`bootstrapState` not `done`, so `none` counts too), the scope row's `updated_at` (the last bootstrap page in production). A quiet Person lane that
 // just received work is NOT stuck: stuck/stale need BOTH the last success AND the oldest waiting work older than the threshold. No waiting evidence at all never claims stuck or stale.
 const waits=[h.oldestDueAt,sg.oldestAt,bootstrapOpen?facts.scope.updatedAt:null].map(ms).filter(t=>t!==null);
 const waitAge=waits.length?now-Math.min(...waits):null;
 if(age!==null){
  if(waitAge!==null&&age>thresholds.stuckMs&&waitAge>thresholds.stuckMs)return result('stuck','no_person_progress');
  if(waitAge!==null&&age>thresholds.staleMs&&waitAge>thresholds.staleMs)return result('stale','person_progress_old');
  if(failingRows>0&&age>thresholds.activeMs&&waitAge!==null&&waitAge>thresholds.activeMs)return result('failing','retry_backoff');
  return result(bootstrapOpen?'bootstrapping':'active',age<=thresholds.activeMs?'progressing':age>thresholds.staleMs?'work_pending':'between_runs');
 }
 // No Person progress evidence (not read, or none ever): bound the wait by the OLDEST evidence of waiting work: the oldest due row, the oldest pending signal and, for an open bootstrap (not `done`) with nothing else, the scope row's own
 // timestamp (the activation: its cursor writes do not move it). Older than the stuck threshold is `stuck` when the progress read was ok (no progress at all), `unknown` when it was not read.
 if(waitAge!==null&&waitAge>thresholds.stuckMs)return progressRead?result('stuck','no_person_progress'):unknown('progress_unread');
 return result(bootstrapOpen?'bootstrapping':'active','work_pending');
}

// ---- the read model ----
export function present(facts,verdict=classify(facts)){
 const d=facts.deep&&typeof facts.deep==='object'?facts.deep:null,dr=facts.deepRead&&typeof facts.deepRead==='object'?facts.deepRead:null;
 const dn=d?.names,dp=d?.portraits;
 // contradictory facts (`facts_invalid`) show no Person count at all
 const known=facts.state?.read==='ok'&&verdict.reasonCode!=='facts_invalid';
 const nm=facts.backlog?.name,pt=facts.backlog?.portrait;
 const statusOk=dr?.status===true&&cnt(dn?.attention)!==null&&cnt(dp?.attention)!==null;
 const portraitOk=dr?.portrait===true;
 const allDeep=statusOk&&portraitOk&&dr?.progress===true;
 // failing = backed-off rows (index-bounded) plus, when the deep status read succeeded, rows that need attention; otherwise a lower bound
 const failName=known&&cnt(nm?.failing)!==null?nm.failing+(statusOk?dn.attention:0):null;
 const failPortrait=known&&cnt(pt?.failing)!==null?pt.failing+(statusOk?dp.attention:0):null;
 const progressOk=facts.progress?.read==='ok'&&ms(facts.lastProgressAt)!==null;
 const iso=value=>ms(value)!==null?value:null;
 return {
  state:verdict.state,reasonCode:verdict.reasonCode,
  readable:verdict.state!=='unknown',
  // `ai`: untried AI rows of the backlog; such a row can wait for the lookups of its own Person
  names:{backlog:known?cnt(nm?.backlog):null,ai:known?cnt(nm?.ai):null,complete:statusOk?cnt(dn.complete):null,gaps:statusOk?cnt(dn.gaps):null,failing:cnt(failName)},
  portraits:{backlog:known?cnt(pt?.backlog):null,presentPersons:portraitOk?cnt(dp?.presentPersons):null,absentPersons:portraitOk?cnt(dp?.absentPersons):null,unusablePersons:portraitOk?cnt(dp?.unusablePersons):null,failing:cnt(failPortrait)},
  // capped: names.backlog and portraits.backlog are LOWER BOUNDS (the capped subquery has no ORDER BY, so the per-part split is arbitrary)
  bounds:{cap:CAP,capped:facts.backlog?.capped===true,lowerBound:facts.backlog?.capped===true,failingLowerBound:facts.backlog?.capped===true||!statusOk,deep:allDeep},
  lastProgressAt:progressOk?facts.lastProgressAt:null,
  oldestDueAt:known?iso(facts.head?.oldestDueAt):null,
  nextRetryAt:known?iso(facts.head?.nextRetryAt):null,
  inbox:{pending:cnt(facts.signals?.pending),oldestAt:iso(facts.signals?.oldestAt),capped:facts.signals?.capped===true},
  bootstrap:{state:facts.scope?.read==='ok'&&BOOTSTRAP.has(facts.scope.bootstrapState)?facts.scope.bootstrapState:null,cursor:facts.scope?.cursor??null},
  sharedLane:{leaseUntil:facts.shared?.leaseUntil??null,filmHold:facts.shared?.filmHold??null,lastTickAt:facts.shared?.lastTickAt??null},
  deltas:{known:false},
 };
}
export async function readPersonEnrichmentStatus(env,{now,sharedLane=null,deep=false,tickProgressAt=null,tickClosedAt=null,clock=Date.now}={}){
 const facts=await readFacts(env,{now,sharedLane,deep,tickProgressAt,tickClosedAt,clock});
 return present(facts);
}
