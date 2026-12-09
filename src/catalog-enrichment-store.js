// AIR-605 (card C1; ADR 0211 decisions 3 and 6 as amended by ADR 0219 decisions 2, 3 and 9). The STORAGE side of the Catalog Enrichment Producer: the durable control and its compare-and-swap operations, the
// `projection_run` lease, the code emitter of the inbox, the runnable-signal read and the GUARDED consumption of one signal. DORMANT: nothing in the Worker imports it yet; every function refuses or answers "not active"
// while the control row is absent or `inactive`, and the migration that creates the tables is not applied by a deploy.
//   - control: one row (`catalog_enrichment_control`); an absent row reads as `inactive`. Operations are compare-and-swap on `revision`; every change raises `generation` too, so every in-flight batch of an older plan fails.
//     Activation is an owner production operation (card C2) and is NOT reachable from pause or resume.
//   - consume: ONE batch in which EVERY effect statement carries the same guard (the signal is pending at exactly version v, the control is active at the plan's generation, the lease is live, at least one enabled scope justifies
//     the effect), and the acknowledgement is the last statement with the same full guard. A guard that fails applies nothing and the newest version stays pending; a replay finds acked_version >= v and writes nothing.
import {database,failed,many,one} from './film-person-authority.js';
import {controlGuard,leaseGuard} from './catalog-enrichment-plan.js';
import {publishEvent} from './event-record-store.js';
import {readEventAuthority,eventRoute,guardLegacyEventWrite} from './event-authority.js';

export const LEASE_PROJECTION='catalog_enrichment';
export const LEASE_TTL_MS=5*60000;
export const SCOPES=Object.freeze(['rated','c3a','c3b','discovery']);
// The scopes whose membership an `admitted` signal of a source may create.
export const SOURCE_SCOPES=Object.freeze({rated:['rated'],watchlist:['c3b'],discovery:['discovery'],letterboxd:[]});
// A scope that is bootstrapped from existing members (not from a live emitter of its own) is addressed by the signal's PART: `admitted | tmdb:<n> | rated | c3a` is the c3a membership of that Film, a different key from its rated
// membership, so the two scopes keep distinct authorized memberships and each deduplicates only its own overlap. The cutoff of the rated scope can never be bypassed by the c3a signal, and vice versa.
export const PART_SCOPES=Object.freeze(['c3a']);
export const signalScopes=signal=>PART_SCOPES.includes(signal?.part)?[signal.part]:(SOURCE_SCOPES[signal?.source]||[]);
// ---- the universal lifecycle (AIR-811, ADR 0244 decisions 4 and 9; node D5a, INERT) ----
// One flag, `catalog_enrichment_control.universal_enabled`, makes the consumer read the scope-independent `present` signal and replace "some enabled membership of the Film exists" with the control predicate. The column
// is created by the numbered universal migration (migrations/0071_catalog_enrichment_universal.sql, applied only by D5c); a schema without it is the PROVEN inert state: every function below then behaves exactly as before. The
// flag is read per pick and repeated INSIDE every effect and acknowledgement of a consumed signal, so clearing it (the rollback order of decision 9) stops consumption at the next statement.
export const UNIVERSAL_SQL="EXISTS (SELECT 1 FROM catalog_enrichment_control WHERE id=1 AND state='active' AND universal_enabled=1)";
const MEMBER_SQL='EXISTS (SELECT 1 FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope=m.scope AND c.enabled=1 WHERE m.film_id=?)';
// -> {schema:'absent'|'present'|'malformed'|'unavailable', enabled:boolean, state?}. The capability is the whole staged object set (the flag column, the `present` kind of the inbox, the catch-up table and the Film-insert trigger):
// none of it is the PROVEN inert state (`absent`, the scoped behaviour); all of it is `present`; any other combination is `malformed` and a failed read is `unavailable`. Both of the last two are UNKNOWN: they never read as "on"
// and the callers never fall back to the scoped behaviour for active data (the run stops, the wake does not spin, the Monitor reports it).
const CAPABILITY_SQL="SELECT (SELECT COUNT(*) FROM pragma_table_info('catalog_enrichment_control') WHERE name='universal_enabled') AS flag,(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='catalog_enrichment_catchup') AS catchup,(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='catalog_enrichment_film_present' AND tbl_name='film') AS trigger,(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='enrichment_signal' AND instr(sql,\'\'\'present\'\'\')>0) AS kind";
export async function readUniversal(env){
 let handle;
 try{handle=db(env);}catch{return {schema:'unavailable',enabled:false};}
 let capability;
 try{capability=await one(handle,CAPABILITY_SQL);}catch{return {schema:'unavailable',enabled:false};}
 if(!capability)return {schema:'unavailable',enabled:false};
 const present=['flag','catchup','trigger','kind'].map(name=>Number(capability[name])===1);
 if(present.every(item=>!item))return {schema:'absent',enabled:false};
 if(!present.every(Boolean))return {schema:'malformed',enabled:false};
 try{
  const row=await one(handle,'SELECT state,universal_enabled FROM catalog_enrichment_control WHERE id=1');
  if(!row)return {schema:'present',enabled:false,state:'inactive'};
  return {schema:'present',enabled:row.state==='active'&&Number(row.universal_enabled)===1,state:row.state};
 }catch{return {schema:'unavailable',enabled:false};}
}
// ---- the shared due-work predicates (one definition for the pick, the wake, the safety net and the Monitor) ----
// The rows that are DUE work: a runnable part row (not held), and a Film row that still needs its anchor check (not held). A held row waits for its scope or the catch-up, a backed-off row for its retry time.
export const RUNNABLE_PART_WHERE="s.part<>'film' AND s.status IN ('due','deferred_repair') AND s.held=0";
export const ANCHOR_WHERE="s.part='film' AND s.status='active' AND s.reason='check_anchors' AND s.held=0";
// An owner-locked core part and a Film whose anchors disagree are typed blockers: the ordinary pass defers them durably, they are never due work and never a wake time.
export const LOCKED_CORE="(s.part='core' AND EXISTS (SELECT 1 FROM film_dimension d WHERE d.film_id=s.film_id AND d.dimension='metadata' AND (d.status='reviewed' OR COALESCE(d.authority,'')='owner')))";
export const DISAGREES="EXISTS (SELECT 1 FROM catalog_enrichment_state f WHERE f.film_id=s.film_id AND f.part='film' AND f.status='identity_disagreement')";
// The Films whose due work is justified: the control predicate while the universal flag is on, an enabled membership while it is off.
export const justifiedFilms=universal=>universal?UNIVERSAL_SQL:'s.film_id IN (SELECT m.film_id FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope=m.scope AND c.enabled=1)';
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const instant=value=>{if(typeof value!=='string'||!ISO.test(value))throw failed('film_person_invalid');return value;};
const marks=list=>list.map(()=>'?').join(',');
const absentTable=error=>/no such table/i.test(String(error?.cause?.message||error?.message||error));
const db=env=>{const handle=database(env);if(!handle)throw failed('film_person_unavailable');return handle;};
const batch=async(env,statements)=>{
 const handle=db(env);
 try{return await handle.batch(statements.map(([sql,params])=>handle.prepare(sql).bind(...params)));}
 catch(error){throw failed('film_person_unavailable',error);}
};

