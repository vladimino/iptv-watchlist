// AIR-981 (U1). ONE shared, pure, READ-ONLY status read model of Person Enrichment, so Events, the footer (`integrations.sources`) and the Monitor report the same confirmed Person facts.
// `readPersonEnrichmentStatus(env,{now,sharedLane,deep})` gathers typed facts with bounded D1 reads; `classify(facts)` is a pure function of those facts. Nothing here writes, repairs or reads the whole catalogue.
// The shared lane facts (lease, control, tick, Film hold) are INPUT (`sharedLane`, the shape of `CatalogEnrichmentStore.readMonitorFacts` plus an optional `filmHold`): they are never re-read here.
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
const ms=value=>{const t=typeof value==='string'?Date.parse(value):NaN;return Number.isFinite(t)?t:null;};
const num=value=>value===null||value===undefined?null:Number(value);
const UNKNOWN_PART={backlog:null,failing:null};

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

const emptyFacts=now=>({now,scope:{read:'unreadable'},state:{read:'unread'},backlog:{total:null,capped:false,name:UNKNOWN_PART,portrait:UNKNOWN_PART},head:{dueNow:null,oldestDueAt:null,nextRetryAt:null},signals:{pending:null,oldestAt:null},lastProgressAt:null,deep:null,shared:null});

// -> facts (never throws on a read problem: that is `unknown`, carried in the facts)
export async function readFacts(env,{now,sharedLane=null,deep=false}={}){
 const at=new Date(now).toISOString();
 const facts=emptyFacts(at);
 facts.shared=normalizeShared(sharedLane);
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
   if(!h.retry_at||h.retry_at<=at){dueNow=true;if(oldestDueAt===null||h.due_since<oldestDueAt)oldestDueAt=h.due_since;}
   else if(nextRetryAt===null||h.retry_at<nextRetryAt)nextRetryAt=h.retry_at;
  }
  facts.head={dueNow,oldestDueAt,nextRetryAt};
  facts.state={read:'ok'};
 }catch(error){facts.state={read:absent(error)?'missing_schema':'unreadable'};return facts;}
 try{
  const s=await one(handle,QUERIES.signals,[CAP+1]);
  facts.signals={pending:Math.min(Number(s?.n??0),CAP),oldestAt:s?.oldest??null,capped:Number(s?.n??0)>CAP,read:'ok'};
 }catch{facts.signals={pending:null,oldestAt:null,read:'unreadable'};}
 if(deep)await readDeep(handle,facts);
 return facts;
}
async function readDeep(handle,facts){
 const deep={names:{complete:null,gaps:null,attention:null},portraits:{complete:null,attention:null,presentPersons:null,absentPersons:null,unusablePersons:null}};
 try{
  const by=(part,statuses)=>statuses.reduce((sum,status)=>sum+Number(rows.find(r=>r.part===part&&r.status===status)?.n??0),0);
  const rows=await many(handle,QUERIES.deepStatus,[]);
  deep.names={complete:by('name',['complete']),gaps:by('name',['complete_with_gaps']),attention:by('name',['needs_attention'])};
  deep.portraits={...deep.portraits,complete:by('portrait',['complete','complete_with_gaps']),attention:by('portrait',['needs_attention'])};
 }catch{/* stays null */}
 try{const r=await one(handle,QUERIES.deepProgress);facts.lastProgressAt=r?.at??null;facts.progressRead=true;}catch{/* unknown */}
 try{
  const rows=await many(handle,QUERIES.deepPortrait,[]);
  const get=c=>Number(rows.find(r=>r.cls===c)?.n??0);
  deep.portraits={...deep.portraits,presentPersons:get('present'),absentPersons:get('absent'),unusablePersons:get('unusable')};
 }catch(error){/* a schema without the portrait table, or a failed read: unknown, never 0 */}
 facts.deep=deep;
}
function normalizeShared(lane){
 if(!lane||typeof lane!=='object')return null;
 return {configured:lane.configured!==false,controlState:lane.control?.state??null,leaseUntil:lane.leaseUntil??null,filmHold:lane.filmHold??null,lastTickAt:lane.lastTick?.startedAt??lane.lastTickAt??null,lastTickState:lane.lastTick?.state??null,runPhase:lane.run?.phase??null,progressAt:lane.progressAt??null};
}

