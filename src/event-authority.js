// AIR-796 / ADR 0240 decision 8 (H2 steps 6 and 10, Accepted). The ONE Events authority marker `event_authority` (migration 0062, schema 62) and the routing contract every Event
// writer and reader shares. INERT: the marker is inserted as `r2`, no runtime path is switched by this module, and the legacy R2 / event_publication / merged-reader paths are
// unchanged. Its only runtime effect is that the shared D1 publisher (src/event-record-store.js) and the D1 reader (src/event-record-reader.js) of 0059 refuse until the marker is `d1`.
//
// Two modes, one transition: `r2` (the legacy journal serves and takes every write; D1 Event rows, archive rows included, are hidden) and `d1` (the D1 tables serve and take every
// write; the legacy journal is never read or written again). `d1` is terminal (the triggers of 0062 enforce it). There is no third routing state and no per-type mode: the marker is only the single
// switch that follows the final fenced parity pass. The C2 window additionally uses ONE temporary, reversible WRITE-ADMISSION flag (staged carrier migrations/staged/event-write-admission.sql, read below as `authority.admission`),
// which is deliberately NOT part of the route: readers and routing ignore it, so closing writes never interrupts the legacy feed.
//
// Safety invariants (the pattern of src/letterboxd-admission-authority.js, ADR 0207 decision 1):
// - LEGACY ROUTING NEEDS POSITIVE PROOF. A path may take the legacy route only when (a) a FRESH read proves the marker migration is not installed (schema version below 62 AND no object of
//   it at all) or (b) the installed marker row proves `r2`, with every table, trigger and guard of the integrity contract present. An unreadable database, a partial or stripped install, a
//   missing row at or above the migration's version, an invalid row or a version mismatch is `event_authority_unavailable`: it never defaults to legacy. A request with NO D1 binding is a
//   compatibility context only (the legacy-only fixture environment, as the other markers of this Worker treat it): it is not positive proof for a misconfigured production binding, which
//   always exists, and a binding that fails to answer is `unavailable`.
// - D1 NEVER FALLS BACK TO LEGACY. `d1` serves from D1 only. A D1 failure is `event_authority_unavailable` / an explicit degraded error, never a legacy answer or a legacy write.
// - THE D1 FENCE IS ATOMIC ONLY WITHIN ONE D1 BATCH. The D1 publisher asserts `d1` at the generation it read inside its own batch, and a legacy writer's D1 batch carries
//   `legacyBatchCondition`; a false assertion rolls that whole batch back (including a missing marker row: the fence is an INSERT that always evaluates). Before the switch no such D1
//   batch of the publisher can commit, and after it no legacy D1 batch can. `guardLegacyEventWrite` is only a FRESH PRECHECK before an external effect such as an R2 put: it is not a
//   transaction with that effect, and a switch may land between the check and the put. The cross-store guarantee (no legacy R2 write after the switch) is the C2 writer quiescence, drain
//   and old-instance exclusion proof of ADR 0240 decision 8, not this module, and no new lock or hold is introduced here.
// - ONE CONTRACT FOR EVERY PATH. The routing, the guard and the conditions take no Event type and no writer name: admission of every type, a lifecycle mutation of an existing Event and
//   the owner-only direct paths use the same entry points, and nothing here orders the adapters relative to each other.
import {database,failed,one,many} from './film-person-authority.js';

export const EVENT_AUTHORITY_SCHEMA=62;
export const EVENT_AUTHORITY_MODES=Object.freeze(['r2','d1']);
export const EVENT_AUTHORITY_TABLES=Object.freeze(['event_authority','event_authority_assert']);
export const EVENT_AUTHORITY_TRIGGERS=Object.freeze(['event_authority_assert_insert','event_authority_one_way','event_authority_chain','event_authority_no_replace','event_authority_keep']);
const TABLE='event_authority';
const FENCE_TABLE='event_authority_assert';
const ADMISSION_TABLE='event_write_admission';
const INFLIGHT_TABLE='event_write_inflight';
export const eventWriteClosedError=()=>failed('event_write_closed');

const unavailable=(cause,reason)=>{if(cause?.code==='write_uncertain'||cause?.name==='BudgetExceeded')return cause;const error=failed('event_authority_unavailable',cause);if(reason)error.reason=reason;return error;};
// A D1 path refused while the legacy journal is authoritative (`r2`, or the migration is absent).
export const eventAuthorityLegacyError=()=>failed('event_authority_legacy');
// A legacy path refused after the switch (`d1`): the legacy journal is never written again.
export const eventAuthorityD1Error=()=>failed('event_authority_d1');