// ---- control ----
// -> {state, generation, revision, updatedAt, updatedBy, present}. An absent row or an absent table is `inactive`: the producer does nothing.
export async function readControl(env){
 try{
  const row=await one(db(env),'SELECT state,generation,revision,updated_at,updated_by FROM catalog_enrichment_control WHERE id=1');
  if(!row)return {present:false,state:'inactive',generation:0,revision:0,updatedAt:null,updatedBy:null};
  return {present:true,state:row.state,generation:Number(row.generation),revision:Number(row.revision),updatedAt:row.updated_at,updatedBy:row.updated_by};
 }catch(error){
  if(absentTable(error))return {present:false,state:'inactive',generation:0,revision:0,updatedAt:null,updatedBy:null,tables:false};
  throw failed('film_person_unavailable',error);
 }
}
// One function for the three operations (decision 6). `expectedRevision` is the compare-and-swap: a stale request changes nothing and says so. Every applied change raises generation and revision. The answer is read back:
// {outcome:'applied'|'rejected'|'uncertain', control}. `uncertain` means the write was sent and the readback failed (the route answers 503 with outcome unknown).
const TRANSITION={activate:['inactive','active'],pause:['active','paused'],resume:['paused','active']};
export async function changeControl(env,{action,expectedRevision,by,at,allowActivate=false}){
 const rule=TRANSITION[action];
 if(!rule||!Number.isInteger(expectedRevision)||expectedRevision<0||typeof by!=='string'||!by||by.length>200)throw failed('film_person_invalid');
 instant(at);
 // Activation is an owner production operation (C2): the pause and resume entry points never reach it.
 if(action==='activate'&&allowActivate!==true)throw failed('catalog_enrichment_activation_not_allowed');
 const current=await readControl(env);
 if(current.tables===false)throw failed('catalog_enrichment_schema_missing');
 if(current.revision!==expectedRevision||current.state!==rule[0]&&!(action==='activate'&&!current.present))return {outcome:'rejected',control:current};
 const statements=[];
 if(!current.present)statements.push(["INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,?,?) ON CONFLICT(id) DO NOTHING",[at,by]]);
 const base=current.present?current.revision:1,generation=current.present?current.generation:0;
 statements.push(["UPDATE catalog_enrichment_control SET state=?,generation=generation+1,revision=revision+1,updated_at=?,updated_by=? WHERE id=1 AND state=? AND revision=?",[rule[1],at,by,rule[0],base]]);
 try{await batch(env,statements);}catch(error){
  if(/catalog_enrichment_control_transition/.test(String(error?.cause?.message||error?.message)))return {outcome:'rejected',control:await readControl(env)};
  throw error;
 }
 let after;
 try{after=await readControl(env);}catch{return {outcome:'uncertain',control:null};}
 return {outcome:after.revision>base&&after.state===rule[1]&&after.generation>generation?'applied':'rejected',control:after};
}
export const pauseControl=(env,input)=>changeControl(env,{...input,action:'pause'});
export const resumeControl=(env,input)=>changeControl(env,{...input,action:'resume'});
export const activateControl=(env,input)=>changeControl(env,{...input,action:'activate',allowActivate:true});
// The universal flag flip (AIR-814 D6 preparation; ADR 0244 decision 9). The ONLY writer of
// `catalog_enrichment_control.universal_enabled`: no runtime path calls it (the drain reads the flag per pick),
// so flipping it is an owner operation executed through the thin production operator, never a side effect of a
// deploy or a route. It is the `changeControl` CAS shape with the flag as the changed fact: the control must be
// present at exactly `expectedRevision`, the flip bumps generation AND revision (the 0047 transition trigger
// refuses anything else, fencing every in-flight batch of the older generation), and the result is proved.
// The STORED flag (raw column) and the EFFECTIVE eligibility (`readUniversal`: active AND flag) are different
// facts and are reported apart: every decision and every proof here reads the raw column through `readRawFlag`,
// never the effective predicate. Enabling requires an `active` control (an enable under a pause would be a stored
// promise nobody approved, and a paused control with the flag already on is not an operational success);
// clearing is allowed from `active` or `paused` (the rollback stays available while paused).
// -> {outcome:'applied'|'noop'|'rejected'|'uncertain', reason?, control, stored, universal}.
//   applied   the exact flip is proved: raw flag = requested, revision and generation exactly +1, actor = `by`.
//   noop      raw flag already = requested (and, for an enable, the control is active). Nothing was written.
//   rejected  only a PROVEN no-effect refusal: the control row is unchanged after the refusal.
//   uncertain the write was sent and its result cannot be proved (readback failed, or the control moved on).
const readRawFlag=async env=>{
 const row=await one(db(env),'SELECT state,generation,revision,updated_by,universal_enabled FROM catalog_enrichment_control WHERE id=1');
 return row?{present:true,state:row.state,generation:Number(row.generation),revision:Number(row.revision),updatedBy:row.updated_by,stored:Number(row.universal_enabled)}:{present:false};
};
export async function setUniversalEnabled(env,{enabled,expectedRevision,by,at}){
 if(typeof enabled!=='boolean'||!Number.isInteger(expectedRevision)||expectedRevision<0||typeof by!=='string'||!by||by.length>200)throw failed('film_person_invalid');
 instant(at);
 const universal=await readUniversal(env);
 if(universal.schema!=='present')return {outcome:'rejected',reason:'universal_schema_'+universal.schema,control:null,stored:null,universal};
 const current=await readRawFlag(env);
 if(!current.present)return {outcome:'rejected',reason:'control_absent',control:current,stored:null,universal};
 const want=enabled?1:0;
 if(current.stored===want){
  if(enabled&&current.state!=='active')return {outcome:'rejected',reason:'control_not_active',control:current,stored:current.stored,universal};
  return {outcome:'noop',control:current,stored:current.stored,universal};
 }
 if(enabled&&current.state!=='active')return {outcome:'rejected',reason:'control_not_active',control:current,stored:current.stored,universal};
 if(current.revision!==expectedRevision)return {outcome:'rejected',reason:'revision_moved',control:current,stored:current.stored,universal};
 const statements=[["UPDATE catalog_enrichment_control SET universal_enabled=?,generation=generation+1,revision=revision+1,updated_at=?,updated_by=? WHERE id=1 AND state IN ('active','paused') AND revision=? AND universal_enabled<>?",[want,at,by,expectedRevision,want]]];
 let refused=false;
 try{await batch(env,statements);}catch(error){
  if(!/catalog_enrichment_control_transition/.test(String(error?.cause?.message||error?.message)))throw error;
  refused=true;
 }
 let after;
 try{after=await readRawFlag(env);}catch{return {outcome:'uncertain',control:null,stored:null,universal:null};}
 const unchanged=after.present&&after.revision===current.revision&&after.generation===current.generation&&after.stored===current.stored;
 if(refused||unchanged){
  // A proven no-effect refusal: the row is exactly what the refusal found. (A batch that returned without a refusal but left the row unchanged lost its CAS: the same proof.)
  if(unchanged)return {outcome:'rejected',reason:refused?'transition_refused':'revision_moved',control:after,stored:after.stored,universal:await readUniversal(env).catch(()=>null)};
  return {outcome:'uncertain',control:after,stored:after.present?after.stored:null,universal:null};
 }
 const exact=after.present&&after.stored===want&&after.revision===current.revision+1&&after.generation===current.generation+1&&after.updatedBy===by;
 const afterUniversal=await readUniversal(env).catch(()=>null);
 return {outcome:exact?'applied':'uncertain',control:after,stored:after.present?after.stored:null,universal:afterUniversal};
}

// ---- lease (one `projection_run` row, a fresh random lease id per acquisition) ----
// -> {acquired:true, leaseId, until} or {acquired:false}. The row is taken only when free or expired, by one conditional upsert, and read back to prove it is ours.
// ADR 0247 decision 1: the SAME conditional statement that takes the lease advances `projection_run.attempt_gen`, so the generation exists exactly when the lease was taken. The statement is chosen BEFORE it is issued by a read-only
// schema probe (a column check, not an attempted write), so a schema without the column runs the legacy statement and never produces an expected SQL failure that would be counted into the tick's failure telemetry; the legacy result
// carries no generation (`attemptGen: null`). An unreadable probe fails the acquire (never a guess). A lost reply on the advancing statement gives no generation: the caller reads none and reports a missing observation.
export async function acquireLease(env,{leaseId,now,ttlMs=LEASE_TTL_MS}){
 if(typeof leaseId!=='string'||leaseId.length<8||leaseId.length>100)throw failed('film_person_invalid');
 instant(now);
 const until=new Date(Date.parse(now)+ttlMs).toISOString();
 const legacy=["INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES (?,?,?,?) ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until,started_at=excluded.started_at WHERE projection_run.lease_id IS NULL OR projection_run.lease_until<=?",[LEASE_PROJECTION,leaseId,until,now,now]];
 // The generation comes ONLY from this statement's own RETURNING row: a repeat with the same live lease id takes nothing (the WHERE is false), returns no row and so yields no generation.
 const advancing=["INSERT INTO projection_run (projection,lease_id,lease_until,started_at,attempt_gen) VALUES (?,?,?,?,1) ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until,started_at=excluded.started_at,attempt_gen=COALESCE(projection_run.attempt_gen,0)+1 WHERE projection_run.lease_id IS NULL OR projection_run.lease_until<=? RETURNING attempt_gen",[LEASE_PROJECTION,leaseId,until,now,now]];
 let gen=null,ambiguous=null;
 const handle=db(env);
 const hasGen=Number((await one(handle,"SELECT COUNT(*) AS n FROM pragma_table_info('projection_run') WHERE name='attempt_gen'",[]))?.n)>0;
 if(!hasGen)await batch(env,[legacy]);
 else{
  try{
   const row0=await handle.prepare(advancing[0]).bind(...advancing[1]).first();
   const value=row0?.attempt_gen;
   gen=Number.isInteger(value)&&value>=1?value:null;
  }catch(error){ambiguous=error;} // the reply may be lost after a commit: the lease read-back below decides, and a lost reply is a missing generation, never a guess
 }
 let row;
 try{row=await one(db(env),'SELECT lease_id,lease_until FROM projection_run WHERE projection=?',[LEASE_PROJECTION]);}
 catch(error){throw ambiguous||error;}
 if(row?.lease_id!==leaseId){if(ambiguous)throw ambiguous;return {acquired:false};}
 return {acquired:true,leaseId,until:row.lease_until,attemptGen:ambiguous?null:gen};
}
// Extends our own live lease only (a step renews before it starts). -> boolean
export async function renewLease(env,{leaseId,now,ttlMs=LEASE_TTL_MS}){
 instant(now);
 const until=new Date(Date.parse(now)+ttlMs).toISOString();
 await batch(env,[["UPDATE projection_run SET lease_until=? WHERE projection=? AND lease_id=? AND lease_until>?",[until,LEASE_PROJECTION,leaseId,now]]]);
 return (await one(db(env),'SELECT lease_until FROM projection_run WHERE projection=? AND lease_id=?',[LEASE_PROJECTION,leaseId]))?.lease_until===until;
}
// Releases by compare-and-swap on our lease id (a handover). The row stays; the lease is simply free.
export async function releaseLease(env,{leaseId,now}){
 instant(now);
 const before=await one(db(env),'SELECT lease_id FROM projection_run WHERE projection=?',[LEASE_PROJECTION]);
 if(before?.lease_id!==leaseId)return false;
 await batch(env,[["UPDATE projection_run SET lease_id=NULL,lease_until=NULL,finished_at=? WHERE projection=? AND lease_id=?",[now,LEASE_PROJECTION,leaseId]]]);
 return (await one(db(env),'SELECT lease_id FROM projection_run WHERE projection=?',[LEASE_PROJECTION]))?.lease_id==null;
}

// ---- the inbox: emit (code emitter) ----
// A code emitter appends its signal in the same batch as the change it reports: this returns the ONE statement. A digest-carrying signal re-arms only when `cause_digest` differs from the stored one, so an identical
// observation writes nothing and wakes nothing.
export function emitStatement({kind,subject,source='',part='',digest=null,cause=null,at}){
 instant(at);
 if(!['admitted','anchor_changed','source_changed','protection_released'].includes(kind)||typeof subject!=='string'||!subject)throw failed('film_person_invalid');
 return [`INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,cause_digest,cause_ref,armed_at,attempts) VALUES (?,?,?,?,1,0,'pending',?,?,?,0) ON CONFLICT (kind,subject,source,part) DO UPDATE SET version=version+1,state='pending',cause_digest=excluded.cause_digest,cause_ref=excluded.cause_ref,armed_at=excluded.armed_at,attempts=0,last_error=NULL,retry_at=NULL WHERE enrichment_signal.cause_digest IS NOT excluded.cause_digest OR excluded.cause_digest IS NULL`,[kind,subject,source,part,digest,cause,at]];
}