// ---- the pure judgement ----
const result=(state,reasonCode)=>({state,reasonCode});
export function classify(facts,thresholds=THRESHOLDS){
 const now=ms(facts.now);
 const scope=facts.scope||{};
 if(scope.read==='missing_schema')return result('unknown','schema_missing');
 if(scope.read!=='ok')return result('unknown',scope.reason||'scope_unreadable');
 if(!scope.present||!scope.activated)return result('not_activated',scope.present?'scope_not_activated':'scope_absent');
 if(!scope.enabled)return result('disabled','scope_disabled');
 if(facts.state?.read==='missing_schema')return result('unknown','state_table_missing');
 if(facts.state?.read!=='ok')return result('unknown','state_unreadable');
 const shared=facts.shared;
 if(shared&&shared.configured!==false&&(shared.controlState==='paused'||shared.controlState==='inactive'))return result('paused','control_'+shared.controlState);
 // the shared lane is INPUT: absent, unconfigured, without a control state or with an unparseable lease/hold time it cannot prove "no lease, no hold, not paused"
 const holdObj=shared?.filmHold;
 const badTime=value=>value!=null&&ms(value)===null;
 const sharedOk=Boolean(shared)&&shared.configured!==false&&shared.controlState!=null&&!badTime(shared.leaseUntil)&&!(holdObj&&typeof holdObj==='object'&&badTime(holdObj.until));
 const bootstrapOpen=scope.bootstrapState!=='done';
 const signals=facts.signals?.pending??null;
 const head=facts.head||{};
 const backlog=facts.backlog?.total??null;
 const failingRows=(facts.backlog?.name?.failing??0)+(facts.backlog?.portrait?.failing??0);
 const work=Boolean(head.dueNow)||signals>0||bootstrapOpen;
 // an unreadable inbox is never "no pending signal": idle needs pending===0, otherwise only already-known work can be judged
 if(!work&&signals===null)return result('unknown','signals_unreadable');
 if(!work){
  if(backlog>0&&failingRows>0)return result('failing','retry_backoff');
  if(!sharedOk)return result('unknown','shared_lane_unreadable');
  return result('idle',backlog>0?'backoff_wait':'no_work');
 }
 if(!sharedOk)return result('unknown','shared_lane_unreadable');
 const leaseLive=shared?.leaseUntil!=null&&ms(shared.leaseUntil)!==null&&now!==null&&ms(shared.leaseUntil)>now;
 const progress=ms(facts.lastProgressAt);
 const age=progress!==null&&now!==null?now-progress:null;
 const hold=shared?.filmHold;
 const holdActive=hold!=null&&hold!==false&&(typeof hold!=='object'||hold.until==null||(ms(hold.until)!==null&&now!==null&&ms(hold.until)>now));
 if(leaseLive||holdActive){
  // an honest Film wait (a held slot, a Film hold or a normal lease) is never a failure; recent Person progress under the lease is simply active
  if(age!==null&&age<=thresholds.activeMs)return result(bootstrapOpen?'bootstrapping':'active','progressing');
  return result('waiting_film',holdActive?'film_hold':'lease_held');
 }
 // work is due and the lease is free
 if(age!==null){
  if(age>thresholds.stuckMs)return result('stuck','no_person_progress');
  if(age>thresholds.staleMs)return result('stale','person_progress_old');
  if(failingRows>0&&age>thresholds.activeMs)return result('failing','retry_backoff');
  return result(bootstrapOpen?'bootstrapping':'active',age<=thresholds.activeMs?'progressing':'between_runs');
 }
 // Person progress was not read (shallow): never claim stuck from missing evidence
 const oldest=ms(head.oldestDueAt);
 if(oldest!==null&&now!==null&&now-oldest>thresholds.stuckMs)return result('unknown','progress_unread');
 return result(bootstrapOpen?'bootstrapping':'active','work_pending');
}

// ---- the read model ----
export function present(facts,verdict=classify(facts)){
 const d=facts.deep;
 const known=facts.state?.read==='ok';
 const nm=facts.backlog?.name,pt=facts.backlog?.portrait;
 // failing = backed-off rows (index-bounded) plus, only in a deep read, rows that need attention; without `deep` it is a lower bound
 const failName=known?nm.failing+(d?.names.attention??0):null;
 const failPortrait=known?(pt.failing+(d?.portraits.attention??0)):null;
 return {
  state:verdict.state,reasonCode:verdict.reasonCode,
  readable:verdict.state!=='unknown',
  names:{backlog:known?nm.backlog:null,complete:d?.names.complete??null,gaps:d?.names.gaps??null,failing:failName},
  portraits:{backlog:known?pt.backlog:null,presentPersons:d?.portraits.presentPersons??null,absentPersons:d?.portraits.absentPersons??null,unusablePersons:d?.portraits.unusablePersons??null,failing:known?failPortrait:null},
  // capped: names.backlog and portraits.backlog are LOWER BOUNDS (the capped subquery has no ORDER BY, so the per-part split is arbitrary)
  bounds:{cap:CAP,capped:Boolean(facts.backlog?.capped),lowerBound:Boolean(facts.backlog?.capped),failingLowerBound:Boolean(facts.backlog?.capped)||!d,deep:Boolean(d)},
  lastProgressAt:facts.lastProgressAt??null,
  oldestDueAt:facts.head?.oldestDueAt??null,
  nextRetryAt:facts.head?.nextRetryAt??null,
  inbox:{pending:facts.signals?.pending??null,oldestAt:facts.signals?.oldestAt??null},
  bootstrap:{state:facts.scope?.read==='ok'?facts.scope.bootstrapState:null,cursor:facts.scope?.cursor??null},
  sharedLane:{leaseUntil:facts.shared?.leaseUntil??null,filmHold:facts.shared?.filmHold??null,lastTickAt:facts.shared?.lastTickAt??null},
  deltas:{known:false},
 };
}
export async function readPersonEnrichmentStatus(env,{now,sharedLane=null,deep=false}={}){
 const facts=await readFacts(env,{now,sharedLane,deep});
 return present(facts);
}