const list=values=>values.map(name=>"'"+name+"'").join(',');
// One probe row: the contract row, every object of the marker by name (any of them present counts as residue), the tables and the five triggers on their own tables, and the text of the
// fence trigger (the named abort that makes an assertion fail) and of the one-way, chain and no-replace triggers (the integrity contract), so a missing, wrong-target or stripped object
// is never taken for an installed authority, and trigger-only residue below the version is never taken for legitimate absence.
const HEAD_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,(SELECT typeof(version) FROM schema_contract WHERE id=1) AS version_type,(SELECT COUNT(*) FROM schema_contract) AS contract_rows,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'event_authority%') AS reserved,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ("+list(EVENT_AUTHORITY_TABLES)+")) AS tables,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND ((name='event_authority_assert_insert' AND tbl_name='"+FENCE_TABLE+"') OR (name IN ('event_authority_one_way','event_authority_chain','event_authority_no_replace','event_authority_keep') AND tbl_name='"+TABLE+"'))) AS triggers";
const DEFS_SQL="SELECT name,tbl_name,sql FROM sqlite_master WHERE name LIKE 'event_authority%'";
// The pinned contract: the normalized stored definition of every object of migration 0062 (comments dropped, whitespace collapsed). The probe compares the live sqlite_master text with it, so a
// same-named but stripped, no-op or re-targeted trigger, or a sink without its CHECK, is never taken for an installed authority. tests/migration-0062-event-authority.mjs proves these texts equal the migration's.
export const normalizeSql=text=>String(text||'').replace(/--[^\n]*/g,'').replace(/\s+/g,' ').trim();
export const EVENT_AUTHORITY_CANONICAL=Object.freeze({
 event_authority:"CREATE TABLE event_authority ( id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN ('r2', 'd1')), generation INTEGER NOT NULL CHECK (generation >= 0), switched_at TEXT CHECK (switched_at IS NULL OR (length(switched_at) BETWEEN 20 AND 32 AND substr(switched_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND substr(switched_at, 11, 1) = 'T' AND substr(switched_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND substr(switched_at, -1) = 'Z' AND switched_at NOT GLOB '*[^0-9TZ:.-]*')), CHECK ((mode = 'd1') = (switched_at IS NOT NULL)), CHECK ((mode = 'r2' AND generation = 0) OR (mode = 'd1' AND generation = 1)) ) STRICT",
 event_authority_assert:"CREATE TABLE event_authority_assert ( ok INTEGER NOT NULL, CONSTRAINT event_authority_assert_ok CHECK (ok = 1) ) STRICT",
 event_authority_assert_insert:"CREATE TRIGGER event_authority_assert_insert BEFORE INSERT ON event_authority_assert FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'event_authority_fence') WHERE NEW.ok IS NOT 1; SELECT RAISE(IGNORE); END",
 event_authority_chain:"CREATE TRIGGER event_authority_chain BEFORE UPDATE ON event_authority FOR EACH ROW WHEN (NEW.mode <> OLD.mode AND (NOT (OLD.mode = 'r2' AND NEW.mode = 'd1') OR NEW.generation <= OLD.generation)) OR (NEW.mode = OLD.mode AND NEW.generation <> OLD.generation) BEGIN SELECT RAISE(ABORT, 'event_authority_chain'); END",
 event_authority_keep:"CREATE TRIGGER event_authority_keep BEFORE DELETE ON event_authority FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'event_authority_keep'); END",
 event_authority_no_replace:"CREATE TRIGGER event_authority_no_replace BEFORE INSERT ON event_authority FOR EACH ROW WHEN EXISTS (SELECT 1 FROM event_authority) OR NEW.mode <> 'r2' BEGIN SELECT RAISE(ABORT, 'event_authority_no_replace'); END",
 event_authority_one_way:"CREATE TRIGGER event_authority_one_way BEFORE UPDATE ON event_authority FOR EACH ROW WHEN (OLD.mode = 'd1' AND NEW.mode <> 'd1') OR NEW.generation < OLD.generation OR (OLD.switched_at IS NOT NULL AND NEW.switched_at IS NOT OLD.switched_at) BEGIN SELECT RAISE(ABORT, 'event_authority_one_way'); END",
});
const ROW_SQL='SELECT a.mode AS mode,a.generation AS generation,a.switched_at AS switched_at FROM '+TABLE+' a WHERE a.id=1';

