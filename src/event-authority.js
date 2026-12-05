// AIR-796 / ADR 0240 decision 8 (H2 steps 6 and 10, Accepted). The ONE Events authority marker `event_authority` (migration 0061, schema 61) and the routing contract every Event
// writer and reader shares. INERT: the marker is inserted as `r2`, no runtime path is switched by this module, and the legacy R2 / event_publication / merged-reader paths are
// unchanged. Its only runtime effect is that the shared D1 publisher (src/event-record-store.js) and the D1 reader (src/event-record-reader.js) of 0059 refuse until the marker is `d1`.
//
// Two modes, one transition: `r2` (the legacy journal serves and takes every write; D1 Event rows, archive rows included, are hidden) and `d1` (the D1 tables serve and take every
// write; the legacy journal is never read or written again). `d1` is terminal (the triggers of 0061 enforce it). There is no `closed` state, no per-type mode and no universal hold:
// the quiescence of decision 8 uses the existing writer, drain and admission controls, and this marker is only the single switch that follows the final fenced parity pass.
//
// Safety invariants (the pattern of src/letterboxd-admission-authority.js, ADR 0207 decision 1):
// - LEGACY ROUTING NEEDS POSITIVE PROOF. A path may take the legacy route only when (a) a FRESH read proves the marker migration is not installed (schema version below 61 AND the table
//   absent) or (b) the installed marker row proves `r2`. An unreadable database, a partial schema, a missing row at or above the migration's version, an invalid row or a version
//   mismatch is `event_authority_unavailable`: it never defaults to legacy. (A request with NO D1 binding is not a database, so it has no marker: the legacy `not_installed` state, as
//   the other markers of this Worker treat it. Production always has the binding, and a binding that fails to answer is `unavailable`.)
// - D1 NEVER FALLS BACK TO LEGACY. `d1` serves from D1 only. A D1 failure is `event_authority_unavailable` / an explicit degraded error, never a legacy answer or a legacy write.
// - NO DUAL WRITES. The D1 publisher asserts `d1` at the generation it read inside its own batch; a legacy writer calls `guardLegacyEventWrite` as its last awaited step before an effect
//   and, for a D1 batch, carries `legacyBatchCondition`. Both refuse once the marker is `d1`, and `d1` is terminal, so after the switch no legacy write can commit and before it no D1
//   write can. A writer that read `r2` at its request start still refuses at its own commit.
// - ONE CONTRACT FOR EVERY PATH. The routing, the guard and the conditions take no Event type and no writer name: admission of every type, a lifecycle mutation of an existing Event and
//   the owner-only direct paths use the same entry points, and nothing here orders the adapters relative to each other.
import {database,failed,one} from './film-person-authority.js';

export const EVENT_AUTHORITY_SCHEMA=61;
export const EVENT_AUTHORITY_MODES=Object.freeze(['r2','d1']);
export const EVENT_AUTHORITY_TABLES=Object.freeze(['event_authority','event_authority_cas']);
const TABLE='event_authority';
const FENCE_TABLE='event_authority_cas';

const unavailable=(cause,reason)=>{const error=failed('event_authority_unavailable',cause);if(reason)error.reason=reason;return error;};
// A D1 path refused while the legacy journal is authoritative (`r2`, or the migration is absent).
export const eventAuthorityLegacyError=()=>failed('event_authority_legacy');
// A legacy path refused after the switch (`d1`): the legacy journal is never written again.
export const eventAuthorityD1Error=()=>failed('event_authority_d1');

const HEAD_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,(SELECT typeof(version) FROM schema_contract WHERE id=1) AS version_type,(SELECT COUNT(*) FROM schema_contract) AS contract_rows,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('"+TABLE+"','"+FENCE_TABLE+"')) AS installed";
const ROW_SQL='SELECT a.mode AS mode,a.generation AS generation,a.switched_at AS switched_at,(SELECT COUNT(*) FROM '+FENCE_TABLE+' WHERE id=1 AND ok=1) AS fence FROM '+TABLE+' a WHERE a.id=1';

