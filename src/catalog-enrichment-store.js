// AIR-605 (card C1; ADR 0211 decisions 3 and 6 as amended by ADR 0219 decisions 2, 3 and 9). The STORAGE side of the Catalog Enrichment Producer: the durable control and its compare-and-swap operations, the
// `projection_run` lease, the code emitter of the inbox, the runnable-signal read and the GUARDED consumption of one signal. DORMANT: nothing in the Worker imports it yet; every function refuses or answers "not active"
// while the control row is absent or `inactive`, and the migration that creates the tables is not applied by a deploy.
//   - control: one row (`catalog_enrichment_control`); an absent row reads as `inactive`. Operations are compare-and-swap on `revision`; every change raises `generation` too, so every in-flight batch of an older plan fails.
//     Activation is an owner production operation (card C2) and is NOT reachable from pause or resume.
//   - consume: ONE batch in which EVERY effect statement carries the same guard (the signal is pending at exactly version v, the control is active at the plan's generation, the lease is live, at least one enabled scope justifies
//     the effect), and the acknowledgement is the last statement with the same full guard. A guard that fails applies nothing and the newest version stays pending; a replay finds acked_version >= v and writes nothing.
import {readSchemaFact} from './schema-fact.js';
import {database,failed,many,one,reuseSchemaFact} from './film-person-authority.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {controlGuard,leaseGuard,tvAnchorSql} from './catalog-enrichment-plan.js';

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
// AIR-903. Bound pragma_table_info probes (a few columns), not `FROM sqlite_master` (~1000 rows_read per
// enrichment tick). The 0071 object set is the flag column plus the catch-up table: that migration installs
// the Film-insert trigger and the `present` kind CHECK in the same transaction as the catch-up table, so
// those two facts are not re-inventoried from sqlite_master on every producer pin. A later DROP TRIGGER is
// operator damage this pin no longer classifies as malformed.
const CAPABILITY_SQL=`SELECT
 (SELECT COUNT(*) FROM pragma_table_info('catalog_enrichment_control') WHERE name='universal_enabled') AS flag,
 (SELECT CASE WHEN COUNT(*)>0 THEN 1 ELSE 0 END FROM pragma_table_info('catalog_enrichment_catchup')) AS catchup,
 (SELECT CASE WHEN COUNT(*)>0 THEN 1 ELSE 0 END FROM pragma_table_info('catalog_enrichment_catchup')) AS trigger,
 (SELECT CASE WHEN COUNT(*)>0 THEN 1 ELSE 0 END FROM pragma_table_info('catalog_enrichment_catchup')) AS kind`;