export const UPGRADE_CAUSE='language_upgrade';
export async function provenanceEnforcing(handle){
 try{const row=await one(handle,'SELECT mode FROM film_metadata_provenance_control WHERE id=1');return row?.mode==='enforce';}
 catch(error){if(/no such table/i.test(String(error?.cause?.message||error?.message||error)))return false;throw error;}
}
// ADR 0224 (AIR-633): the GUARDED emission of the deferred language upgrade. The signal is published only inside the producer's own fence (`guard`: lease, control generation, the resolved identity, the anchor set and the Film's plan epoch)
// AND only while the provenance mode and revision the plan read are still the stored ones and the mode is not `enforce` (so a stale fetch, a lost lease, an anchor correction or a mode change publishes nothing). The re-arm rule is the one of
// `emitStatement` (a new cause digest re-arms, an identical one does not). -> [sql, params]; the caller reads the signal back to learn whether the publication holds.
export function emitUpgradeStatement({subject,digest,at,guard,mode,revision,universal=false}){
 instant(at);
 if(typeof subject!=='string'||!subject||!/^[0-9a-f]{64}$/.test(String(digest))||!guard||typeof guard.sql!=='string'||!['off','hold'].includes(mode)||!Number.isInteger(revision))throw failed('film_person_invalid');
 const justification=universal?{sql:UNIVERSAL_SQL,params:[]}:{sql:MEMBER_SQL,params:[subject]};
 return [`INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,cause_digest,cause_ref,armed_at,attempts) SELECT 'source_changed',?,'','core',1,0,'pending',?,'${UPGRADE_CAUSE}',?,0 WHERE ${guard.sql} AND EXISTS (SELECT 1 FROM film_metadata_provenance_control WHERE id=1 AND mode=? AND revision=?) AND ${justification.sql} ON CONFLICT (kind,subject,source,part) DO UPDATE SET version=version+1,state='pending',cause_digest=excluded.cause_digest,cause_ref=excluded.cause_ref,armed_at=excluded.armed_at,attempts=0,last_error=NULL,retry_at=NULL WHERE enrichment_signal.cause_digest IS NOT excluded.cause_digest`,[subject,digest,at,...guard.params,mode,revision,...justification.params]];
}

// ---- runnable signals ----
// A signal is runnable when it is pending, its scope is enabled (an `admitted` signal) or some enabled membership of its Film exists (the others), it is RESOLVED (its Film exists) and its retry is due. Held (disabled
// scope), unresolved and backed-off signals are not runnable, so they cannot keep a run spinning or cancel a park. -> [{kind, subject, source, part, version, filmId}]
export async function runnableSignals(env,{now,limit=50,universal=null,backedOff=false}){
 instant(now);
 const handle=db(env);
 // `backedOff` is the SAME eligibility with the retry reversed (a failed consume waiting for its retry time): the wake time of a park, so a signal that can never run is never a due time.
 const retryClause=backedOff?'(s.retry_at IS NOT NULL AND s.retry_at>?)':'(s.retry_at IS NULL OR s.retry_at<=?)',order=backedOff?'s.retry_at':'s.armed_at';
 // AIR-811: `universal` is resolved here when the caller did not; an old schema or an unreadable control reads as off.
 const on=universal===null?(await readUniversal(env)).enabled:universal===true;
 // ADR 0224 (AIR-633): a `language_upgrade` signal stays pending, and held, until the provenance mode is `enforce` (schema absent reads as not enforcing)
 const enforcing=await provenanceEnforcing(handle);
 // Eligibility is decided in SQL BEFORE the window: a signal whose source has no enabled scope is not a candidate, so held heads can never fill the LIMIT and hide runnable signals behind them.
 const sources=Object.keys(SOURCE_SCOPES).filter(source=>(SOURCE_SCOPES[source]||[]).length);
 const eligible=[...sources.map(source=>`(s.source=? AND s.part='' AND EXISTS (SELECT 1 FROM catalog_enrichment_scope c WHERE c.enabled=1 AND c.scope IN (${marks(SOURCE_SCOPES[source])})))`),...PART_SCOPES.map(()=>"(s.part=? AND EXISTS (SELECT 1 FROM catalog_enrichment_scope c WHERE c.enabled=1 AND c.scope=?))")].join(' OR ')||'0';
 const eligibleParams=[...sources.flatMap(source=>[source,...SOURCE_SCOPES[source]]),...PART_SCOPES.flatMap(scope=>[scope,scope])];
 const admitted=await many(handle,`SELECT s.kind,s.subject,s.source,s.part,s.version,s.cause_digest AS digest,s.cause_ref AS cause_ref,e.film_id AS film_id,s.retry_at AS retry_at,s.armed_at AS armed_at FROM enrichment_signal s JOIN film_external_id e ON e.scheme='tmdb' AND e.value=substr(s.subject,6) AND e.trusted=1 AND e.conflicting=0 WHERE s.kind='admitted' AND s.state='pending' AND s.acked_version<s.version AND s.subject LIKE 'tmdb:%' AND ${retryClause} AND (${eligible}) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=e.film_id) ORDER BY ${order} LIMIT ?`,[now,...eligibleParams,limit]);
 // AIR-811 (decision 4): `present` is selected with NO scope join and no `tmdb` claim, only while the universal flag is on: the Film exists and is not redirected, the retry is due. With the flag off it stays pending (an older
 // Worker never selects it without an enabled membership either, so nothing is acknowledged without effect). The other kinds then need the control predicate instead of a membership (a LID-only Film must reopen on its anchor change).
 const present=on?await many(handle,`SELECT s.kind,s.subject,s.source,s.part,s.version,s.cause_digest AS digest,s.cause_ref AS cause_ref,s.subject AS film_id,s.retry_at AS retry_at,s.armed_at AS armed_at FROM enrichment_signal s WHERE s.kind='present' AND s.state='pending' AND s.acked_version<s.version AND ${retryClause} AND EXISTS (SELECT 1 FROM film f WHERE f.id=s.subject) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.subject) ORDER BY ${order} LIMIT ?`,[now,limit]):[];
 const justified=on?`EXISTS (SELECT 1 FROM film f WHERE f.id=s.subject) AND ${UNIVERSAL_SQL}`:'EXISTS (SELECT 1 FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope=m.scope AND c.enabled=1 WHERE m.film_id=s.subject)';
 const others=await many(handle,`SELECT s.kind,s.subject,s.source,s.part,s.version,s.cause_digest AS digest,s.cause_ref AS cause_ref,s.subject AS film_id,s.retry_at AS retry_at,s.armed_at AS armed_at FROM enrichment_signal s WHERE s.kind NOT IN ('admitted','present') AND s.state='pending' AND s.acked_version<s.version AND ${retryClause} AND (s.cause_ref IS NOT 'language_upgrade' OR ?=1) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.subject) AND ${justified} ORDER BY ${order} LIMIT ?`,[now,enforcing?1:0,limit]);

 return [...admitted,...present,...others].map(row=>({kind:row.kind,subject:row.subject,source:row.source,part:row.part,version:Number(row.version),digest:row.digest??null,cause:row.cause_ref??null,filmId:row.film_id,retryAt:row.retry_at??null,armedAt:row.armed_at??null}));
}