// A FRESH read. -> {mode, proof, generation, installed, version}
//   proof 'not_installed' (no binding, or schema below 61 and no table): legacy.   proof 'explicit_r2' (the row says r2): legacy.   proof 'd1' (the row says d1).
// Anything that is not one of these three answers throws `event_authority_unavailable`.
export async function readEventAuthority(env){
 const db=database(env);
 if(!db)return {mode:'r2',proof:'not_installed',generation:0,installed:false,version:null};
 let head;
 try{head=await one(db,HEAD_SQL);}catch(error){throw unavailable(error,'read_failed');}
 if(!head||Number(head.contract_rows)!==1||head.version_type!=='integer'||!Number.isInteger(Number(head.version)))throw unavailable(new Error('event_authority_contract_invalid'),'contract_invalid');
 const version=Number(head.version),installed=Number(head.installed);
 if(installed===0){
  // The only legitimate absence is a schema BELOW the migration. At 61 or later a missing table is a damaged schema.
  if(version<EVENT_AUTHORITY_SCHEMA)return {mode:'r2',proof:'not_installed',generation:0,installed:false,version};
  throw unavailable(new Error('event_authority_missing_at_schema_'+version),'table_missing');
 }
 if(installed!==EVENT_AUTHORITY_TABLES.length)throw unavailable(new Error('event_authority_partial'),'partial');
 // The tables exist but the version is below the migration's: the file was applied outside the chain. That is not a state this code can vouch for.
 if(version<EVENT_AUTHORITY_SCHEMA)throw unavailable(new Error('event_authority_version_'+version),'version_mismatch');
 let row;
 try{row=await one(db,ROW_SQL);}catch(error){throw unavailable(error,'read_failed');}
 if(!row)throw unavailable(new Error('event_authority_row_missing'),'row_missing');
 const generation=Number(row.generation);
 const valid=(row.mode==='r2'&&generation===0&&row.switched_at==null)||(row.mode==='d1'&&generation===1&&typeof row.switched_at==='string');
 if(!valid||Number(row.fence)!==1)throw unavailable(new Error('event_authority_row_invalid'),'invalid_row');
 return {mode:row.mode,proof:row.mode==='r2'?'explicit_r2':'d1',generation,installed:true,version};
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

// The gate immediately before a LEGACY effect (an R2 put or delete of events/items/, a 0057 publication row, a legacy mutation): FRESH, never a request-scope copy, so a request that
// read `r2` at its start still refuses at its own write. `d1` and an unavailable marker both refuse. -> the authority read.
export async function guardLegacyEventWrite(env){
 const authority=await readEventAuthority(env);
 if(eventRoute(authority)!=='legacy')throw eventAuthorityD1Error();
 return authority;
}

const ABSENT="NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('"+TABLE+"','"+FENCE_TABLE+"'))";
const R2_ROW='EXISTS (SELECT 1 FROM '+TABLE+" WHERE id=1 AND mode='r2' AND generation=?)";
const D1_ROW='EXISTS (SELECT 1 FROM '+TABLE+" WHERE id=1 AND mode='d1' AND generation=?)";

// The condition a LEGACY fenced D1 batch asserts: {sql, params}, one boolean expression. Read as "migration absent": the tables must STILL be absent at commit (a batch prepared before the
// migration was applied cannot commit after it; the statement never names the missing table, which would fail at prepare time). Read as `r2`: the row must still say `r2` at the same
// generation. Any other authority has no legacy batch.
export function legacyBatchCondition(authority){
 if(eventRoute(authority)!=='legacy')throw eventAuthorityD1Error();
 if(authority.proof==='not_installed')return {sql:ABSENT,params:[]};
 return {sql:R2_ROW,params:[authority.generation]};
}
// The condition a D1 fenced batch asserts: mode `d1` at the generation the caller read. Only a `d1` authority has one.
export function d1BatchCondition(authority){
 if(eventRoute(authority)!=='d1')throw eventAuthorityLegacyError();
 return {sql:D1_ROW,params:[authority.generation]};
}
// The fence statement of a condition (the caller prepares it on its own binding): `event_authority_cas.ok` takes the condition's value, and a false value violates the named CHECK
// `event_authority_fence`, which rolls the WHOLE batch back. It names the fence table, so it can only be prepared where the marker is installed: a legacy batch read as "migration absent"
// asserts the ABSENT condition through its own existing assertion mechanism instead (a legacy writer has its own fence table), never through this one.
export const FENCE_SQL_PREFIX='UPDATE '+FENCE_TABLE+' SET ok=coalesce((';
export function fenceStatement(env,condition){
 return env.DB.prepare(FENCE_SQL_PREFIX+condition.sql+'),0) WHERE id=1').bind(...condition.params);
}
export const FENCE_VIOLATION=/event_authority_fence/;