// A FRESH read. -> {mode, proof, generation, installed, version}
//   proof 'not_installed' (no binding, or schema below 62 and no table): legacy.   proof 'explicit_r2' (the row says r2): legacy.   proof 'd1' (the row says d1).
// Anything that is not one of these three answers throws `event_authority_unavailable`.
export async function readEventAuthority(env){
 const db=database(env);
 if(!db)return {mode:'r2',proof:'not_installed',generation:0,installed:false,version:null,admission:{installed:false,closed:false}};
 let head;
 try{head=await one(db,HEAD_SQL);}catch(error){throw unavailable(error,'read_failed');}
 if(!head||Number(head.contract_rows)!==1||head.version_type!=='integer'||!Number.isInteger(Number(head.version)))throw unavailable(new Error('event_authority_contract_invalid'),'contract_invalid');
 const version=Number(head.version),reserved=Number(head.reserved);
 if(reserved===0){
  // The only legitimate absence is a schema BELOW the migration AND no object of it at all (trigger-only or index-only residue is a damaged install, never absence). At 62 or later
  // a missing marker is a damaged schema.
  if(version<EVENT_AUTHORITY_SCHEMA)return {mode:'r2',proof:'not_installed',generation:0,installed:false,version,admission:{installed:false,closed:false}};
  throw unavailable(new Error('event_authority_missing_at_schema_'+version),'table_missing');
 }
 // Something of the marker exists: all of it must, with the integrity contract (tables, the five triggers on their own tables, the named fence abort, the one-way, chain, no-replace
 // and keep guards). A partial, stripped or wrong-target install never authorizes a route.
 if(reserved!==EVENT_AUTHORITY_TABLES.length+EVENT_AUTHORITY_TRIGGERS.length||Number(head.tables)!==EVENT_AUTHORITY_TABLES.length||Number(head.triggers)!==EVENT_AUTHORITY_TRIGGERS.length)throw unavailable(new Error('event_authority_partial'),'partial');
 let defs;
 try{defs=await many(db,DEFS_SQL);}catch(error){throw unavailable(error,'read_failed');}
 const found=new Map(defs.map(d=>[d.name,d]));
 const intact=Object.keys(EVENT_AUTHORITY_CANONICAL).every(name=>found.has(name)&&normalizeSql(found.get(name).sql)===EVENT_AUTHORITY_CANONICAL[name]);
 if(!intact||found.size!==Object.keys(EVENT_AUTHORITY_CANONICAL).length)throw unavailable(new Error('event_authority_integrity'),'integrity');
 // The objects exist but the version is below the migration's: the file was applied outside the chain. That is not a state this code can vouch for.
 if(version<EVENT_AUTHORITY_SCHEMA)throw unavailable(new Error('event_authority_version_'+version),'version_mismatch');
 let row;
 try{row=await one(db,ROW_SQL);}catch(error){throw unavailable(error,'read_failed');}
 if(!row)throw unavailable(new Error('event_authority_row_missing'),'row_missing');
 const generation=Number(row.generation);
 const valid=(row.mode==='r2'&&generation===0&&row.switched_at==null)||(row.mode==='d1'&&generation===1&&typeof row.switched_at==='string');
 if(!valid)throw unavailable(new Error('event_authority_row_invalid'),'invalid_row');
 const admission=await readWriteAdmission(db);
 return {mode:row.mode,proof:row.mode==='r2'?'explicit_r2':'d1',generation,installed:true,version,admission,switchedAt:row.switched_at??null};
}

// The TEMPORARY write-admission control of the C2 window (staged carrier migrations/staged/event-write-admission.sql). It is NOT part of the routing contract: `eventRoute` and every reader ignore it, so closing
// writes never interrupts the legacy feed. -> {installed, closed}. Absent table = {installed:false,closed:false}; an unreadable or invalid row is `event_authority_unavailable` (never "open").
async function readWriteAdmission(db){
 let present;
 try{present=await one(db,"SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='"+ADMISSION_TABLE+"') AS n");}catch(error){throw unavailable(error,'read_failed');}
 if(!present||Number(present.n)===0)return {installed:false,closed:false};
 let row;
 try{row=await one(db,'SELECT closed FROM '+ADMISSION_TABLE+' WHERE id=1');}catch(error){throw unavailable(error,'read_failed');}
 if(!row||(Number(row.closed)!==0&&Number(row.closed)!==1))throw unavailable(new Error('event_write_admission_invalid'),'admission_invalid');
 return {installed:true,closed:Number(row.closed)===1};
}