// ---- guarded consumption ----
// ONE condition, repeated verbatim in every effect and in the acknowledgement. `scopes`: the scopes whose enabled flag justifies the effect (admitted: the source's scopes); for the other kinds `filmId` selects "at least
// one enabled membership of the Film" instead.
// The RESOLVED IDENTITY is part of the guard: an `admitted` effect still names the Film that holds the trusted, non-conflicting tmdb claim at commit time and that Film is not redirected; any other effect names a Film that still
// exists and is not redirected. A claim that moved, a merge or a retirement after the signal was read therefore applies nothing and leaves the newest version pending.
function identityGuard(signal){
 const filmId=signal.filmId||signal.subject;
 if(signal.kind==='admitted'){
  const value=String(signal.subject).startsWith('tmdb:')?String(signal.subject).slice(5):'';
  return {sql:"EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)",params:[filmId,value,filmId]};
 }
 return {sql:'EXISTS (SELECT 1 FROM film WHERE id=?) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)',params:[filmId,filmId]};
}
export function consumeGuard({signal,generation,leaseId,now,scopes=null,universal=false}){
 const lease=leaseGuard(leaseId,now),control=controlGuard(generation),identity=identityGuard(signal);
 // AIR-811 (decision 4): the universal justification is the ACTIVE control with the flag on, evaluated at commit in every effect and in the acknowledgement. `present` has no other justification; the other kinds accept it
 // in place of a membership. The scoped `admitted` kind is unchanged.
 const filmOf=signal.filmId||signal.subject;
 const justification=scopes?{sql:`EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE enabled=1 AND scope IN (${marks(scopes)}))`,params:[...scopes]}
  :signal.kind==='present'?{sql:UNIVERSAL_SQL,params:[]}
  :universal?{sql:UNIVERSAL_SQL,params:[]}
  :{sql:MEMBER_SQL,params:[filmOf]};
 // ADR 0224 (AIR-633): a deferred `language_upgrade` signal is applied, and acknowledged, ONLY while the provenance mode is `enforce` AT COMMIT (the same guard is repeated in every effect and in the ack): a signal selected under
 // enforce and consumed after a switch to hold therefore does nothing and stays pending. A schema without the control table cannot satisfy it (fail closed); ordinary signals are unchanged.
 const upgrade=signal.cause===UPGRADE_CAUSE?{sql:" AND EXISTS (SELECT 1 FROM film_metadata_provenance_control WHERE id=1 AND mode='enforce')",params:[]}:{sql:'',params:[]};
 const sql=`(EXISTS (SELECT 1 FROM enrichment_signal WHERE kind=? AND subject=? AND source=? AND part=? AND state='pending' AND version=? AND acked_version<?) AND ${control.sql} AND ${lease.sql} AND ${justification.sql} AND ${identity.sql}${upgrade.sql})`;
 return {sql,params:[signal.kind,signal.subject,signal.source??'',signal.part??'',signal.version,signal.version,...control.params,...lease.params,...justification.params,...identity.params,...upgrade.params]};
}
// The effect statements of one signal kind, each `WHERE <guard>`; the acknowledgement is appended last by `consumeSignal`.
// admitted: the retained membership and the Film's state row. The other kinds reopen work: the Film's `plan_epoch` and, once, the `refresh_epoch` of the affected rows (every row for an anchor change, the part for a protection
// release, the part and source for a verified source change whose digest is not the one the part applied); an `identity_disagreement` is lifted by an anchor change.
export function effectStatements({signal,guard,at}){
 const G=guard.sql,params=()=>[...guard.params];
 const filmId=signal.filmId||signal.subject;
 // AIR-811 (decision 4): `present` writes ONLY the Film's anchor-check state row (the existing guarded INSERT OR IGNORE); no member row is written. A Film that already has the row keeps it untouched.
 if(signal.kind==='present')return [[`INSERT OR IGNORE INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at,plan_epoch) SELECT ?,'film','*',0,'active','check_anchors',?,?,0 WHERE ${G}`,[filmId,at,at,...params()]]];
 if(signal.kind==='admitted'){
  const scopes=signalScopes(signal);
  return [
   [`INSERT OR IGNORE INTO catalog_enrichment_member (film_id,scope,admitted_at,signal_key) SELECT ?,scope,?,? FROM catalog_enrichment_scope WHERE enabled=1 AND scope IN (${marks(scopes)}) AND ${G} ORDER BY CASE scope ${scopes.map((_,i)=>`WHEN ? THEN ${i}`).join(' ')} END LIMIT 1`,[filmId,at,[signal.kind,signal.subject,signal.source,signal.part].join('|'),...scopes,...params(),...scopes]],
   [`INSERT OR IGNORE INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at,plan_epoch) SELECT ?,'film','*',0,'active','check_anchors',?,?,0 WHERE ${G}`,[filmId,at,at,...params()]],
  ];
 }
 // A verified source change reopens only what its digest says is stale. The part rows it can touch exclude `not_applicable` (a superseded credits slot, the other credit source, a source with no typed title: none is stale), and the Film's
// plan epoch is raised only when at least one such row WOULD reopen, so a signal that finds every relevant version equal and complete changes nothing.
 const sourceChange=signal.kind==='source_changed';
 const statuses=sourceChange?"'complete','complete_with_gaps','needs_attention','deferred_repair','identity_disagreement','due'":"'complete','complete_with_gaps','needs_attention','deferred_repair','identity_disagreement','not_applicable','due'";
 const stale=sourceChange?" AND EXISTS (SELECT 1 FROM catalog_enrichment_state r WHERE r.film_id=? AND r.part=? AND r.part<>'film' AND (r.source=? OR ?='') AND r.status IN ("+statuses+") AND NOT (r.source_version IS ? AND r.status IN ('complete','complete_with_gaps')))":'';
 const staleParams=sourceChange?[filmId,signal.part||'core',signal.source,signal.source,signal.digest??null]:[];
 const out=[[`UPDATE catalog_enrichment_state SET plan_epoch=plan_epoch+1,updated_at=?${signal.kind==='anchor_changed'?",status='active',reason='check_anchors'":''} WHERE film_id=? AND part='film' AND source='*'${stale} AND ${G}`,[at,filmId,...staleParams,...params()]]];
 const reopen=(where,extra=[])=>[`UPDATE catalog_enrichment_state SET refresh_epoch=refresh_epoch+1,status='due',failures=0,retry_at=NULL,reason=CASE WHEN reason='owner_blocked' THEN NULL ELSE reason END,expected_json=CASE WHEN part='credits' THEN NULL ELSE expected_json END,updated_at=? WHERE film_id=? AND part<>'film' AND status IN (${statuses}) AND ${where} AND ${G}`,[at,filmId,...extra,...params()]];
 if(signal.kind==='anchor_changed')out.push(reopen("status<>'complete'"));
 else if(signal.kind==='protection_released')out.push(reopen('part=?',[signal.part==='metadata'?'core':signal.part]));
 else if(signal.kind==='source_changed'){
  // dropped without a fetch only when the applied source_version equals the digest AND the part is complete for that version
  out.push(reopen("part=? AND (source=? OR ?='') AND NOT (source_version IS ? AND status IN ('complete','complete_with_gaps'))",[signal.part||'core',signal.source,signal.source,signal.digest??null]));
 }
 return out;
}
// The acknowledgement, last, with the SAME full guard.
export function ackStatement({signal,guard}){
 return [`UPDATE enrichment_signal SET acked_version=?,state='consumed',attempts=0,last_error=NULL,retry_at=NULL WHERE kind=? AND subject=? AND source=? AND part=? AND version=? AND acked_version<? AND ${guard.sql}`,[signal.version,signal.kind,signal.subject,signal.source??'',signal.part??'',signal.version,signal.version,...guard.params]];
}
// Consumes one signal. `plan` carries what the planner read: {generation, leaseId, now}. -> {consumed:true} or {consumed:false, reason}. The batch is one transaction; a failed batch changes nothing, records the failure
// with the next retry and never blocks another signal.
export async function consumeSignal(env,{signal,generation,leaseId,now,universal:selected=null}){
 instant(now);
 const scopes=signal.kind==='admitted'?signalScopes(signal):null;
 if(signal.kind==='admitted'&&!scopes.length)return {consumed:false,reason:'no_scope'};
 // AIR-811: the universal flag is read once here for the guard; `present` is consumed only while it is on (the guard repeats it at commit)
 const capability=await readUniversal(env);
 // an unknown capability never selects the legacy guard; a mode that differs from the one the pick selected is refused, never silently switched
 if(capability.schema==='malformed'||capability.schema==='unavailable')return {consumed:false,reason:'universal_'+capability.schema};
 const universal=capability.enabled;
 if(selected!==null&&selected!==universal)return {consumed:false,reason:'mode_mismatch'};
 if(signal.kind==='present'&&!universal)return {consumed:false,reason:'universal_off'};
 const seen=await one(db(env),'SELECT acked_version FROM enrichment_signal WHERE kind=? AND subject=? AND source=? AND part=?',[signal.kind,signal.subject,signal.source??'',signal.part??'']);
 if(seen&&Number(seen.acked_version)>=signal.version)return {consumed:false,reason:'already_consumed'};
 const guard=consumeGuard({signal,generation,leaseId,now,scopes,universal});
 const statements=[...effectStatements({signal,guard,at:now}),ackStatement({signal,guard})];
 try{await batch(env,statements);}
 catch(error){
  await recordFailure(env,{signal,now,error}).catch(()=>{});
  return {consumed:false,reason:'batch_failed'};
 }
 const row=await one(db(env),'SELECT acked_version,version FROM enrichment_signal WHERE kind=? AND subject=? AND source=? AND part=?',[signal.kind,signal.subject,signal.source??'',signal.part??'']);
 return Number(row?.acked_version)>=signal.version?{consumed:true}:{consumed:false,reason:'guarded_out'};
}
// A failed consumption stays pending with attempts, the error class and the next retry (the ADR 0098 tiers: 1, 5, 15 and 60 minutes, then hourly).
const RETRY_MIN=[1,5,15,60];
// The failure is recorded ONLY against the exact version that was observed: a stale failure must not back off a fresher event (the re-arm resets attempts and retry).
export async function recordFailure(env,{signal,now,error}){
 const handle=db(env);
 const row=await one(handle,'SELECT attempts FROM enrichment_signal WHERE kind=? AND subject=? AND source=? AND part=? AND version=?',[signal.kind,signal.subject,signal.source??'',signal.part??'',signal.version]);
 if(!row)return;
 const attempts=Number(row?.attempts??0)+1;
 const retryAt=new Date(Date.parse(now)+RETRY_MIN[Math.min(attempts-1,RETRY_MIN.length-1)]*60000).toISOString();
 const code=String(error?.code||error?.cause?.code||'consume_failed').replace(/[^a-z0-9_]/gi,'_').slice(0,80);
 await handle.prepare('UPDATE enrichment_signal SET attempts=?,last_error=?,retry_at=? WHERE kind=? AND subject=? AND source=? AND part=? AND version=? AND state=\'pending\'').bind(attempts,code,retryAt,signal.kind,signal.subject,signal.source??'',signal.part??'',signal.version).run();
}

// ---- the moot rule (AIR-811, ADR 0244 decision 9, "redirects and merges") ----
// A `present` signal whose Film was merged away is NOT runnable (the identity guard refuses a redirected subject and the pick never selects it). Left alone it would stay pending for ever and be read as outstanding work, so a
// guarded statement closes it: the acknowledgement of exactly the observed version, only while the Film is still redirected, the control is active at the plan's generation, the lease is live and the flag is on. The survivor's
// own `check_anchors` row is created by the merge writer, so no effect is needed. -> {closed, remaining}
export async function mootPresent(env,{generation,leaseId,now,limit=50}){
 instant(now);
 if(!(await readUniversal(env)).enabled)return {closed:0,remaining:0,off:true};
 const rows=await many(db(env),"SELECT s.subject AS subject,s.version AS version FROM enrichment_signal s WHERE s.kind='present' AND s.state='pending' AND s.acked_version<s.version AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.subject) LIMIT ?",[limit]);
 if(!rows.length)return {closed:0,remaining:0};
 const lease=leaseGuard(leaseId,now),control=controlGuard(generation);
 const statements=rows.map(row=>[`UPDATE enrichment_signal SET acked_version=?,state='consumed',attempts=0,last_error=NULL,retry_at=NULL WHERE kind='present' AND subject=? AND source='' AND part='' AND version=? AND acked_version<? AND state='pending' AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=?) AND ${control.sql} AND ${lease.sql} AND ${UNIVERSAL_SQL}`,[row.version,row.subject,row.version,row.version,row.subject,...control.params,...lease.params]]);
 try{await batch(env,statements);}catch{return {closed:0,remaining:rows.length,failed:true};}
 const left=await one(db(env),"SELECT COUNT(*) AS n FROM enrichment_signal s WHERE s.kind='present' AND s.state='pending' AND s.acked_version<s.version AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.subject)");
 const remaining=Number(left?.n??0);
 return {closed:Math.max(0,rows.length-remaining),remaining};
}