export async function readUniversal(env){
 let handle;
 try{handle=db(env);}catch{return {schema:'unavailable',enabled:false};}
 let capability;
 // AIR-946 O3b. A positive object set only moves forward, so an operation that already carries gateReuse keeps that answer for the scope TTL. The control row below stays a fresh read: clearing the flag stops the next statement. Absent, partial and unreadable answers are not kept.
 try{capability=await reuseSchemaFact(env,'universal_capability',()=>one(handle,CAPABILITY_SQL),row=>!!row&&['flag','catchup','trigger','kind'].every(name=>Number(row[name])===1));}catch{return {schema:'unavailable',enabled:false};}
 if(!capability)return {schema:'unavailable',enabled:false};
 const counts=['flag','catchup','trigger','kind'].map(name=>Number(capability[name]??NaN));
 if(counts.every(n=>n===0))return {schema:'absent',enabled:false};
 if(!counts.every(n=>n===1))return {schema:'malformed',enabled:false};
 try{
  const row=await one(handle,'SELECT state,universal_enabled FROM catalog_enrichment_control WHERE id=1');
  if(!row)return {schema:'present',enabled:false,state:'inactive'};
  return {schema:'present',enabled:row.state==='active'&&Number(row.universal_enabled)===1,state:row.state};
 }catch{return {schema:'unavailable',enabled:false};}
}
// ---- the shared due-work predicates (one definition for the pick, the wake, the safety net and the Monitor) ----
// The rows that are DUE work: a runnable part row (not held), and a Film row that still needs its anchor check (not held). A held row waits for its scope or the catch-up, a backed-off row for its retry time.
// ADR 0269 Decision 4: occupancy-gap terminals are resolvable work, not a drain exclusion. They are a third pick stream (`OCCUPANCY_PART_WHERE`), not this predicate, so the migration 0047 partial index `catalog_enrichment_state_runnable` still matches `RUNNABLE_PART_WHERE` exactly. The producer reopens a chosen-source occupancy row to due.
export const RUNNABLE_PART_WHERE="s.part<>'film' AND s.status IN ('due','deferred_repair') AND s.held=0 AND "+notRemoved('s.film_id');
export const OCCUPANCY_PART_WHERE="s.part='credits' AND s.status='complete_with_gaps' AND s.reason='credits_other_namespace' AND s.held=0";
export const ANCHOR_WHERE="s.part='film' AND s.status='active' AND s.reason='check_anchors' AND s.held=0 AND "+notRemoved('s.film_id');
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
 try{return await removalAware(text=>handle.batch(statements.map(([sql,params])=>handle.prepare(text(sql)).bind(...params))));}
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
// AIR-814 / ADR 0259 decision 3: ATOMIC ADMISSION. With `owner:{instance,generation}` (passed only by the Workflow's drain) the lease statement itself asserts, in the same single statement that takes the lease, that the run record
// NAMES the calling instance (`$.instance` or `$.successor`; an ABSENT row names no other owner and admits, a row that exists but is malformed, unreadable or names nobody refuses) and that the control is `active` at the
// generation the drain read at its start. Both the INSERT and the conflict-UPDATE paths carry it, in both schema branches, so a recovery claim that commits first leaves an obsolete instance nothing to acquire, and a lease that
// commits first leaves the claim (its own statement asserts no live lease) nothing to take. A caller without `owner` (the offline harness, tests) keeps today's semantics. A refusal -> {acquired:false,reason:'not_owner'|'generation_moved'}.
const RUN_RECORD_PROJECTION='catalog_enrichment_run';
const ADMISSION_SQL="(NOT EXISTS (SELECT 1 FROM projection_run r WHERE r.projection=?) OR EXISTS (SELECT 1 FROM projection_run r WHERE r.projection=? AND json_valid(r.summary_json) AND (json_extract(r.summary_json,'$.instance')=? OR json_extract(r.summary_json,'$.successor')=?))) AND EXISTS (SELECT 1 FROM catalog_enrichment_control c WHERE c.id=1 AND c.state='active' AND c.generation=?)";
export async function acquireLease(env,{leaseId,now,ttlMs=LEASE_TTL_MS,owner=null}){
 if(typeof leaseId!=='string'||leaseId.length<8||leaseId.length>100)throw failed('film_person_invalid');
 instant(now);
 if(owner!==null&&(typeof owner?.instance!=='string'||!Number.isInteger(owner?.generation)))throw failed('film_person_invalid');
 const until=new Date(Date.parse(now)+ttlMs).toISOString();
 const adm=owner?[RUN_RECORD_PROJECTION,RUN_RECORD_PROJECTION,owner.instance,owner.instance,owner.generation]:[];
 const gate=owner?' AND '+ADMISSION_SQL:'';
 const source=(cols,vals)=>owner?`INSERT INTO projection_run (${cols}) SELECT ${vals} WHERE ${ADMISSION_SQL}`:`INSERT INTO projection_run (${cols}) VALUES (${vals})`;
 // The takeover predicate: owner-less callers keep `lease_until<=?`; an owner-aware caller takes a lease only when its expiry is a CANONICAL, calendar-valid timestamp that is <= now (SQLite normalises an impossible date, so the round trip through strftime must reproduce the text; COALESCE keeps SQL NULL a refusal).
 const FREE=owner?"(projection_run.lease_id IS NULL OR COALESCE((typeof(projection_run.lease_until)='text' AND strftime('%Y-%m-%dT%H:%M:%fZ',projection_run.lease_until)=projection_run.lease_until AND projection_run.lease_until<=?),0))":'(projection_run.lease_id IS NULL OR projection_run.lease_until<=?)';
 const legacy=[source('projection,lease_id,lease_until,started_at','?,?,?,?')+" ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until,started_at=excluded.started_at WHERE "+FREE+gate,[LEASE_PROJECTION,leaseId,until,now,...adm,now,...adm]];
 // The generation comes ONLY from this statement's own RETURNING row: a repeat with the same live lease id takes nothing (the WHERE is false), returns no row and so yields no generation.
 const advancing=[source('projection,lease_id,lease_until,started_at,attempt_gen','?,?,?,?,1')+" ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until,started_at=excluded.started_at,attempt_gen=COALESCE(projection_run.attempt_gen,0)+1 WHERE "+FREE+gate+" RETURNING attempt_gen",[LEASE_PROJECTION,leaseId,until,now,...adm,now,...adm]];
 let gen=null,ambiguous=null;
 const handle=db(env);
 const hasGen=await readSchemaFact(handle,'projection_run.attempt_gen',async()=>Number((await one(handle,"SELECT COUNT(*) AS n FROM pragma_table_info('projection_run') WHERE name='attempt_gen'",[]))?.n)>0);
 let mutated=null; // owner-aware callers only: POSITIVE evidence that THIS statement took the lease (legacy: `changes()` of the batch; advancing: its own RETURNING row). A known no-op never acquires, whatever a readback shows.
 if(!hasGen){
  if(owner){const out=await batch(env,[legacy,['SELECT changes() AS n',[]]]);mutated=Number(out?.[1]?.results?.[0]?.n)>=1;}
  else await batch(env,[legacy]);
 }
 else{
  try{
   const row0=await handle.prepare(advancing[0]).bind(...advancing[1]).first();
   const value=row0?.attempt_gen;
   gen=Number.isInteger(value)&&value>=1?value:null;
  }catch(error){ambiguous=error;} // the reply may be lost after a commit: the lease read-back below decides, and a lost reply is a missing generation, never a guess
  if(owner){if(ambiguous)throw ambiguous;mutated=gen!==null;} // owner-aware: an unknown reply fails closed (refusal, the lease expires), no reply row means a known no-op
 }
 let row;
 try{row=await one(db(env),'SELECT lease_id,lease_until FROM projection_run WHERE projection=?',[LEASE_PROJECTION]);}
 catch(error){throw ambiguous||error;}
 // With an owner the readback accepts only THIS statement's row: the same deterministic lease id left by an earlier (expired or released-and-retaken) acquisition, whose admission was refused now, has another `lease_until` and is never taken for ours.
 const mine=row?.lease_id===leaseId&&(!owner||(mutated===true&&row.lease_until===until&&row.lease_until>now));
 if(!mine){
  if(ambiguous)throw ambiguous;
  if(owner){
   // the refusal is classified on this failure path only (a held lease is the ordinary refusal): a record that no longer names the caller, or a control that moved
   try{
    const named=await one(db(env),"SELECT (NOT EXISTS (SELECT 1 FROM projection_run r WHERE r.projection=?) OR EXISTS (SELECT 1 FROM projection_run r WHERE r.projection=? AND json_valid(r.summary_json) AND (json_extract(r.summary_json,'$.instance')=? OR json_extract(r.summary_json,'$.successor')=?))) AS ok",adm.slice(0,4));
    if(Number(named?.ok)!==1)return {acquired:false,reason:'not_owner'};
    const ctl=await one(db(env),"SELECT 1 AS ok FROM catalog_enrichment_control c WHERE c.id=1 AND c.state='active' AND c.generation=?",[owner.generation]);
    if(!ctl)return {acquired:false,reason:'generation_moved'};
   }catch{/* an unclassifiable refusal stays the ordinary held lease */}
  }
  return {acquired:false};
 }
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
 const admitted=await many(handle,`SELECT s.kind,s.subject,s.source,s.part,s.version,s.cause_digest AS digest,s.cause_ref AS cause_ref,e.film_id AS film_id,s.retry_at AS retry_at,s.armed_at AS armed_at FROM enrichment_signal s INDEXED BY enrichment_signal_pending JOIN film_external_id e ON e.scheme='tmdb' AND e.value=substr(s.subject,6) AND e.trusted=1 AND e.conflicting=0 WHERE s.kind='admitted' AND s.state='pending' AND s.acked_version<s.version AND s.subject LIKE 'tmdb:%' AND ${retryClause} AND (${eligible}) AND ${notRemoved('e.film_id')} AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=e.film_id) ORDER BY ${order} LIMIT ?`,[now,...eligibleParams,limit]);
 // AIR-811 (decision 4): `present` is selected with NO scope join and no `tmdb` claim, only while the universal flag is on: the Film exists and is not redirected, the retry is due. With the flag off it stays pending (an older
 // Worker never selects it without an enabled membership either, so nothing is acknowledged without effect). The other kinds then need the control predicate instead of a membership (a LID-only Film must reopen on its anchor change).
 const present=on?await many(handle,`SELECT s.kind,s.subject,s.source,s.part,s.version,s.cause_digest AS digest,s.cause_ref AS cause_ref,s.subject AS film_id,s.retry_at AS retry_at,s.armed_at AS armed_at FROM enrichment_signal s INDEXED BY enrichment_signal_pending WHERE s.kind='present' AND s.state='pending' AND s.acked_version<s.version AND ${retryClause} AND ${notRemoved('s.subject')} AND EXISTS (SELECT 1 FROM film f WHERE f.id=s.subject) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.subject) ORDER BY ${order} LIMIT ?`,[now,limit]):[];
 const justified=on?`EXISTS (SELECT 1 FROM film f WHERE f.id=s.subject) AND ${UNIVERSAL_SQL}`:'EXISTS (SELECT 1 FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope=m.scope AND c.enabled=1 WHERE m.film_id=s.subject)';
 const others=await many(handle,`SELECT s.kind,s.subject,s.source,s.part,s.version,s.cause_digest AS digest,s.cause_ref AS cause_ref,s.subject AS film_id,s.retry_at AS retry_at,s.armed_at AS armed_at FROM enrichment_signal s INDEXED BY enrichment_signal_pending WHERE s.kind IN ('anchor_changed','source_changed','protection_released') AND s.state='pending' AND s.acked_version<s.version AND ${retryClause} AND (s.cause_ref IS NOT 'language_upgrade' OR ?=1) AND ${notRemoved('s.subject')} AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.subject) AND ${justified} ORDER BY ${order} LIMIT ?`,[now,enforcing?1:0,limit]);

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
 const out=[[`UPDATE catalog_enrichment_state SET plan_epoch=plan_epoch+1,film_json=json_remove(film_json,'$.nameLink'),updated_at=?${signal.kind==='anchor_changed'?",status='active',reason='check_anchors'":''} WHERE film_id=? AND part='film' AND source='*'${stale} AND ${G}`,[at,filmId,...staleParams,...params()]]];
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
export async function consumeSignal(env,{signal,generation,leaseId,now,universal:selected=null,pick=null}){
 instant(now);
 const scopes=signal.kind==='admitted'?signalScopes(signal):null;
 if(signal.kind==='admitted'&&!scopes.length)return {consumed:false,reason:'no_scope'};
 // The drain has just proved the capability for this inbox page. Standalone calls prove it here.
 // A flag transition bumps the generation; the effect and ack still check it at commit.
 const capability=pick??await readUniversal(env);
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
export async function mootPresent(env,{generation,leaseId,now,limit=50,pick=null}){
 instant(now);
 if(!(pick??await readUniversal(env)).enabled)return {closed:0,remaining:0,off:true};
 const rows=await many(db(env),"SELECT s.subject AS subject,s.version AS version FROM enrichment_signal s INDEXED BY enrichment_signal_pending WHERE s.kind='present' AND s.state='pending' AND s.acked_version<s.version AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.subject) LIMIT ?",[limit]);
 if(!rows.length)return {closed:0,remaining:0};
 const lease=leaseGuard(leaseId,now),control=controlGuard(generation);
 const statements=rows.map(row=>[`UPDATE enrichment_signal SET acked_version=?,state='consumed',attempts=0,last_error=NULL,retry_at=NULL WHERE kind='present' AND subject=? AND source='' AND part='' AND version=? AND acked_version<? AND state='pending' AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=?) AND ${control.sql} AND ${lease.sql} AND ${UNIVERSAL_SQL}`,[row.version,row.subject,row.version,row.version,row.subject,...control.params,...lease.params]]);
 try{await batch(env,statements);}catch{return {closed:0,remaining:rows.length,failed:true};}
 const left=await one(db(env),"SELECT COUNT(*) AS n FROM enrichment_signal s INDEXED BY enrichment_signal_pending WHERE s.kind='present' AND s.state='pending' AND s.acked_version<s.version AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.subject)");
 const remaining=Number(left?.n??0);
 return {closed:Math.max(0,rows.length-remaining),remaining};
}

// Pending `present` signals of merged-away Films: runnable moot work (closed by `mootPresent`), so a park or retire re-check must not ignore them. -> count (bounded read)
export async function mootPending(env){
 try{return Number((await one(db(env),"SELECT COUNT(*) AS n FROM (SELECT 1 FROM enrichment_signal s INDEXED BY enrichment_signal_pending WHERE s.kind='present' AND s.state='pending' AND s.acked_version<s.version AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.subject) LIMIT 1)"))?.n??0);}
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
const STALE_APPLICABILITY=alias=>`EXISTS (SELECT 1 FROM (SELECT column1 AS source,column2 AS scheme FROM (VALUES ('letterboxd','letterboxd'),('tmdb','tmdb'),('wikidata','tmdb'))) v WHERE (EXISTS (SELECT 1 FROM film_external_id c WHERE c.film_id=${alias}.film_id AND c.scheme=v.scheme AND c.trusted=1 AND c.conflicting=0) OR (v.scheme='tmdb' AND ${tvAnchorSql(alias+'.film_id')} IS NOT NULL)) IS NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN ${applicabilityKnown(alias)} THEN ${alias}.film_json ELSE '{}' END,'$.applicable') y WHERE y.value=v.source))`;
// The recorded ANCHOR VALUES (`film_json.anchors`, written with the digest at every anchor check) must equal the Film's current trusted non-conflicting claims: the same source set under a changed anchor value is a stale plan, and a
// source-level `not_applicable` row (written when the source left the plan) of a source that is applicable now is unscheduled work. A part-level typed verdict is neither.
const STALE_ANCHORS=alias=>`EXISTS (SELECT 1 FROM (SELECT column1 AS scheme FROM (VALUES ('letterboxd'),('tmdb'))) v WHERE COALESCE(json_extract(CASE WHEN ${applicabilityKnown(alias)} THEN ${alias}.film_json ELSE '{}' END,'$.anchors.'||v.scheme),'') IS NOT COALESCE((SELECT c.value FROM film_external_id c WHERE c.film_id=${alias}.film_id AND c.scheme=v.scheme AND c.trusted=1 AND c.conflicting=0 LIMIT 1),CASE v.scheme WHEN 'tmdb' THEN ${tvAnchorSql(alias+'.film_id')} END,''))`;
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
// TEMPORARY catch-up drain order: prefer Films that still carry `check_anchors` (the D6 marked residual) while the
// catch-up row is open and at least one such Film exists. An absent, closed or unreadable row, or a zero marked
// residual, is false: the pick falls back to oldest-first. One EXISTS of the same MARKED_ROW fragment the close
// statement uses; not a flag, not a window change, not a second owner.
export async function catchupMarkedPreference(env){
 try{
  const catchup=await readCatchup(env);
  if(catchup.state!=='open')return false;
  return !!(await one(db(env),`SELECT 1 AS n FROM (${MARKED_ROW}) LIMIT 1`));
 }catch{return false;}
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
// ADR 0321 decision 5: an existing Film with a TMDB id gets its release row from the same page. A Watchlist Film is asked at once; the others are spread over RELEASE_SPREAD_HOURS by rowid, so a pass never becomes one burst of TMDB requests.
export const RELEASE_SPREAD_HOURS=168;
const RELEASE_SEED=`INSERT OR IGNORE INTO catalog_enrichment_state (film_id,part,source,slot,status,due_since,updated_at,recheck_at) SELECT f.id,'release','tmdb',0,'complete',?,?,CASE WHEN EXISTS (SELECT 1 FROM watchlist_film w WHERE w.film_id=f.id) THEN ? ELSE strftime('%Y-%m-%dT%H:00:00.000Z',?,'+'||(1+f.rowid%${RELEASE_SPREAD_HOURS})||' hours') END FROM film f WHERE f.id IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM film_external_id c WHERE c.film_id=f.id AND c.scheme IN ('tmdb','tmdb_tv') AND c.trusted=1 AND c.conflicting=0) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)`;
// ---- ADR 0328: settled series enter the normal cycle by computation ----
// A Film with the TV anchor whose `film` row is at rest and that has no TMDB core row is owed its planning. Indexed from the trusted `tmdb_tv` claims; nothing new is stored and the selection is empty once every such Film is planned.
const TV_UNPLANNED=`SELECT e.film_id AS film_id FROM film_external_id e JOIN catalog_enrichment_state f ON f.film_id=e.film_id AND f.part='film' AND f.source='*' AND f.slot=0 AND f.status='active' AND f.reason IS NULL AND f.held=0 WHERE e.scheme='tmdb_tv' AND e.trusted=1 AND e.conflicting=0 AND ${tvAnchorSql('e.film_id')} IS NOT NULL AND (SELECT COUNT(*) FROM film_external_id c WHERE c.film_id=e.film_id AND c.scheme='tmdb_tv' AND c.trusted=1)=1 AND NOT EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme='tmdb_tv' AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state p WHERE p.film_id=e.film_id AND p.part='core' AND p.source='tmdb' AND p.status<>'not_applicable') AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=e.film_id) AND ${notRemoved('e.film_id')} ORDER BY e.film_id LIMIT ?`;
export const TV_PLAN_BATCH=5;
export async function dueTvFilms(env,{limit=TV_PLAN_BATCH}={}){
 return removalAware(sql=>many(db(env),sql(TV_UNPLANNED),[limit]));
}
// Sets the existing anchor-check marker under the lease and the control generation: the ordinary step then creates the rows. -> the number of Films marked
export async function markTvFilms(env,{now,leaseId,generation}){
 const films=await dueTvFilms(env);
 if(!films.length)return 0;
 const lease=leaseGuard(leaseId,now),control=controlGuard(generation);
 await db(env).prepare(`UPDATE catalog_enrichment_state SET reason='check_anchors',retry_at=NULL,due_since=?,updated_at=? WHERE part='film' AND source='*' AND slot=0 AND reason IS NULL AND film_id IN (SELECT value FROM json_each(?)) AND ${lease.sql} AND ${control.sql}`)
  .bind(now,now,JSON.stringify(films.map(row=>row.film_id)),...lease.params,...control.params).run();
 return films.length;
}

// ---- AIR-1292: which settled rows miss Russian data, and their first recheck time (the lane is `film-russian-recheck.js`) ----
// A Film of the current or previous year (or of no known year) is where translations still appear; an older one is asked rarely.
export const RECENT_RECHECK_DAYS=21,OLD_RECHECK_DAYS=84;
// Films that were settled before this lane existed and are neither on the Watchlist nor in the programme are spread over two weeks.
export const SEED_SPREAD_HOURS=336;

const CYRILLIC="GLOB '*[А-Яа-яЁё]*'";
const SETTLED="s.status IN ('complete','complete_with_gaps')";
const NO_TITLE=`s.part='localization' AND s.source IN ('tmdb','wikidata') AND s.reason='no_russian_title' AND NOT EXISTS (SELECT 1 FROM film f WHERE f.id=s.film_id AND f.original_title ${CYRILLIC}) AND NOT EXISTS (SELECT 1 FROM film_localization_source l WHERE l.film_id=s.film_id AND l.value ${CYRILLIC}) AND NOT EXISTS (SELECT 1 FROM film_dimension t WHERE t.film_id=s.film_id AND t.dimension='localization' AND t.value ${CYRILLIC})`;
const NO_SYNOPSIS=`s.part='core' AND s.source='tmdb' AND NOT ${LOCKED_CORE} AND NOT EXISTS (SELECT 1 FROM film_metadata m WHERE m.film_id=s.film_id AND m.synopsis ${CYRILLIC})`;
export const MISSING=`${SETTLED} AND ((${NO_TITLE}) OR (${NO_SYNOPSIS})) AND ${notRemoved('s.film_id')} AND NOT ${DISAGREES}`;
// Watchlist first, then the pinned published programme.
export const rankOf=id=>`CASE WHEN EXISTS (SELECT 1 FROM watchlist_film w WHERE w.film_id=${id}) THEN 0 WHEN EXISTS (SELECT 1 FROM published_epg_show h WHERE h.canonical_film_id=${id} AND h.programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open')) THEN 1 ELSE 2 END`;
export const hour=shift=>`strftime('%Y-%m-%dT%H:00:00.000Z',?,${shift})`;
export const nextShift=`'+'||(CASE WHEN COALESCE((SELECT m.year FROM film_metadata m WHERE m.film_id=s.film_id),9999)>=?-1 THEN ${RECENT_RECHECK_DAYS} ELSE ${OLD_RECHECK_DAYS} END)||' days'`;
export const yearOf=now=>Number(now.slice(0,4));
// Gives the settled rows of these Films that still miss Russian data their first recheck time, by primary key; a row that has one is left alone. `seed` (rows settled before this lane): the Watchlist and the programme
// are due at once, the others are spread. Otherwise (the Film was just served) the next question is one interval away. `guard` is the caller's write fence.
export function scheduleRussianStatement({filmIds,now,guard,seed=false}){
 const at=seed?`CASE WHEN ${rankOf('s.film_id')}<2 THEN ? ELSE ${hour(`'+'||(1+s.rowid%${SEED_SPREAD_HOURS})||' hours'`)} END`:hour(nextShift);
 return [`UPDATE catalog_enrichment_state AS s SET recheck_at=${at} WHERE s.film_id IN (SELECT value FROM json_each(?)) AND s.recheck_at IS NULL AND ${MISSING} AND ${guard.sql}`,[...(seed?[now,now]:[now,yearOf(now)]),JSON.stringify(filmIds),...guard.params]];
}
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
 const release=await readSchemaFact(handle,'film_release',async()=>!!await one(handle,"SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='film_release'"));
 const statements=[
  [`INSERT OR IGNORE INTO catalog_enrichment_state ${SEED_COLUMNS} SELECT f.id,'film','*',0,'active','check_anchors',?,?,0 FROM film f WHERE f.id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) AND ${G}`,[now,now,json,...guard.params]],
  [`UPDATE catalog_enrichment_state SET reason='check_anchors',retry_at=NULL,plan_epoch=plan_epoch+1,updated_at=? WHERE ${SETTLED_FILM_ROW} AND film_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=catalog_enrichment_state.film_id) AND ${missingExpr('catalog_enrichment_state')} AND ${G}`,[now,json,...guard.params]],
  [`UPDATE catalog_enrichment_state SET held=0 WHERE held=1 AND film_id IN (SELECT value FROM json_each(?)) AND ${G}`,[json,...guard.params]],
  ...(release?[[RELEASE_SEED+` AND ${G}`,[now,now,now,now,json,...guard.params]],
   // AIR-1292: the same page schedules the settled rows that still miss a Russian title or synopsis
   scheduleRussianStatement({filmIds:films,now,guard,seed:true})]:[]),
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
 const none="NOT EXISTS (SELECT 1 FROM catalog_enrichment_state s WHERE s.film_id=f.id AND s.part='film' AND s.source='*' AND s.slot=0) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) AND "+notRemoved('f.id');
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
// AIR-927: the per-tick Event obligation is RETIRED (owner decision 2026-12-11 on the card; ADR 0211 decision 5 as amended by ADR 0233/0247, now narrowed). A terminal tick is internal diagnostics only and owes the Events Log nothing, so
// there is no owed set to count: the answer is a constant, not a scan, and it carries no number at all (`pending` null, `retired` true), so the Monitor never shows a zero that reads as "all delivered". `delivered_at`, the coverage and the tick history are untouched.
const deliveryAggregate=async()=>({retired:true,publication:{retired:true}});

// AIR-981 U3: the Person success clock `tickProgressAt` of the shared status model (src/person-enrichment-status.js), reusable by the Monitor and the footer.
// -> `readPersonProgressAt(env,{now})`: the newest strict-ISO `personProgressAt` (key of src/person-enrichment-counters.js) over a TIME window, `null` when no tick in the window carries one, `undefined` when the read failed (unknown, never "no progress").
// ONE statement on `catalog_enrichment_tick_recent (started_at)`: the time predicate bounds the range scan (so the `state` filter never walks old or unbounded rows) and `LIMIT PERSON_PROGRESS_ROWS` caps it.
// The window (8 h) is the model's stuck threshold (6 h) plus a 2 h margin, so a success that still matters is always inside it. If more than the row cap of ticks fall in the window the oldest are dropped (only a tick spacing under ~1 min can do that).
// Only `finished`/`stopped` ticks are read: a tick left in `started` after a crash has no counts written yet (they are written at the terminal transition), so it carries no progress to count. A malformed row or value is skipped, never progress.
// `readPersonClocks` answers both clocks of that one read: `settledAt` (`personProgressAt`, a source answered) and `closedAt` (`personClosedAt`, Persons without a proven source key closed without asking anybody). A long run of such
// closures settles no lookup although the lane works, so the status model takes the later of the two as the sign of a RUNNING lane. The displayed success time and the total stop (`readTotalStop`) use the settled one only.
export const PERSON_PROGRESS_WINDOW_MS=8*3600000,PERSON_PROGRESS_ROWS=500;
const PERSON_AT=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export const PERSON_PROGRESS_SQL="SELECT counts_json FROM catalog_enrichment_tick WHERE started_at>=? AND state IN ('finished','stopped') ORDER BY started_at DESC LIMIT "+PERSON_PROGRESS_ROWS;
export async function readPersonClocks(env,{now}){
 let rows;
 try{rows=await many(db(env),PERSON_PROGRESS_SQL,[new Date(now-PERSON_PROGRESS_WINDOW_MS).toISOString()]);}catch{return undefined;}
 if(!Array.isArray(rows))return undefined;
 const later=(newest,at)=>typeof at==='string'&&PERSON_AT.test(at)&&Number.isFinite(Date.parse(at))&&(newest===null||at>newest)?at:newest;
 let settledAt=null,closedAt=null;
 for(const row of rows){
  let counts;try{counts=JSON.parse(row?.counts_json);}catch{continue;}
  settledAt=later(settledAt,counts?.personProgressAt);closedAt=later(closedAt,counts?.personClosedAt);
 }
 return {settledAt,closedAt};
}
export async function readPersonProgressAt(env,{now}){const clocks=await readPersonClocks(env,{now});return clocks===undefined?undefined:clocks.settledAt;}
// ADR 0211 Addendum 1: the facts of a total stop, read only when needed. null = inside the window a Film unit was committed or a tick carries `personProgressAt` (not `personUnits`, which also counts failed and deferred attempts); else the number of Films with an unfinished, recorded failure (whatever its retry time;
// owner-blocked, locked and disagreeing items excluded). One UNION ALL arm per partial index, named: left to itself the planner drives from the membership list instead.
export const TOTAL_STOP_WINDOW_MS=24*3600000;
export const totalStopSql=memberClause=>{
 const arm=(index,where)=>`SELECT s.film_id AS film_id FROM catalog_enrichment_state s INDEXED BY ${index} WHERE ${where} AND (s.failure_class IS NOT NULL OR s.pending_since IS NOT NULL OR s.transport_streak>0) AND COALESCE(s.reason,'')<>'owner_blocked'${memberClause} AND NOT ${LOCKED_CORE} AND NOT ${DISAGREES}`;
 return `SELECT COUNT(DISTINCT film_id) AS films FROM (${arm('catalog_enrichment_state_runnable',RUNNABLE_PART_WHERE)} UNION ALL ${arm('catalog_enrichment_state_anchor',ANCHOR_WHERE)})`;
};
async function readTotalStop(handle,{now,memberClause,progressAt}){
 const from=new Date(now-TOTAL_STOP_WINDOW_MS).toISOString();
 if(progressAt!==null&&progressAt>=from)return null;
 const committed=await one(handle,"SELECT 1 AS found FROM catalog_enrichment_tick WHERE (COALESCE(json_extract(counts_json,'$.units'),0)>0 OR json_extract(counts_json,'$.personProgressAt') IS NOT NULL) AND started_at>=? LIMIT 1",[from]);
 if(committed)return null;
 return {films:Number((await one(handle,totalStopSql(memberClause)))?.films??0)};
}

export async function readMonitorFacts(env,{now}){
 const handle=db(env);
 const iso=new Date(now).toISOString();
 const first=(sql,params=[])=>one(handle,sql,params);
 let control;
 try{control=await first('SELECT state,generation,updated_at FROM catalog_enrichment_control WHERE id=1');}
 catch(error){if(absentTable(error))return {configured:false,reason:'schema_missing'};throw failed('film_person_unavailable',error);}
 if(!control)return {configured:false,reason:'no_control'};
 // AIR-811: the due and runnable counts use the SAME predicate as the pick (membership while the flag is off, the control predicate while it is on), so the Monitor never reports work the drainer will not take.
 const universal=await readUniversal(env);
 const memberClause=` AND ${justifiedFilms(universal.enabled)} AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.film_id)`;
 const [scopes,tick,progress,record,lease,due,transport,attention,repair,delivery,catchup,personTicks]=await Promise.all([
  first('SELECT COUNT(*) AS n FROM catalog_enrichment_scope WHERE enabled=1'),
  first("SELECT tick_id,state,started_at,finished_at FROM catalog_enrichment_tick WHERE tick_id NOT LIKE 'person:%' ORDER BY started_at DESC LIMIT 1"),
  first("SELECT MAX(started_at) AS at FROM catalog_enrichment_tick WHERE COALESCE(json_extract(counts_json,'$.units'),0)>0"),
  first("SELECT summary_json FROM projection_run WHERE projection='catalog_enrichment_run'"),
  first("SELECT lease_until FROM projection_run WHERE projection='catalog_enrichment' AND lease_id IS NOT NULL"),
  first(`SELECT COUNT(DISTINCT film_id) AS films,MIN(due_since) AS oldest FROM (SELECT s.film_id AS film_id,s.due_since AS due_since FROM catalog_enrichment_state s WHERE ${RUNNABLE_PART_WHERE} AND COALESCE(s.retry_at,'')<=?${memberClause} AND NOT ${LOCKED_CORE} AND NOT ${DISAGREES} UNION ALL SELECT s.film_id AS film_id,s.due_since AS due_since FROM catalog_enrichment_state s WHERE ${ANCHOR_WHERE} AND COALESCE(s.retry_at,'')<=?${memberClause} UNION ALL SELECT s.film_id AS film_id,s.due_since AS due_since FROM catalog_enrichment_state s WHERE ${OCCUPANCY_PART_WHERE} AND ${notRemoved('s.film_id')} AND COALESCE(s.retry_at,'')<=?${memberClause} AND NOT ${LOCKED_CORE} AND NOT ${DISAGREES})`,[iso,iso,iso]),
  many(handle,"SELECT source,MIN(pending_since) AS since,COUNT(DISTINCT film_id) AS films FROM catalog_enrichment_state WHERE part<>'film' AND status IN ('due','deferred_repair') AND pending_since IS NOT NULL GROUP BY source"),
  many(handle,"SELECT status,source,COUNT(*) AS n FROM catalog_enrichment_state WHERE status IN ('identity_disagreement','needs_attention') GROUP BY status,source"),
  many(handle,"SELECT source,COUNT(*) AS n,MIN(updated_at) AS oldest FROM catalog_enrichment_state WHERE status='deferred_repair' GROUP BY source"),
  deliveryAggregate(),
  readCatchup(env),
  readPersonClocks(env,{now}),
 ]);
 const totalStop=await readTotalStop(handle,{now:Date.parse(iso),memberClause,progressAt:progress?.at??null});
 let run=null;
 // the signals, the merged-away `present` rows and a due catch-up page are runnable work too: the same eligibility as the pick
 let signals=null;try{signals=await runnableSignals(env,{now:iso,limit:50,universal:universal.enabled});}catch{signals=null;}
 const moot=await mootPending(env);
 const catchupDue=catchup.state==='open'&&(!catchup.nextAt||catchup.nextAt<=iso);
 try{const parsed=record?.summary_json?JSON.parse(record.summary_json):null;run=parsed&&typeof parsed==='object'?{phase:parsed.phase||null,at:parsed.at||null,wakeAt:parsed.wakeAt||null,instance:parsed.instance||null}:null;}catch{run=null;}
 return {configured:true,control:{state:control.state,generation:Number(control.generation)},enabledScopes:Number(scopes?.n??0),
  lastTick:tick?{state:tick.state,startedAt:tick.started_at,finishedAt:tick.finished_at}:null,progressAt:progress?.at??null,personProgressAt:personTicks===undefined?undefined:personTicks.settledAt,personClosedAt:personTicks?.closedAt??null,run,leaseUntil:lease?.lease_until??null,
  due:{films:Number(due?.films??0),oldestDueSince:due?.oldest??null},
  controlAt:control.updated_at??null,totalStop,
  // AIR-811: the other runnable work of the pick's eligibility (signals, merged-away `present` rows, a due catch-up page), shown beside the Film count and never judged here
  work:{signals:signals===null?null:signals.length,moot,catchup:catchupDue,oldestAt:[...(signals||[]).map(row=>row.armedAt),catchupDue?(catchup.passStartedAt||null):null].filter(Boolean).sort()[0]??null},
  // AIR-811: shown, never judged here: the universal flag state and the catch-up row (state, pass, last residual), read from the same tables the pick uses
  universal:{schema:universal.schema,enabled:universal.enabled},catchup:{state:catchup.state,pass:catchup.pass??null,lastResidual:catchup.lastResidual??null,closedAt:catchup.closedAt??null},
  transport:Object.fromEntries(transport.map(row=>[row.source,{since:row.since,films:Number(row.films)}])),
  attention:attention.map(row=>({status:row.status,source:row.source,count:Number(row.n)})),
  repair:repair.map(row=>({source:row.source,count:Number(row.n),oldestAt:row.oldest})),
  // AIR-927: shown, never judged. The per-tick delivery obligation is RETIRED: `pending` is null and `retired` is true, never a zero that could read as "everything delivered"
  delivery:{pending:null,retired:true,oldestAt:null,
   // the Events publication fact receives `{retired:true}` for this carrier (no count, no scan of the tick history)
   ...(delivery?.publication?{publication:delivery.publication}:{})}};
}

// ADR 0290: the lane of the Person executor as the Person status model reads it: its newest tick and the Catalog Enrichment control. Its lease spans the pauses between slices, so it is never handed in: progress and waiting
// work alone decide stale and stuck.
export async function readPersonLane(env,controlState){
 const handle=db(env);
 // bounded to the last day of the started_at index: tick rows are not pruned, so an unbounded read would sort or walk all of them
 const tick=await one(handle,"SELECT started_at FROM catalog_enrichment_tick INDEXED BY catalog_enrichment_tick_recent WHERE started_at>=? AND tick_id>='person:' AND tick_id<'person;' ORDER BY started_at DESC LIMIT 1",[new Date(Date.now()-86400000).toISOString()]);
 return {configured:true,control:{state:controlState},lastTick:tick?{startedAt:tick.started_at}:null};
}

// AIR-981 U2: the LANE input of the Person status model for the footer (`configured`, `control.state`, `lastTick.startedAt`; `{configured:false}` when the schema or the control row is absent), from bounded read-only
// statements, plus `tickProgressAt` from the ONE shared time-window reader `readPersonProgressAt` above (`undefined`, a failed read, is passed on as null: the model says unknown).
export async function readPersonStatusInputs(env,{now}){
 const handle=db(env);
 const first=(sql,params=[])=>one(handle,sql,params);
 // The production default (person scope absent, not activated or disabled) is decided by the scope row ALONE (src/person-enrichment-status.js `scopeVerdict` runs before any lane or progress fact), so that answer needs neither
 // the lane nor the progress reads. Any other outcome of this read (a missing table, a failed read, an unusual value) falls through to the full read below, so the model output is unchanged.
 try{
  const scope=await first("SELECT activated,enabled,bootstrap_state FROM catalog_enrichment_scope WHERE scope='person'");
  const known=['none','running','done'];
  if(!scope||(known.includes(scope.bootstrap_state)&&(scope.activated===0||(scope.activated===1&&scope.enabled===0))))return {sharedLane:null,tickProgressAt:null};
 }catch{/* full read below */}
 let control;
 try{control=await first('SELECT state FROM catalog_enrichment_control WHERE id=1');}
 catch(error){if(absentTable(error))return {sharedLane:{configured:false,reason:'schema_missing'},tickProgressAt:null};throw failed('film_person_unavailable',error);}
 if(!control)return {sharedLane:{configured:false,reason:'no_control'},tickProgressAt:null};
 let lane;
 try{lane=await readPersonLane(env,control.state);}catch(error){throw failed('film_person_unavailable',error);}
 const clocks=await readPersonClocks(env,{now:Date.parse(now)});
 return {sharedLane:lane,tickProgressAt:clocks?.settledAt??null,tickClosedAt:clocks?.closedAt??null};
}

// AIR-1152: the footer's bounded read of Catalog Enrichment: the control row, the latest run among the last 200 ticks (Person ticks are skipped) and the number of
// the Monitor's open incidents of this stream. Undefined where the schema or the control row is absent.
// The newest Person backlog the drain measured (work rows that are due or deferred, about once an hour), from a bounded read of the newest ticks. null = none among them or no tick table; a failed read throws.
export async function readFooterPersonBacklog(env){
 let row;
 try{row=await one(db(env),"SELECT started_at,json_extract(counts_json,'$.personBacklog') AS n FROM (SELECT started_at,counts_json FROM catalog_enrichment_tick ORDER BY started_at DESC LIMIT 500) WHERE json_extract(counts_json,'$.personBacklog') IS NOT NULL ORDER BY started_at DESC LIMIT 1");}
 catch(error){if(absentTable(error))return null;throw new Error('catalog_enrichment_footer_unread',{cause:error});}
 return Number.isInteger(row?.n)&&row.n>=0?{count:row.n,at:row.started_at}:null;
}
export async function readFooterFacts(env){
 const handle=db(env);
 let control;
 try{control=await one(handle,'SELECT state FROM catalog_enrichment_control WHERE id=1');}
 catch(error){if(absentTable(error))return undefined;throw new Error('catalog_enrichment_footer_unread',{cause:error});}
 if(!control)return undefined;
 const tick=await one(handle,"SELECT state,finished_at,json_extract(counts_json,'$.stop') AS stop FROM (SELECT tick_id,state,finished_at,started_at,counts_json FROM catalog_enrichment_tick ORDER BY started_at DESC LIMIT 200) WHERE tick_id NOT LIKE 'person:%' ORDER BY started_at DESC LIMIT 1");
 let incidents=0;
 try{incidents=Number((await one(handle,"SELECT COUNT(*) AS n FROM monitor_incident WHERE stream='catalog_enrichment' AND phase='open'"))?.n??0);}
 catch(error){if(!absentTable(error))throw new Error('catalog_enrichment_footer_unread',{cause:error});}
 return {state:control.state,tickState:tick?.state??null,tickStop:tick?.stop??null,finishedAt:tick?.finished_at??null,incidents};
}

// ---- the run outbox (ADR 0211 decision 5 as amended by ADR 0219, ADR 0233 and ADR 0247; AIR-927) ----
// One row of `catalog_enrichment_tick` per run: `started`, then `finished` or `stopped` with its counts. The row is INTERNAL DIAGNOSTICS and the input of the episode report. Since AIR-927 it is no longer a journal obligation: nothing
// publishes a per-tick Event, nothing retries one, and a tick that was undelivered or outside every episode is not owed either. Only the episode report (src/catalog-enrichment-episode-d1.js) reaches the Events Log as type
// `catalog_enrichment`. The tick rows, their `delivered_at`, `covered` and receipts are never rewritten or deleted here; a pinned Workflow instance of an OLDER version can still run its own delivery until it ends (see the deployment runbook).