// Pure. The route of a read authority: 'legacy' or 'd1'. An authority that is not one of the proven states throws `event_authority_unavailable`.
export function eventRoute(authority){
 if(!authority||typeof authority!=='object')throw unavailable(new Error('no_authority'),'no_authority');
 if(authority.mode==='r2'&&(authority.proof==='not_installed'||authority.proof==='explicit_r2'))return 'legacy';
 if(authority.mode==='d1'&&authority.proof==='d1'&&authority.generation===1)return 'd1';
 throw unavailable(new Error('authority_inconsistent'),'inconsistent');
}
// The route of one request at its start, without refusing: {route:'legacy'|'d1', authority}. Throws `event_authority_unavailable`.
export async function eventRouteNow(env){
 const authority=await readEventAuthority(env);
 return {route:eventRoute(authority),authority};
}
// Pure. Archive rows (an imported historical Event) are visible to a reader only on the `d1` route: before the switch the legacy journal is the one history and importing or
// re-importing is invisible to every reader (ADR 0240 decision 8, "archive hidden before the switch").
export const archiveVisible=route=>route==='d1';

// The gate of a D1 writer or reader: the fresh authority when it proves `d1`, else the explicit refusal. `legacy` -> `event_authority_legacy`; unreadable -> `event_authority_unavailable`.
export async function requireD1Route(env){
 const authority=await readEventAuthority(env);
 if(eventRoute(authority)!=='d1')throw eventAuthorityLegacyError();
 return authority;
}

// The PRECHECK immediately before a LEGACY effect (an R2 put or delete of events/items/, a 0057 publication row, a legacy mutation): FRESH, never a request-scope copy, so a request that
// read `r2` at its start refuses when the switch is already visible. It is not atomic with an R2 effect (the C2 proof is); `d1` and an unavailable marker both refuse. -> the authority read.
export async function guardLegacyEventWrite(env){
 const authority=await readEventAuthority(env);
 if(eventRoute(authority)!=='legacy')throw eventAuthorityD1Error();
 // The temporary write admission (C2 window): a closed admission refuses the legacy put before it happens. A precheck only (not atomic with the R2 effect); the residual is one in-flight put.
 if(authority.admission?.closed)throw eventWriteClosedError();
 return authority;
}

const ABSENT="NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('"+TABLE+"','"+FENCE_TABLE+"'))";
const R2_ROW='EXISTS (SELECT 1 FROM '+TABLE+" WHERE id=1 AND mode='r2' AND generation=?)";
const D1_ROW='EXISTS (SELECT 1 FROM '+TABLE+" WHERE id=1 AND mode='d1' AND generation=?)";

// The condition a LEGACY fenced D1 batch asserts: {sql, params}, one boolean expression. Read as "migration absent": the tables must STILL be absent at commit (a batch prepared before the
// migration was applied cannot commit after it; the statement never names the missing table, which would fail at prepare time). Read as `r2`: the row must still say `r2` at the same
// generation. Any other authority has no legacy batch.
export function legacyBatchCondition(authority,{allowClosed=false}={}){
 if(eventRoute(authority)!=='legacy')throw eventAuthorityD1Error();
 if(authority.proof==='not_installed')return {sql:ABSENT,params:[]};
 return {sql:R2_ROW+admissionClause(authority,allowClosed),params:[authority.generation]};
}
// The write-admission clause of a fenced batch: only when the control was INSTALLED at the read. It asserts `closed=0` at commit, atomically with the batch. The history import passes `allowClosed` (its final pass is the one
// writer that must run while the others are closed).
const admissionClause=(authority,allowClosed)=>!allowClosed&&authority.admission?.installed?' AND EXISTS (SELECT 1 FROM '+ADMISSION_TABLE+' WHERE id=1 AND closed=0)':'';
// The condition a D1 fenced batch asserts: mode `d1` at the generation the caller read. Only a `d1` authority has one.
export function d1BatchCondition(authority){
 if(eventRoute(authority)!=='d1')throw eventAuthorityLegacyError();
 return {sql:D1_ROW+admissionClause(authority,false),params:[authority.generation]};
}
// The fence statement of a condition (the caller prepares it on its own binding): an INSERT of the condition's value into the write-only sink `event_authority_assert`. The INSERT always
// evaluates (there is no fence row whose absence could turn it into a no-op), a false, NULL or missing-marker condition aborts the WHOLE batch with `event_authority_fence`, and nothing is
// stored. It names the sink, so it can only be prepared where the marker is installed: a legacy batch read as "migration absent" asserts the ABSENT condition through its own existing
// mechanism instead. Atomic only within the one D1 batch; it is not a transaction with an R2 effect.
export const FENCE_SQL_PREFIX='INSERT INTO '+FENCE_TABLE+' (ok) SELECT coalesce((';
export function fenceStatement(env,condition){
 return env.DB.prepare(FENCE_SQL_PREFIX+condition.sql+'),0)').bind(...condition.params);
}
// The named abort of the sink trigger, or the sink's own CHECK when that trigger is missing: both are a refused (false) assertion.
export const FENCE_VIOLATION=/event_authority_fence|event_authority_assert_ok/;