// Pending `present` signals of merged-away Films: runnable moot work (closed by `mootPresent`), so a park or retire re-check must not ignore them. -> count (bounded read)
export async function mootPending(env){
 try{return Number((await one(db(env),"SELECT COUNT(*) AS n FROM (SELECT 1 FROM enrichment_signal s WHERE s.kind='present' AND s.state='pending' AND s.acked_version<s.version AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.subject) LIMIT 1)"))?.n??0);}
 catch{return 0;}
}
// ---- the bounded catch-up (AIR-811, ADR 0244 decision 8; node D5a, INERT) ----
// ONE control row (`catalog_enrichment_catchup`, created by the staged migration, EMPTY) drives a keyset pass over `film` in pages of the existing window. For each page, in ONE batch whose every statement carries the same guard
// (control active at the plan's generation, live lease, flag on, the catch-up row open at exactly the revision and cursor the page was read at), it
//   (1) seeds the Film's `film` state row (`active`, `check_anchors`) where absent;
//   (2) reopens a SETTLED Film row whose planner-recorded applicable source lacks its first part row (the existing planner then creates the missing rows: a reopen is the same `plan_epoch + 1` / `check_anchors` marker the
//       anchor signal uses, so no new planner behaviour is added; the planner does not re-plan on its own when only the rows are missing, which is why the catch-up reopens it);
//   (3) un-holds `held = 1` rows of the page;
//   and advances the cursor LAST. A pass ends when the keyset is exhausted; the pass CLOSES only with residual zero (no Film without its `film` row, no missing applicable part, no `held = 1`) and a trigger witness taken
//   no later than the pass start (so a Film created while the pass ran was signalled by the `present` trigger). An unresolved pass restarts as a new pass after a pause; reopening a closed row is the reactivation path.
// While the row is open the indexed anti-join `seedAhead` covers an un-enriched Watchlist Film and the Films of unsettled ADR 0232 occurrences AHEAD of the pass.
export const CATCHUP_WINDOW=50;
export const CATCHUP_PAUSE_MS=15*60000;
const CATCHUP_TRIGGER="EXISTS (SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='catalog_enrichment_film_present' AND tbl_name='film')";
const NO_FILM_ROW="SELECT 1 FROM film f WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state s WHERE s.film_id=f.id AND s.part='film' AND s.source='*' AND s.slot=0)";
const HELD_ROW="SELECT 1 FROM catalog_enrichment_state s WHERE s.held=1 AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.film_id)";
// The parts the producer creates (slot 0) for an applicable source: core, credits and localization for letterboxd and tmdb, localization for wikidata (catalog-enrichment-producer.js, the need list of the second pass).
const EXPECTED_PARTS="SELECT column1 AS source,column2 AS part FROM (VALUES ('letterboxd','core'),('letterboxd','credits'),('letterboxd','localization'),('tmdb','core'),('tmdb','credits'),('tmdb','localization'),('wikidata','localization'))";
const applicabilityKnown=alias=>`(CASE WHEN COALESCE(json_valid(${alias}.film_json),0)=1 THEN COALESCE(json_type(${alias}.film_json,'$.applicable'),'') ELSE '' END)='array'`;
// UNREADY: the recorded applicability is unknown (no film_json, malformed, not an array: the planner has not derived it, so coverage cannot be proven) OR an applicable source lacks the first row of a part the producer creates for it.
// A row that exists is never missing, whatever its status (a typed `not_applicable` or terminal part is a recorded outcome, not an absence).
// The recorded applicability must also MATCH the current planner derivation (`applicableSources`: letterboxd with a trusted non-conflicting letterboxd claim, tmdb and wikidata with a trusted non-conflicting tmdb claim): an empty,
// stale or wrong-element array is unproven coverage, never a known empty set.
const STALE_APPLICABILITY=alias=>`EXISTS (SELECT 1 FROM (SELECT column1 AS source,column2 AS scheme FROM (VALUES ('letterboxd','letterboxd'),('tmdb','tmdb'),('wikidata','tmdb'))) v WHERE EXISTS (SELECT 1 FROM film_external_id c WHERE c.film_id=${alias}.film_id AND c.scheme=v.scheme AND c.trusted=1 AND c.conflicting=0) IS NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN ${applicabilityKnown(alias)} THEN ${alias}.film_json ELSE '{}' END,'$.applicable') y WHERE y.value=v.source))`;
// The recorded ANCHOR VALUES (`film_json.anchors`, written with the digest at every anchor check) must equal the Film's current trusted non-conflicting claims: the same source set under a changed anchor value is a stale plan, and a
// source-level `not_applicable` row (written when the source left the plan) of a source that is applicable now is unscheduled work. A part-level typed verdict is neither.
const STALE_ANCHORS=alias=>`EXISTS (SELECT 1 FROM (SELECT column1 AS scheme FROM (VALUES ('letterboxd'),('tmdb'))) v WHERE COALESCE(json_extract(CASE WHEN ${applicabilityKnown(alias)} THEN ${alias}.film_json ELSE '{}' END,'$.anchors.'||v.scheme),'') IS NOT COALESCE((SELECT c.value FROM film_external_id c WHERE c.film_id=${alias}.film_id AND c.scheme=v.scheme AND c.trusted=1 AND c.conflicting=0 LIMIT 1),''))`;
const STALE_NOT_APPLICABLE=alias=>`EXISTS (SELECT 1 FROM json_each(CASE WHEN ${applicabilityKnown(alias)} THEN ${alias}.film_json ELSE '{}' END,'$.applicable') x JOIN catalog_enrichment_state p ON p.film_id=${alias}.film_id AND p.source=x.value AND p.part<>'film' AND p.status='not_applicable' AND p.reason='source_not_applicable')`;
const missingExpr=alias=>`(NOT ${applicabilityKnown(alias)} OR ${STALE_APPLICABILITY(alias)} OR ${STALE_ANCHORS(alias)} OR ${STALE_NOT_APPLICABLE(alias)} OR EXISTS (SELECT 1 FROM json_each(CASE WHEN ${applicabilityKnown(alias)} THEN ${alias}.film_json ELSE '{}' END,'$.applicable') x JOIN (${EXPECTED_PARTS}) e ON e.source=x.value WHERE NOT EXISTS (SELECT 1 FROM catalog_enrichment_state p WHERE p.film_id=${alias}.film_id AND p.part=e.part AND p.source=e.source AND p.slot=0)))`;
const SETTLED_FILM_ROW="part='film' AND source='*' AND slot=0 AND status='active' AND reason IS NULL";
const MISSING_PART=`SELECT 1 FROM catalog_enrichment_state s WHERE s.part='film' AND s.source='*' AND s.slot=0 AND s.status='active' AND s.reason IS NULL AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.film_id) AND ${missingExpr('s')}`;
// A Film row that still carries the anchor-check marker: the planner has not yet confirmed anchors and created the rows (the producer clears the marker only after its second pass), so the Film is not covered yet.
const MARKED_ROW="SELECT 1 FROM catalog_enrichment_state s WHERE s.part='film' AND s.source='*' AND s.slot=0 AND s.status='active' AND s.reason='check_anchors' AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.film_id)";
const catchupView=row=>({state:row.closed_at?'closed':'open',cursor:row.cursor,pass:Number(row.pass),passStartedAt:row.pass_started_at,triggerWitnessAt:row.trigger_witness_at??null,lastResidual:row.last_residual===null||row.last_residual===undefined?null:Number(row.last_residual),nextAt:row.next_at??null,closedAt:row.closed_at??null,revision:Number(row.revision)});
// -> {state:'absent'|'open'|'closed'|'unavailable', ...}. An absent row or table is "no catch-up started", never an error.
export async function readCatchup(env){
 try{
  const row=await one(db(env),'SELECT cursor,pass,pass_started_at,trigger_witness_at,last_residual,next_at,closed_at,revision FROM catalog_enrichment_catchup WHERE id=1');
  return row?catchupView(row):{state:'absent'};
 }catch(error){
  if(/no such (column|table)/i.test(String(error?.cause?.message||error?.message||error)))return {state:'absent',tables:false};
  return {state:'unavailable'};
 }
}
// The residual of the exit proof, three counts read from the same fragments the closing statement asserts. -> {noFilmRow, missingPart, held, total} or {unavailable:true}
export async function catchupResidual(env){
 try{
  const handle=db(env);
  const count=async sql=>Number((await one(handle,`SELECT COUNT(*) AS n FROM (${sql})`))?.n??0);
  const [noFilmRow,marked,missingPart,held]=await Promise.all([count(NO_FILM_ROW),count(MARKED_ROW),count(MISSING_PART),count(HELD_ROW)]);
  return {noFilmRow,marked,missingPart,held,total:noFilmRow+marked+missingPart+held};
 }catch{return {unavailable:true};}
}
// Opens the first pass or REOPENS a closed row into a new pass (reactivation, decision 9). Needs the `present` trigger proven in the catalogue in the same statement, which is the witness, AND the universal control
// predicate (active control, flag on) in the SAME statement: a flag clear or pause between a caller's read and the batch writes nothing. An owner operation (D6): nothing in the runtime calls it.
// `predecessor` binds the open to the state the owner approved: `{state:'absent'}` (the first pass) or `{state:'closed',pass,revision}` (a deliberate reopen of exactly that closed pass). The durable row proves the rest:
// a row that is no longer the predecessor is either the approved opening already done (`already_applied`, nothing written, natural progress or closure included) or something else (`predecessor_mismatch`, nothing written).
// Without a predecessor the legacy shape stays (`already_open` for an open row). A failed readback is never a safe retry: a changed row is `opened`/`reopened`, an unchanged row is a proven `rejected`, anything else is `uncertain`.
// -> {outcome:'opened'|'reopened'|'already_open'|'already_applied'|'predecessor_mismatch'|'trigger_absent'|'schema_missing'|'rejected'|'uncertain', reason?, catchup}
export async function openCatchup(env,{now,predecessor=null}){
 instant(now);
 const before=await readCatchup(env);
 if(before.tables===false)return {outcome:'schema_missing',catchup:before};
 if(before.state==='unavailable')throw failed('film_person_unavailable');
 if(predecessor){
  const absent=predecessor.state==='absent';
  if(!absent&&(predecessor.state!=='closed'||!Number.isInteger(predecessor.pass)||!Number.isInteger(predecessor.revision)))throw failed('film_person_invalid');
  if(absent?before.state!=='absent':!(before.state==='closed'&&before.pass===predecessor.pass&&before.revision===predecessor.revision)){
   const done=absent?before.state!=='absent':before.pass>predecessor.pass;
   return {outcome:done?'already_applied':'predecessor_mismatch',catchup:before};
  }
 }else if(before.state==='open')return {outcome:'already_open',catchup:before};
 const statement=before.state==='absent'
  ?[`INSERT INTO catalog_enrichment_catchup (id,cursor,pass,pass_started_at,trigger_witness_at,last_residual,next_at,closed_at,revision,updated_at) SELECT 1,'',1,?,?,NULL,NULL,NULL,1,? WHERE ${CATCHUP_TRIGGER} AND ${UNIVERSAL_SQL} AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_catchup WHERE id=1)`,[now,now,now]]
  :[`UPDATE catalog_enrichment_catchup SET cursor='',pass=pass+1,pass_started_at=?,trigger_witness_at=?,last_residual=NULL,next_at=NULL,closed_at=NULL,revision=revision+1,updated_at=? WHERE id=1 AND revision=? AND closed_at IS NOT NULL AND ${CATCHUP_TRIGGER} AND ${UNIVERSAL_SQL}`,[now,now,now,before.revision]];
 await batch(env,[statement]);
 let after;
 try{after=await readCatchup(env);}catch{return {outcome:'uncertain',reason:'readback_failed',catchup:null};}
 if(before.state==='absent'){
  // The first pass is number 1 and only this statement creates the row: a row that exists now is ours, whether the drain has already progressed or closed it.
  if(after.state==='open'||after.state==='closed')return {outcome:'opened',catchup:after};
  if(after.state==='absent'){
   const trigger=await one(db(env),`SELECT ${CATCHUP_TRIGGER} AS present`).then(row=>Number(row?.present)===1,()=>null);
   return trigger===false?{outcome:'trigger_absent',catchup:after}:{outcome:'rejected',reason:'not_opened_flag_or_control',catchup:after};
  }
  return {outcome:'uncertain',reason:'readback_unavailable',catchup:after};
 }
 if(after.state==='open'||after.pass>before.pass)return after.pass>before.pass?{outcome:'reopened',catchup:after}:{outcome:'uncertain',reason:'moved_without_pass',catchup:after};
 if(after.state==='closed'&&after.revision===before.revision&&after.pass===before.pass)return {outcome:'rejected',reason:'not_reopened_trigger_or_flag',catchup:after};
 return {outcome:'uncertain',reason:'readback_unavailable',catchup:after};
}
// The shared guard of every catch-up statement. `row` is the catch-up row the page was read at.
function catchupGuard({generation,leaseId,now,row}){
 const lease=leaseGuard(leaseId,now),control=controlGuard(generation);
 return {sql:`${control.sql} AND ${lease.sql} AND ${UNIVERSAL_SQL} AND EXISTS (SELECT 1 FROM catalog_enrichment_catchup WHERE id=1 AND revision=? AND cursor=? AND closed_at IS NULL)`,params:[...control.params,...lease.params,row.revision,row.cursor]};
}
const SEED_COLUMNS="(film_id,part,source,slot,status,reason,due_since,updated_at,plan_epoch)";
// -> {progress, state, ...}. One page, or the end of the pass. Idempotent: a repeated or raced step finds the cursor moved and writes nothing.
export async function catchupStep(env,{generation,leaseId,now,window=CATCHUP_WINDOW}){
 instant(now);
 const row=await readCatchup(env);
 if(row.state!=='open')return {progress:false,state:row.state};
 if(row.nextAt&&row.nextAt>now)return {progress:false,state:'waiting',wakeAt:row.nextAt};
 const handle=db(env);
 const films=(await many(handle,"SELECT f.id AS id FROM film f WHERE f.id>? AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) ORDER BY f.id LIMIT ?",[row.cursor,window])).map(item=>item.id);
 const guard=catchupGuard({generation,leaseId,now,row});
 const lease=leaseGuard(leaseId,now),control=controlGuard(generation);
 if(!films.length){
  // the keyset is exhausted: try to CLOSE (every residual absent and the witness no later than the pass start, asserted in the statement); otherwise the pass restarts after a pause with the residual recorded
  const close=[`UPDATE catalog_enrichment_catchup SET closed_at=?,last_residual=0,next_at=NULL,revision=revision+1,updated_at=? WHERE id=1 AND revision=? AND cursor=? AND closed_at IS NULL AND trigger_witness_at IS NOT NULL AND trigger_witness_at<=pass_started_at AND NOT EXISTS (${NO_FILM_ROW}) AND NOT EXISTS (${MARKED_ROW}) AND NOT EXISTS (${MISSING_PART}) AND NOT EXISTS (${HELD_ROW}) AND ${CATCHUP_TRIGGER} AND ${control.sql} AND ${lease.sql} AND ${UNIVERSAL_SQL}`,[now,now,row.revision,row.cursor,...control.params,...lease.params]];
  try{await batch(env,[close]);}catch{return {progress:false,state:'open',reason:'batch_failed'};}
  const closed=await readCatchup(env);
  if(closed.state==='closed')return {progress:true,state:'closed',catchup:closed};
  if(closed.revision!==row.revision)return {progress:false,state:closed.state,reason:'raced'};
  const residual=await catchupResidual(env);
  if(residual.unavailable)return {progress:false,state:'open',reason:'residual_unavailable'};
  const next=new Date(Date.parse(now)+CATCHUP_PAUSE_MS).toISOString();
  const restart=[`UPDATE catalog_enrichment_catchup SET cursor='',pass=pass+1,pass_started_at=?,last_residual=?,next_at=?,revision=revision+1,updated_at=? WHERE id=1 AND revision=? AND cursor=? AND closed_at IS NULL AND ${control.sql} AND ${lease.sql} AND ${UNIVERSAL_SQL}`,[now,residual.total,next,now,row.revision,row.cursor,...control.params,...lease.params]];
  try{await batch(env,[restart]);}catch{return {progress:false,state:'open',reason:'batch_failed'};}
  return {progress:true,state:'open',restarted:true,residual,wakeAt:next};
 }
 const json=JSON.stringify(films),G=guard.sql,last=films[films.length-1];
 const statements=[
  [`INSERT OR IGNORE INTO catalog_enrichment_state ${SEED_COLUMNS} SELECT f.id,'film','*',0,'active','check_anchors',?,?,0 FROM film f WHERE f.id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) AND ${G}`,[now,now,json,...guard.params]],
  [`UPDATE catalog_enrichment_state SET reason='check_anchors',retry_at=NULL,plan_epoch=plan_epoch+1,updated_at=? WHERE ${SETTLED_FILM_ROW} AND film_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=catalog_enrichment_state.film_id) AND ${missingExpr('catalog_enrichment_state')} AND ${G}`,[now,json,...guard.params]],
  [`UPDATE catalog_enrichment_state SET held=0 WHERE held=1 AND film_id IN (SELECT value FROM json_each(?)) AND ${G}`,[json,...guard.params]],
  [`UPDATE catalog_enrichment_catchup SET cursor=?,next_at=NULL,revision=revision+1,updated_at=? WHERE id=1 AND revision=? AND cursor=? AND closed_at IS NULL AND ${control.sql} AND ${lease.sql} AND ${UNIVERSAL_SQL}`,[last,now,row.revision,row.cursor,...control.params,...lease.params]],
 ];
 try{await batch(env,statements);}catch{return {progress:false,state:'open',reason:'batch_failed'};}
 const after=await readCatchup(env);
 return after.state==='open'&&after.cursor===last?{progress:true,state:'open',films:films.length,cursor:last}:{progress:false,state:after.state,reason:'guarded_out'};
}
// The live tail while the catch-up is open: an existing Watchlist Film, and every Film of an unsettled ADR 0232 occurrence, that has NO `film` state row is seeded NOW, ahead of the pass (decision 8). Indexed anti-join, bounded by
// `limit`; the same guard as a page, so a closed row, a paused control or the flag off writes nothing. -> {seeded:number|null} (null when the binding reports no change count)
export async function seedAhead(env,{generation,leaseId,now,filmIds=[],limit=CATCHUP_WINDOW}){
 instant(now);
 const row=await readCatchup(env);
 if(row.state!=='open')return {seeded:0,state:row.state};
 const guard=catchupGuard({generation,leaseId,now,row});
 const none="NOT EXISTS (SELECT 1 FROM catalog_enrichment_state s WHERE s.film_id=f.id AND s.part='film' AND s.source='*' AND s.slot=0) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)";
 const statements=[[`INSERT OR IGNORE INTO catalog_enrichment_state ${SEED_COLUMNS} SELECT f.id,'film','*',0,'active','check_anchors',?,?,0 FROM film f WHERE f.id IN (SELECT w.film_id FROM watchlist_film w) AND ${none} AND ${guard.sql} LIMIT ?`,[now,now,...guard.params,limit]]];
 const ids=[...new Set(filmIds)].slice(0,limit);
 if(ids.length)statements.push([`INSERT OR IGNORE INTO catalog_enrichment_state ${SEED_COLUMNS} SELECT f.id,'film','*',0,'active','check_anchors',?,?,0 FROM film f WHERE f.id IN (SELECT value FROM json_each(?)) AND ${none} AND ${guard.sql}`,[now,now,JSON.stringify(ids),...guard.params]]);
 try{const out=await batch(env,statements);return {seeded:out.every(item=>Number.isInteger(item?.meta?.changes))?out.reduce((sum,item)=>sum+item.meta.changes,0):null};}
 catch{return {seeded:0,failed:true};}
}