// ---- the in-flight bracket of a LEGACY Event effect (C2 window, temporary; retired with the legacy writers) ------------------------------------------------------------------------------------------------
// ONE shared seam for every legacy R2 journal effect (a put or delete under events/items/ or events/pub/, a publication commit, a legacy mutation). `withLegacyEventWrite(env, writer, effect)`:
//   1. the marker/closed precheck (`guardLegacyEventWrite`), then REGISTRATION: one batch inserts a token only while the admission row says `closed=0` and asserts that it did, so a registration either
//      happens before the close (and is counted by the drain) or is refused (`event_write_closed`); there is no third outcome;
//   2. the effect runs;
//   3. the token is released ONLY after the effect returned (settled). An effect that threw has an unknown outcome (the put may have landed), so its token stays UNRESOLVED unless the error carries
//      `noEffect` (a refusal raised before any put). No timer, no TTL and no automatic recovery releases a token: an unresolved token stops the switch and is the owner's to dispose.
// Without the admission control installed there is no registration (the C2 preflight requires it installed). The effect's result and errors pass through unchanged.
export async function withLegacyEventWrite(env,writer,effect){
 const authority=await guardLegacyEventWrite(env);
 let token=null;
 if(authority.admission?.installed){
  token=globalThis.crypto.randomUUID();
  try{
   // The registration commits only while the marker STILL proves `r2` at the generation just read AND admission is open (one commit-time condition, `legacyBatchCondition`), then the insert must change one row.
   await env.DB.batch([
    fenceStatement(env,legacyBatchCondition(authority)),
    env.DB.prepare('INSERT INTO '+INFLIGHT_TABLE+' (token,writer,registered_at) SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM '+ADMISSION_TABLE+' WHERE id=1 AND closed=0)').bind(token,String(writer).slice(0,64),new Date().toISOString()),
    fenceStatement(env,{sql:'changes() = 1',params:[]}),
   ]);
  }catch(error){
   if(FENCE_VIOLATION.test(String(error?.message??error)))throw eventWriteClosedError();
   throw unavailable(error,'registration_failed');
  }
 }
 let result;
 try{result=await effect();}
 catch(error){
  if(token&&error?.noEffect===true)await releaseLegacyEventWrite(env,token);
  throw error;
 }
 if(token)await releaseLegacyEventWrite(env,token);
 return result;
}
// A failed release leaves the token unresolved (the safe direction: it blocks the drain and the owner reconciles it); it never fails the settled effect.
async function releaseLegacyEventWrite(env,token){
 try{await env.DB.prepare('DELETE FROM '+INFLIGHT_TABLE+' WHERE token=?').bind(token).run();return true;}
 catch{return false;}
}
// The drain proof: admission closed AND no unresolved registration. -> {installed, closed, unresolved:[{token,writer,registered_at}], drained}. Read-only.
export async function legacyEventWritesDrained(env){
 const authority=await readEventAuthority(env);
 if(!authority.admission?.installed)return {installed:false,closed:false,unresolved:[],drained:false};
 const rows=await many(database(env),'SELECT token,writer,registered_at FROM '+INFLIGHT_TABLE+' ORDER BY registered_at');
 return {installed:true,closed:authority.admission.closed,unresolved:rows,drained:authority.admission.closed&&rows.length===0};
}