// ---- the Monitor fact reader (ADR 0211 decision 5 as amended by ADR 0219) ----
// BOUNDED, READ-ONLY D1 reads that the Monitor judges with `MonitorPolicy.evaluateCatalogEnrichment`: the control, the enabled scopes, the newest run and the run record, the drainer lease, the newest run that committed units,
// the due and runnable Films, the oldest upstream transport streak per source, and the rows that need attention. D1 stays the authority of every fact here: the Monitor keeps no enrichment clock of its own.
// A missing schema or a missing control row is NEUTRAL (`configured: false`), never an error. Nothing is written.
// The undelivered terminal runs, ONE pass over the retained tick history in steady state (there is no pending index and the history is never deleted). AIR-718 reuses this pass for the
// new-mode subset (`pub_mode = 2`) instead of adding a second scan: the extra aggregates are added only when the `pub_mode` column exists (a metadata lookup, not a table read). The optional
// subset must never change the existing catalog read: a failing metadata lookup, or a refusal of the enhanced statement alone, runs the ORIGINAL statement once and leaves `publication` out
// (the publication carrier is then `unknown`). That fallback is the only exception to one scan, and only after a failure; if the original statement also fails its failure is the existing one.
const countOf=value=>{
 if(typeof value==='number')return Number.isInteger(value)&&value>=0?value:null;
 if(typeof value==='string'&&/^\d+$/.test(value.trim()))return Number(value.trim());
 return null;
};
async function deliveryAggregate(handle){
 const base="SELECT COUNT(*) AS n,MIN(finished_at) AS oldest";
 const coverage=await tickCoverageSchema(handle);
 if(coverage==='invalid')return {n:null,oldest:null,unknown:true}; // reported as unknown, never as zero
 const where=" FROM catalog_enrichment_tick WHERE "+owedWhere(coverage);
 let withMode=false;
 try{withMode=!!(await one(handle,"SELECT 1 AS present FROM pragma_table_info('catalog_enrichment_tick') WHERE name='pub_mode'",[]));}catch{withMode=false;}
 if(withMode){
  try{
   const row=await one(handle,base+",COUNT(CASE WHEN pub_mode=2 THEN 1 END) AS pub_n,MIN(CASE WHEN pub_mode=2 THEN finished_at END) AS pub_oldest"+where,[]);
   const count=countOf(row?.pub_n);
   if(row&&count!==null)row.publication={count,oldestAt:typeof row.pub_oldest==='string'?row.pub_oldest:null};
   return row;
  }catch{/* the optional subset failed: the original aggregate below decides the existing outcome */}
 }
 return one(handle,base+where,[]);
}

export async function readMonitorFacts(env,{now}){
 const handle=db(env);
 const iso=new Date(now).toISOString();
 const first=(sql,params=[])=>one(handle,sql,params);
 let control;
 try{control=await first('SELECT state,generation FROM catalog_enrichment_control WHERE id=1');}
 catch(error){if(absentTable(error))return {configured:false,reason:'schema_missing'};throw failed('film_person_unavailable',error);}
 if(!control)return {configured:false,reason:'no_control'};
 // AIR-811: the due and runnable counts use the SAME predicate as the pick (membership while the flag is off, the control predicate while it is on), so the Monitor never reports work the drainer will not take.
 const universal=await readUniversal(env);
 const memberClause=` AND ${justifiedFilms(universal.enabled)} AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.film_id)`;
 const [scopes,tick,progress,record,lease,due,transport,attention,repair,delivery,catchup]=await Promise.all([
  first('SELECT COUNT(*) AS n FROM catalog_enrichment_scope WHERE enabled=1'),
  first('SELECT tick_id,state,started_at,finished_at FROM catalog_enrichment_tick ORDER BY started_at DESC LIMIT 1'),
  first("SELECT MAX(started_at) AS at FROM catalog_enrichment_tick WHERE COALESCE(json_extract(counts_json,'$.units'),0)>0"),
  first("SELECT summary_json FROM projection_run WHERE projection='catalog_enrichment_run'"),
  first("SELECT lease_until FROM projection_run WHERE projection='catalog_enrichment' AND lease_id IS NOT NULL"),
  first(`SELECT COUNT(DISTINCT film_id) AS films,MIN(due_since) AS oldest FROM (SELECT s.film_id AS film_id,s.due_since AS due_since FROM catalog_enrichment_state s WHERE ${RUNNABLE_PART_WHERE} AND COALESCE(s.retry_at,'')<=?${memberClause} AND NOT ${LOCKED_CORE} AND NOT ${DISAGREES} UNION ALL SELECT s.film_id AS film_id,s.due_since AS due_since FROM catalog_enrichment_state s WHERE ${ANCHOR_WHERE} AND COALESCE(s.retry_at,'')<=?${memberClause})`,[iso,iso]),
  many(handle,"SELECT source,MIN(pending_since) AS since,COUNT(DISTINCT film_id) AS films FROM catalog_enrichment_state WHERE part<>'film' AND status IN ('due','deferred_repair') AND pending_since IS NOT NULL GROUP BY source"),
  many(handle,"SELECT status,source,COUNT(*) AS n FROM catalog_enrichment_state WHERE status IN ('identity_disagreement','needs_attention') GROUP BY status,source"),
  many(handle,"SELECT source,COUNT(*) AS n,MIN(updated_at) AS oldest FROM catalog_enrichment_state WHERE status='deferred_repair' GROUP BY source"),
  deliveryAggregate(handle),
  readCatchup(env),
 ]);
 let run=null;
 // the signals, the merged-away `present` rows and a due catch-up page are runnable work too: the same eligibility as the pick
 let signals=null;try{signals=await runnableSignals(env,{now:iso,limit:50,universal:universal.enabled});}catch{signals=null;}
 const moot=await mootPending(env);
 const catchupDue=catchup.state==='open'&&(!catchup.nextAt||catchup.nextAt<=iso);
 try{const parsed=record?.summary_json?JSON.parse(record.summary_json):null;run=parsed&&typeof parsed==='object'?{phase:parsed.phase||null,at:parsed.at||null,wakeAt:parsed.wakeAt||null,instance:parsed.instance||null}:null;}catch{run=null;}
 return {configured:true,control:{state:control.state,generation:Number(control.generation)},enabledScopes:Number(scopes?.n??0),
  lastTick:tick?{state:tick.state,startedAt:tick.started_at,finishedAt:tick.finished_at}:null,progressAt:progress?.at??null,run,leaseUntil:lease?.lease_until??null,
  due:{films:Number(due?.films??0),oldestDueSince:due?.oldest??null},
  // AIR-811: the other runnable work of the pick's eligibility (signals, merged-away `present` rows, a due catch-up page), shown beside the Film count and never judged here
  work:{signals:signals===null?null:signals.length,moot,catchup:catchupDue,oldestAt:[...(signals||[]).map(row=>row.armedAt),catchupDue?(catchup.passStartedAt||null):null].filter(Boolean).sort()[0]??null},
  // AIR-811: shown, never judged here: the universal flag state and the catch-up row (state, pass, last residual), read from the same tables the pick uses
  universal:{schema:universal.schema,enabled:universal.enabled},catchup:{state:catchup.state,pass:catchup.pass??null,lastResidual:catchup.lastResidual??null,closedAt:catchup.closedAt??null},
  transport:Object.fromEntries(transport.map(row=>[row.source,{since:row.since,films:Number(row.films)}])),
  attention:attention.map(row=>({status:row.status,source:row.source,count:Number(row.n)})),
  repair:repair.map(row=>({source:row.source,count:Number(row.n),oldestAt:row.oldest})),
  // shown, never judged (the same rule as the canonical Producer's outcome delivery): undelivered terminal runs
  delivery:{pending:delivery?.unknown?null:Number(delivery?.n??0),...(delivery?.unknown?{unknown:true}:{}),oldestAt:delivery?.oldest??null,
   // AIR-718: the new-mode subset of the SAME pass, for the Events publication fact (never judged here). Absent when the column is not installed or the read could not provide it.
   ...(delivery?.publication?{publication:delivery.publication}:{})}};
}

// ---- the run outbox and its delivery to the Events Log (ADR 0211 decision 5 as amended by ADR 0219) ----
// One row of `catalog_enrichment_tick` per run: `started`, then `finished` or `stopped` with its counts. A terminal row is delivered to the user Events Log as ONE event of type `catalog_enrichment`, create-only under a key that
// is a pure function of the run id and its end time (the same key layout as the canonical Producer's outcomes): a put that finds the key counts as delivered, so a retry never duplicates. A failed put moves the row one hour
// back (the attempt counter is the compare-and-swap and the schedule); a row that keeps failing cannot starve the others, nothing is ever deleted and delivery never blocks a run.
export const EVENT_TYPE='catalog_enrichment';
export const DELIVERY_MAX=8;
export const DELIVERY_RETRY_MS=3600000;
const isTime=value=>typeof value==='string'&&value.length>=20&&value.length<=40&&Number.isFinite(Date.parse(value));
const whole=value=>{const n=Number(value);return Number.isInteger(n)&&n>=0?n:null;};
const SOURCES=['letterboxd','tmdb','wikidata'];
export const tickEventKey=event=>Number(event?.pub)===2&&event?.id?'events/pub/'+event.id+'.json':'events/items/'+String(9999999999999-Date.parse(event.at)).padStart(13,'0')+'-'+event.id+'.json';
// ADR 0214 decision 13 (AIR-633): the per-field outcome counts of a run, whole numbers only. Counts, never a value, a Film id or a field text.
const PROVENANCE_KEYS=['offered','fills','adoptions','replacements','agreed','source_absent','superseded_kept','same_rank_conflict','agreement_stale','provenance_mismatch','history','owner_actions','upgrades_waiting'];
export function provenanceCounts(value){
 if(!value||typeof value!=='object')return null;
 const out={};
 for(const key of PROVENANCE_KEYS)out[key]=whole(value[key])??0;
 out.refusals={};
 for(const key of ['owner_kept','stored_differs','disagreement','anchor_changed','attributed_kept','hold','language_kept'])out.refusals[key]=whole(value.refusals?.[key])??0;
 return out;
}
// PURE. The event of one terminal outbox row, or null when the row is not deliverable. Counts only: no Film id, title, name or payload.
export function tickEvent(row){
 if(!row||typeof row.tick_id!=='string'||!['finished','stopped'].includes(row.state)||!isTime(row.finished_at))return null;
 let counts=null;
 try{counts=JSON.parse(row.counts_json);}catch{counts=null;}
 if(!counts||typeof counts!=='object')return null;
 const bySource={};
 for(const source of SOURCES){
  const entry=counts.bySource?.[source];
  if(entry&&typeof entry==='object')bySource[source]={requests:whole(entry.requests)??0,transport:whole(entry.transport)??0,failed:whole(entry.failed)??0,cooldownSkips:whole(entry.cooldownSkips)??0};
 }
 const stop=/^[a-z][a-z_0-9]{0,39}$/.test(String(counts.stop||''))?counts.stop:null;
 const startedMs=Date.parse(row.started_at),endedMs=Date.parse(row.finished_at);
 return {id:row.tick_id,type:EVENT_TYPE,at:new Date(endedMs).toISOString(),outcome:row.state,stop,
  startedAt:isTime(row.started_at)?new Date(startedMs).toISOString():null,durationMs:isTime(row.started_at)&&endedMs>=startedMs?endedMs-startedMs:null,
  counts:{films:whole(counts.films),signals:whole(counts.signals),units:whole(counts.units),steps:whole(counts.steps),statements:whole(counts.statements),failedStatements:whole(counts.failedStatements),
   committedLive:whole(counts.committedLive),committedBackground:whole(counts.committedBackground),yields:whole(counts.yields),deferred:whole(counts.deferred),errors:whole(counts.errors),disagreements:whole(counts.disagreements)},
  ...(provenanceCounts(counts.provenance)?{provenance:provenanceCounts(counts.provenance)}:{}),
  // AIR-756: the Person lane's own counters, present only when the lane did something (scope off: the event is byte-identical to before)
  ...(personCounts(counts)?{person:personCounts(counts)}:{}),
  ...(Number(row.pub_mode)===2?{pub:2}:{}),
  bySource};
}
function personCounts(counts){
 const out={signals:whole(counts.personSignals)??0,units:whole(counts.personUnits)??0,rearmed:whole(counts.personRearmed)??0,settled:whole(counts.personSettled)??0,ai:whole(counts.personAi)??0,errors:whole(counts.personErrors)??0};
 const ai={tokens:whole(counts.personAiTokens)??0,microUsd:whole(counts.personAiMicroUsd)??0,unknownUsage:whole(counts.personAiUnknown)??0};
 // the coverage of the Person state as read once at the start of the run (the existing `metrics` read): finished units, backlog and recorded retries; a run that did not measure reports none of it
 const state=whole(counts.personTotal)===null?null:{total:whole(counts.personTotal)??0,complete:whole(counts.personComplete)??0,backlog:whole(counts.personBacklog)??0,retries:whole(counts.personRetries)??0};
 // AIR-757: the portrait coverage of its own at two labelled levels - `portrait` is the EFFECTIVE per-Person coverage (ADR 0236 decision 8: present if any source row is present, else unusable, else absent),
 // `sources` is the raw per-source-row count kept separately so one Person holding several rows is never double-counted as coverage; `failing` counts backed-off portrait rows. Reported whenever the run measured it.
 const portrait=state&&state.total>0?{present:whole(counts.personPortraitPresent)??0,absent:whole(counts.personPortraitAbsent)??0,unusable:whole(counts.personPortraitUnusable)??0,failing:whole(counts.personPortraitFailing)??0,sources:{present:whole(counts.personPortraitSourcesPresent)??0,absent:whole(counts.personPortraitSourcesAbsent)??0,unusable:whole(counts.personPortraitSourcesUnusable)??0}}:null;
 if(!Object.values(out).some(value=>value>0)&&!Object.values(ai).some(value=>value>0)&&!(state&&state.total>0))return null;
 return {...out,...(Object.values(ai).some(value=>value>0)?{aiUsage:ai}:{}),...(state&&state.total>0?{state}:{}),...(portrait?{portrait}:{})};
}
async function putTickEvent(env,event){
 if(Number(event?.pub)===2){if(typeof commitPublishedPayload!=='function')return false;try{await commitPublishedPayload(env,event);return true;}catch{return false;}}
 for(let attempt=0;attempt<2;attempt++){
  try{await env.BUCKET.put(tickEventKey(event),JSON.stringify(event),{httpMetadata:{contentType:'application/json'},onlyIf:{etagDoesNotMatch:'*'}});}
  catch(error){
   // R2 reports an existing key on a create-only put as a failed precondition: the event is already there, which is delivery
   if(!/precondition|412|already exists/i.test(String(error?.message||error)))continue;
  }
  if(Number(event?.pub)===2&&typeof indexPublishedEvent==='function'){try{await indexPublishedEvent(env,event);}catch{continue;}}
  return true;
 }
 return false;
}
// AIR-737 slice (a): the per-tick event on the D1 route (Events authority `d1`, ADR 0240). The Event body is the same pure `tickEvent`; `pub` is the legacy transport marker and is not part of it. The Event insert and the
// compare-and-swap on the attempt counter are ONE D1 batch (the publisher's witness): visibility and `delivered_at` cannot disagree, and no R2 object is written or required. A lost reply is an exact replay of the same id.
export const tickEventInput=event=>{
 const {id,type,at,pub,...details}=event;
 void pub;
 return {id,type,occurredAt:at,details,refs:[],sources:[]};
};
const TICK_DELIVERED="SELECT delivered_at IS NOT NULL FROM catalog_enrichment_tick WHERE tick_id=?";
async function publishTickEventD1(env,event,row,now){
 const ack=env.DB.prepare("UPDATE catalog_enrichment_tick SET delivered_at=?,delivery_attempts=delivery_attempts+1 WHERE tick_id=? AND delivered_at IS NULL AND delivery_attempts=?").bind(now,row.tick_id,row.delivery_attempts);
 try{await publishEvent(env,tickEventInput(event),{witness:[{statement:ack,settled:{sql:TICK_DELIVERED,binds:[row.tick_id]}}]});return true;}
 catch{
  // An ambiguous result (the batch may have committed and only its reply been lost): the durable marker is the truth. Delivered means the Event and the marker are both there; anything else is a failure that backs off.
  try{const marked=await many(db(env),TICK_DELIVERED,[row.tick_id]);return Object.values(marked[0]||{})[0]===1;}catch{return false;}
 }
}
// The retry schedule as SQL, so the oldest DUE row is read first: a row is due one hour after its end for each failed attempt. A row that keeps failing sits behind its own due time and can neither starve nor hide a newer due row
// (the read used to take the oldest cap*4 rows by end time and filter due afterwards, so more than that many backed-off old rows closed the path). With migration 0066 applied the read is an index SEARCH of the pending set; without it, one pass over the retained history (see above).
const DUE_MS="(CAST(strftime('%s',finished_at) AS INTEGER)*1000+CAST(substr(finished_at,21,3) AS INTEGER)+delivery_attempts*"+DELIVERY_RETRY_MS+")";
// The owed-tick read. Migration 0066 (inert until applied) is a partial expression index on exactly this predicate and this due expression, so the read is a SEARCH of the pending set instead of a scan and a sort of the retained tick table; without the index the same rows come back in the same order, only slower.
// ADR 0247 decision 7: ONE owed predicate for delivery, the aggregate and the Monitor. A terminal tick owes a per-tick Event when it is undelivered and was NOT covered by an episode. Coverage is fixed at the tick's own terminal
// write (reportTick sets `covered` in the same batch from the episode interval of its generation) and can never change afterwards, because an episode starts above every existing generation; so a covered diagnostic tick leaves the
// pending index at once and the owed read stays bounded however long the covered history grows. A tick without a generation is never covered.
export const owedWhere=coverage=>"state IN ('finished','stopped') AND delivered_at IS NULL"+(coverage==='active'?" AND covered IS NULL":"");
// -> 'active' (the tick has attempt_gen and covered), 'absent' (neither), 'invalid' (one of them, or the probe failed: an unreadable or partial schema is never read as the legacy one).
// ONE capability contract with the episode writer (`EPISODE_PROBE` in src/catalog-enrichment-episode-d1.js, pinned equal by tests): all four objects, the generation on projection_run and on the tick, `covered` and the episode table.
export const EPISODE_CAPABILITY_PROBE="SELECT (SELECT COUNT(*) FROM pragma_table_info('projection_run') WHERE name='attempt_gen') AS run_gen,(SELECT COUNT(*) FROM pragma_table_info('catalog_enrichment_tick') WHERE name='attempt_gen') AS tick_gen,(SELECT COUNT(*) FROM pragma_table_info('catalog_enrichment_tick') WHERE name='covered') AS covered,(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='catalog_enrichment_episode') AS episode";
export async function tickCoverageSchema(handle){
 try{
  const row=await one(handle,EPISODE_CAPABILITY_PROBE,[]);
  const parts=[Number(row?.run_gen)>0,Number(row?.tick_gen)>0,Number(row?.covered)>0,Number(row?.episode)>0];
  return parts.every(Boolean)?'active':parts.some(Boolean)?'invalid':'absent';
 }catch{return 'invalid';}
}
export const dueQuery=(columns,coverage='absent')=>"SELECT "+columns+" FROM catalog_enrichment_tick WHERE "+owedWhere(coverage)+" AND finished_at IS NOT NULL AND "+DUE_MS+"<=? ORDER BY "+DUE_MS+",tick_id LIMIT ?";
export const DUE_QUERY=dueQuery("tick_id,started_at,finished_at,state,counts_json,delivery_attempts");
// -> {taken, delivered, failed, conflicts}. Only the delivery of terminal rows; a `started` row is never delivered. `skipped` names a refusal that delivered nothing: `bucket_unavailable` (legacy route without R2),
// `schema_missing`, `authority_unavailable` (the Events marker cannot be proven: fail closed, never a guess), `authority_d1` (the switch landed while a legacy delivery was running).
export async function deliverTicks(env,{nowMs=Date.now(),limit=DELIVERY_MAX}={}){
 const stats={taken:0,delivered:0,failed:0,conflicts:0};
 let route;
 try{route=eventRoute(await readEventAuthority(env));}catch{return {...stats,skipped:'authority_unavailable'};}
 if(route==='legacy'&&typeof env?.BUCKET?.put!=='function')return {...stats,skipped:'bucket_unavailable'};
 const handle=db(env);
 const now=new Date(nowMs).toISOString(),cap=Math.max(1,Math.min(DELIVERY_MAX,Number(limit)||DELIVERY_MAX));
 let rows;
 const columns="tick_id,started_at,finished_at,state,counts_json,delivery_attempts"+(route==='legacy'&&typeof readPublicationSchema==='function'&&await readPublicationSchema(env)==='active'?",pub_mode":"");
 const coverage=await tickCoverageSchema(handle);
 if(coverage==='invalid')return {...stats,skipped:'schema_invalid'}; // a partial or unreadable coverage schema never publishes a covered tick as a per-tick Event
 try{rows=await many(handle,dueQuery(columns,coverage),[nowMs,cap]);}
 catch(error){if(absentTable(error))return {...stats,skipped:'schema_missing'};throw failed('film_person_unavailable',error);}
 for(const row of rows.filter(row=>isTime(row.finished_at))){
  stats.taken++;
  const event=tickEvent(row);
  let ok=false;
  if(event){
   if(route==='d1')ok=await publishTickEventD1(env,event,row,now);
   else{
    // the legacy effect is an R2 put: a FRESH precheck right before it, so a switch that landed during this pass stops the pass (the cross-store guarantee is the C2 quiescence proof, not this check)
    try{await guardLegacyEventWrite(env);}catch{stats.failed++;return {...stats,skipped:'authority_d1'};}
    ok=await putTickEvent(env,event);
   }
  }
  if(route==='d1'&&ok){stats.delivered++;continue;}
  const statement=ok
   ?["UPDATE catalog_enrichment_tick SET delivered_at=?,delivery_attempts=delivery_attempts+1 WHERE tick_id=? AND delivered_at IS NULL AND delivery_attempts=? RETURNING tick_id",[now,row.tick_id,row.delivery_attempts]]
   :["UPDATE catalog_enrichment_tick SET delivery_attempts=delivery_attempts+1 WHERE tick_id=? AND delivered_at IS NULL AND delivery_attempts=? RETURNING tick_id",[row.tick_id,row.delivery_attempts]];
  let moved=false;
  try{moved=!!await handle.prepare(statement[0]).bind(...statement[1]).first();}catch{moved=false;}
  if(ok)stats.delivered++;else stats.failed++;
  if(!moved)stats.conflicts++;
 }
 return stats;
}
