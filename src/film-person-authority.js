// AIR-367 / ADR 0099 (Accepted). The canonical Film/Person authority marker, read for the fenced mutations and, later, the readers.
// States: no table (legacy), r2, prepared, open (mode d1, cutover open) and held (mode d1, cutover held). Only `open` lets a
// fenced canonical mutation write. Once the marker table exists, a missing or malformed row, a failed read, `held` and a failed
// baseline gate fail closed: this module never answers "go back to R2" for them. R2 is allowed only in the legacy state (the explicit local stand-in, ADR 0162); readAuthority refuses r2 and prepared, which
// only readMarker and transitionAuthority still see. The Worker bundles it for its readers; nothing here moves the marker on its own or writes a Film or a Person.
export const FILM_PERSON_MIN_VERSION=13;
export const FILM_PERSON_TABLES=['film_person_authority','film_person_cas','film_person_baseline','canonical_revision'];
import {removalAware} from './film-removal-sql.js';
import {readSchemaFact,schemaFactKept} from './schema-fact.js';
const STATES=['legacy','r2','prepared','open','held'];
// The states a caller may be in and the single move each allows. The migration's trigger enforces the same table in SQL.
export const FILM_PERSON_TRANSITIONS={r2:['prepared'],prepared:['r2','open'],open:['held'],held:['open']};

// A caught storage error is a TEMPORARY outage only when its own text names a transport, timeout or overload failure. An unknown error, a missing table or column,
// a schema, syntax or constraint error is structural and stays a hard refusal. The same function is kept in src/published-epg.js, src/discovery-authority.js and src/film-person-authority.js (tests/mirror-fault-classifier.mjs asserts they agree).
const STRUCTURAL_STORAGE_ERROR=/no such (table|column)|has no column|syntax error|SQLITE_ERROR|SQLITE_CONSTRAINT|constraint failed|datatype mismatch|malformed|no such|not authorized|SQLITE_AUTH|SQLITE_READONLY|SQLITE_CORRUPT/i;
const TRANSIENT_STORAGE_ERROR=/overloaded|timed? ?out|timeout|network connection lost|connection (lost|reset|closed)|temporar|too many requests|try again|SQLITE_BUSY|database is locked|durable object.*(reset|overloaded)|internal error|service unavailable|storage operation exceeded/i;
export function transientStorageCause(cause){
 const text=String(cause?.message??cause??'');
 if(!text||STRUCTURAL_STORAGE_ERROR.test(text))return false;
 return TRANSIENT_STORAGE_ERROR.test(text);
}
export function failed(code,cause){const error=new Error(code);error.code=code;if(cause){error.cause=cause;if(transientStorageCause(cause))error.temporary=true;}return error;}
function binding(db){return typeof db?.prepare==='function';}
export function database(env){return env&&typeof env.prepare==='function'?env:env?.DB;}
export async function one(db,sql,params=[]){
 const run=async text=>binding(db)?(await db.prepare(text(sql)).bind(...params).first())??null:(await db.get(text(sql),params))??null;
 // Only a statement that carries the removal condition has a second form (ADR 0311, decision 12).
 return sql.includes('FROM film_removed rm ')?removalAware(run):run(value=>value);
}
export async function many(db,sql,params=[]){
 const run=async text=>binding(db)?(await db.prepare(text(sql)).bind(...params).all()).results||[]:(await db.all(text(sql),params))||[];
 // Only a statement that carries the removal condition has a second form (ADR 0311, decision 12).
 return sql.includes('FROM film_removed rm ')?removalAware(run):run(value=>value);
}
// AIR-877 S4 (Controller disposition D): ONE binding round trip for several INDEPENDENT read-only statements of the same unit. `specs` is a list of [sql, params, 'one'|'many']; the
// answer is the list of rows (one row or null for 'one', an array for 'many') in order. A binding with db.batch answers them in one call (a D1 batch of SELECTs returns every statement's
// results, in order); a binding without it (the test stand-in over db.get/db.all) answers them concurrently, exactly as the callers did before. A batch is transactional and fails whole:
// callers that must attribute one statement's failure (a missing optional table) fall back to single reads on error.
export async function readBatch(db,specs){
 if(binding(db)&&typeof db.batch==='function'){
  const answers=await db.batch(specs.map(([sql,params=[]])=>db.prepare(sql).bind(...params)));
  // A missing, failed or malformed per-statement result is never an empty answer: an authoritative read that did not answer refuses.
  if(!Array.isArray(answers)||answers.length!==specs.length||answers.some(answer=>!answer||typeof answer!=='object'||answer.success===false||!Array.isArray(answer.results)))throw failed('film_person_unavailable');
  return specs.map(([, ,kind],index)=>{const rows=answers[index].results;return kind==='one'?(rows[0]??null):rows;});
 }
 return Promise.all(specs.map(([sql,params=[],kind])=>kind==='one'?one(db,sql,params):many(db,sql,params)));
}

function legacy(version=null){return {state:'legacy',r2Allowed:true,open:false,held:false,generation:0,version,baseline:null};}

// Reads the marker. ADR 0162: only `open` (mode d1, cutover open) is served for reading and writing, and `held` (mode d1, cutover held) is the
// fail-closed emergency and forward-fix gate that its callers refuse with `film_person_held`. A marker in mode r2 or prepared, a missing binding, a
// missing schema_contract, a contract below 13, a database without the four tables, a partly installed set, a contract at 13 or later with none of the
// tables, a malformed marker, baseline or fence row and any D1 error throw `film_person_unavailable`, before any R2 read and before any D1 write.
// The explicit local stand-in (FILM_PERSON_DB_OPTIONAL set to standin, never set in the deployed configuration) answers `legacy` (R2 allowed) only for a domain that is not
// installed at all: no binding, no schema_contract, or a contract below 13 with none of the tables.
export async function readAuthority(env){return readState(env,{servedOnly:true});}
// AIR-649: readAuthority in ONE round trip together with a caller's own reads: {gate, answers} (the answers of `specs`, in order). Anything but a served, installed gate in that
// one batch (a failed statement, an absent table, a refused marker or version) reads the gate again by readAuthority alone, so its verdict and errors are unchanged; answers is then null.
export async function readAuthorityWith(env,specs){
 const db=database(env);
 if(db)try{
  const [read,contract,...answers]=await removalAware(text=>readBatch(db,[[MARKER_ROWS_SQL,[],'one'],['SELECT version FROM schema_contract WHERE id=1',[],'one'],...specs.map(([sql,...rest])=>[text(sql),...rest])]));
  const version=Number(contract?.version);
  if(Number.isFinite(version)&&version>=FILM_PERSON_MIN_VERSION)return {gate:servedFrom(read,{servedOnly:true,version,reused:false}),answers};
 }catch{/* the separate read below decides */}
 return {gate:await readAuthority(env),answers:null};
}
// AIR-946 O3b. The post-read fence of a catalog read compares state and generation only. It reads the marker, fence and baseline rows fresh and does not walk sqlite_master or schema_contract again: those facts were already proven by the opening readAuthority, and a missing table here fails the row read closed. It is not the writer snapshot and it does not answer a version.
export async function readServedMarker(env){
 const db=database(env);
 if(!db)return readAuthority(env);
 try{return servedFrom(await markerRows(db),{servedOnly:true,version:null,reused:false});}
 catch(error){
  // The four tables are absent (the local stand-in, or a contract that has not installed the domain). The opening read already classified that; this fence repeats that classification and does not invent a state.
  if(error?.code==='film_person_unavailable'&&/no such table/i.test(String(error?.cause?.message||'')))return readAuthority(env);
  throw error;
 }
}
const NO_SUCH_TABLE=/no such table/i;
function causedByNoSuchTable(error){
 for(let current=error,i=0;current&&i<8;i++,current=current.cause){
  if(NO_SUCH_TABLE.test(String(current?.message||current)))return true;
 }
 return false;
}
const INVENTORY_SQL="SELECT name FROM sqlite_master WHERE type='table' AND name IN ("+FILM_PERSON_TABLES.map(name=>"'"+name+"'").join(',')+")";
// Sibling `canonical_revision` is a bound PK COUNT so a partial install still throws `no such table`
// and inventories. The probes never scan sqlite_master.
const MARKER_ROWS_SQL="SELECT (SELECT COUNT(*) FROM film_person_authority WHERE id=1) AS marker_rows,(SELECT mode FROM film_person_authority WHERE id=1) AS mode,(SELECT cutover FROM film_person_authority WHERE id=1) AS cutover,(SELECT generation FROM film_person_authority WHERE id=1) AS generation,(SELECT COUNT(*) FROM film_person_cas WHERE id=1) AS fence_rows,(SELECT ok FROM film_person_cas WHERE id=1) AS fence_ok,(SELECT COUNT(*) FROM film_person_baseline WHERE id=1) AS baseline_rows,(SELECT state FROM film_person_baseline WHERE id=1) AS baseline_state,(SELECT reference FROM film_person_baseline WHERE id=1) AS baseline_reference,(SELECT COUNT(*) FROM canonical_revision WHERE kind='film' AND id='') AS revision_probe";
async function markerRows(db){
 try{return await one(db,MARKER_ROWS_SQL);}
 catch(error){throw failed('film_person_unavailable',error);}
}
function servedFrom(read,{servedOnly,version,reused}){
 const row=Number(read?.marker_rows)>0?{mode:read.mode,cutover:read.cutover,generation:read.generation}:null;
 const fence=Number(read?.fence_rows)>0?{ok:read.fence_ok}:null;
 const baseline=Number(read?.baseline_rows)>0?{state:read.baseline_state,reference:read.baseline_reference}:null;
 const generation=Number(row?.generation);
 const ok=row&&['r2','prepared','d1'].includes(row.mode)&&['open','held'].includes(row.cutover)&&Number.isInteger(generation)&&generation>=0&&(row.mode==='d1'||row.cutover==='open');
 if(!ok||!fence||Number(fence.ok)<1||!baseline||!['empty','loading','verified'].includes(baseline.state))throw failed('film_person_unavailable');
 const state=row.mode==='r2'?'r2':row.mode==='prepared'?'prepared':row.cutover==='held'?'held':'open';
 if(servedOnly&&(state==='r2'||state==='prepared'))throw failed('film_person_unavailable');
 return {state,r2Allowed:state==='r2'||state==='prepared',open:state==='open',held:state==='held',generation,version:reused?null:version,...(reused?{versionLowerBound:version}:{}),baseline:baseline.state};
}
// AIR-916: the MINIMUM-CAPABILITY read of the routing boundary and the fenced writers (`readRouteGate`, `readWriterGate` only). It may serve the monotonic table inventory and the proof `version >= FILM_PERSON_MIN_VERSION` from the operation scope; the
// marker, fence and baseline rows are still read fresh. Because a reused fact proves a lower bound and not the current schema version, a gate answered from it carries `version:null` and `versionLowerBound`. The exact public `readAuthority` above,
// the reports and every pin comparison (Search backfill and Localization repair `readPins`) never take this path and always read the live version.
async function readCapabilityGate(env){return readState(env,{servedOnly:true,reuse:true});}
// The marker as it is, for the one operation that must move it (`transitionAuthority`) and for operator reports: it still refuses everything that is not
// a well-formed marker, but it does not refuse a well-formed r2 or prepared one.
export async function readMarker(env){return readState(env,{servedOnly:false});}
async function readState(env,{servedOnly,reuse=false}){
 const standin=env?.FILM_PERSON_DB_OPTIONAL==='standin';
 const db=database(env);
 if(!db){
  if(standin)return legacy();
  throw failed('film_person_unavailable');
 }
 // AIR-916: a POSITIVE installed schema (all four tables, a version at or above the minimum) only moves FORWARD. Inside an operation-scoped `env.gateReuse` that answer is reused for the scope's bounded time and the
 // schema_contract read is skipped; the marker, fence and baseline rows below are ALWAYS read fresh, at routing too.
 let numeric=reuse?peekSchemaFact(env,'film_person_schema'):undefined;
 const reused=numeric!==undefined;
 if(reused)return servedFrom(await markerRows(db),{servedOnly,version:numeric,reused:true});
 // AIR-903. Catalog Enrichment / Film-Person producers pin through this function hundreds of times per D1 window.
 // sqlite_master IN of the four tables scans the whole catalogue (~1000 rows_read) on every pin and fills the 10s
 // window so a Finds GET bound Watchlist pin is refused as watchlist_unavailable. The installed production pin is
 // one bound SELECT (authority/fence/baseline rows plus a PK COUNT of canonical_revision). A missing sibling table
 // throws `no such table` and inventories so partial-install stays unavailable. A D1 overload without `no such table`
 // is film_person_unavailable, not a catalogue scan.
 try{
  const read=await markerRows(db);
  let version;
  try{version=(await one(db,'SELECT version FROM schema_contract WHERE id=1'))?.version??null;}
  catch(error){throw failed('film_person_unavailable',error);}
  numeric=Number(version);
  if(!Number.isFinite(numeric)||numeric<FILM_PERSON_MIN_VERSION)throw failed('film_person_unavailable');
  if(reuse)rememberSchemaFact(env,'film_person_schema',numeric);
  return servedFrom(read,{servedOnly,version:numeric,reused:false});
 }catch(error){
  if(error?.code==='film_person_unavailable'&&!causedByNoSuchTable(error))throw error;
  if(!causedByNoSuchTable(error))throw failed('film_person_unavailable',error);
 }
 // The tables are inventoried only when a Film/Person table is absent, so that no stand-in path below can serve R2 over a partly installed domain, whatever schema_contract says.
 let names;
 try{names=(await many(db,INVENTORY_SQL)).map(item=>item.name);}
 catch(error){throw failed('film_person_unavailable',error);}
 const installed=FILM_PERSON_TABLES.every(name=>names.includes(name));
 if(!installed&&names.length>0)throw failed('film_person_unavailable');
 let version;
 try{version=(await one(db,'SELECT version FROM schema_contract WHERE id=1'))?.version??null;}
 catch(error){
  if(!installed&&standin&&NO_SUCH_TABLE.test(String(error?.message||error)))return legacy();
  throw failed('film_person_unavailable',error);
 }
 numeric=Number(version);
 if(!installed){
  if(!standin)throw failed('film_person_unavailable');
  if(!Number.isFinite(numeric))return legacy();
  // A contract at 13 or later declares the domain installed: none of its tables is a broken install, not an uninstalled domain.
  if(numeric>=FILM_PERSON_MIN_VERSION)throw failed('film_person_unavailable');
  return legacy(numeric);
 }
 if(!Number.isFinite(numeric)||numeric<FILM_PERSON_MIN_VERSION)throw failed('film_person_unavailable');
 if(reuse)rememberSchemaFact(env,'film_person_schema',numeric);
 return servedFrom(await markerRows(db),{servedOnly,version:numeric,reused:false});
}

// AIR-688: a TIME-BOUNDED, OPERATION-SCOPED reuse of the writer gate. A drain (or any other long operation) that creates a scope with `createGateReuse()` and carries it as `env.gateReuse` lets the fenced writers
// skip the four marker, fence, baseline and schema-contract reads at every writer entry while the snapshot is younger than `ttlMs`. What stays authoritative is unchanged and is NOT read from the snapshot: every
// canonical batch still asserts `mode='d1' AND cutover='open' AND generation=?` (and any producer or Letterboxd epoch fence) INSIDE its own transaction, so a marker that moved after the snapshot fails the batch whole
// (the failed CHECK re-reads the marker FRESH, `readAuthority`, and drops the snapshot). Only an `open` state is kept; a non-open, unreadable or failed read keeps nothing, and a snapshot is handed out as a COPY, because
// the writers bind a producer fence onto the gate object. Receipt lookups and the reconcile step are never served from here. Without `env.gateReuse` the behaviour is exactly the fresh read of every call.
export const GATE_REUSE_TTL_MS=5000;
export function createGateReuse({ttlMs=GATE_REUSE_TTL_MS,now=()=>Date.now()}={}){
 if(!Number.isFinite(ttlMs)||ttlMs<0)throw failed('film_person_invalid');
 return {ttlMs,now,gate:null,at:0,facts:new Map(),stats:{hits:0,misses:0,drops:0,factHits:0,factMisses:0}};
}
// The gate of a fenced WRITER (use it where the writer takes its gate; a post-failure re-read, a report or a transition keeps `readAuthority`).
export async function readWriterGate(env){
 const scope=env?.gateReuse;
 if(!scope)return readAuthority(env);
 if(scope.gate&&scope.now()-scope.at<scope.ttlMs){scope.stats.hits++;return {...scope.gate};}
 scope.gate=null;scope.stats.misses++;
 const gate=await readCapabilityGate(env);
 if(gate.state==='open'){scope.gate={...gate};scope.at=scope.now();}
 return {...gate};
}
// The gate at a ROUTING boundary (the start of a unit): ALWAYS a fresh, authoritative read, never the snapshot, because a path that executes no fenced batch (a fresh no-op, a settled or abandoned replay, a facts call that finds
// everything stored) has no in-transaction assertion to catch a marker that moved after the snapshot. The fresh answer refreshes the scope, so the writers of the same unit then reuse it. A non-open answer clears it.
export async function readRouteGate(env){
 const scope=env?.gateReuse;
 if(scope)scope.gate=null;
 const gate=await readCapabilityGate(env);
 if(scope&&gate.state==='open'){scope.gate={...gate};scope.at=scope.now();}
 return gate;
}
// Forget the snapshot (a failed batch, a moved marker). Safe to call without a scope.
export function dropGateReuse(env){
 const scope=env?.gateReuse;
 if(!scope)return;
 if(scope.gate||scope.facts.size)scope.stats.drops++;
 scope.gate=null;scope.facts.clear();
}
// A schema fact that only moves FORWARD (a migration is never undone): a POSITIVE answer (`keep(value)` true) is kept for the same bounded time under `key`; every other answer is returned and not kept. Without a scope it just reads.
export async function reuseSchemaFact(env,key,read,keep){
 const scope=env?.gateReuse;
 if(!scope)return read();
 const hit=scope.facts.get(key);
 if(hit&&scope.now()-hit.at<scope.ttlMs){scope.stats.factHits++;return hit.value;}
 scope.stats.factMisses++;// an expired entry is simply read past: it is expired for every later call too, and a positive answer replaces it
 const value=await read();
 if(keep(value))scope.facts.set(key,{value,at:scope.now()});
 return value;
}

// AIR-916: the read and write halves of `reuseSchemaFact` for a caller whose positive answer is only known after several steps. Same scope, same TTL, same stats; no scope means no reuse.
export function peekSchemaFact(env,key){
 const scope=env?.gateReuse;
 if(!scope)return undefined;
 const hit=scope.facts.get(key);
 if(hit&&scope.now()-hit.at<scope.ttlMs){scope.stats.factHits++;return hit.value;}
 scope.stats.factMisses++;
 return undefined;
}
export function rememberSchemaFact(env,key,value){
 const scope=env?.gateReuse;
 if(scope)scope.facts.set(key,{value,at:scope.now()});
}

// The gate for a canonical mutation: only an `open` authority lets one write. Every other state refuses before any statement.
export function assertWritable(gate){
 if(gate?.state==='open')return gate;
 if(gate?.state==='held')throw failed('film_person_held');
 if(STATES.includes(gate?.state))throw failed('film_person_not_open');
 throw failed('film_person_unavailable');
}

// The gate for a reader: it names the source the state authorizes. `held`, an unreadable marker and a failed gate never name R2.
export function readSource(gate){
 if(gate?.r2Allowed===true)return 'r2';
 if(gate?.state==='open')return 'd1';
 if(gate?.state==='held')throw failed('film_person_held');
 throw failed('film_person_unavailable');
}

const MARKER={r2:['r2','open'],prepared:['prepared','open'],open:['d1','open'],held:['d1','held']};
// One move of the marker (a production operation of a later card; nothing calls it in the Worker). It succeeds only for a move
// the state machine allows, from the generation the caller read, and it raises the generation by one. The SQL triggers refuse
// any other move and a move into prepared or open without a verified baseline.
export async function transitionAuthority(env,{from,to,expectedGeneration}){
 const db=database(env);
 if(!db||typeof db.batch!=='function')throw failed('film_person_unavailable');
 if(!(FILM_PERSON_TRANSITIONS[from]||[]).includes(to))throw failed('film_person_transition');
 if(!Number.isInteger(expectedGeneration)||expectedGeneration<0)throw failed('film_person_transition');
 const gate=await readMarker(env);
 if(gate.state!==from||gate.generation!==expectedGeneration)throw failed('film_person_fence');
 const [mode,cutover]=MARKER[to],[fromMode,fromCutover]=MARKER[from];
 const statements=[
  ['UPDATE film_person_authority SET mode=?, cutover=?, generation=generation+1 WHERE id=1 AND mode=? AND cutover=? AND generation=?',[mode,cutover,fromMode,fromCutover,expectedGeneration]],
  // The fence must hold even if the fence row vanished: it is an upsert that fails its CHECK unless the row exists and the move changed one row.
  ['INSERT INTO film_person_cas (id,ok) VALUES (1,(SELECT CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND changes()>=1 THEN 1 ELSE 0 END)) ON CONFLICT(id) DO UPDATE SET ok=excluded.ok',[]],
 ];
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));}
 catch(error){
  const message=String(error?.message||error);
  if(/film_person_baseline_not_verified/.test(message))throw failed('film_person_baseline_not_verified',error);
  if(/film_person_authority_transition|film_person_authority_delete/.test(message))throw failed('film_person_transition',error);
  if(/CHECK constraint failed/i.test(message))throw failed('film_person_fence',error);
  throw failed('film_person_unavailable',error);
 }
 return readMarker(env);
}

// AIR-656. The one bounded credit selection of a Film, shared by the canonical film page (canonical-catalog-reader.js) and the dormant unified-Film display section
// (the AIR-647 aggregate), so no second copy of this SQL exists for AIR-649 to reconcile. The schema has exactly two credit roles and a unique (film_id,role,ordinal) index
// (film_person_credit_order): each role is one indexed range probe `film_id=? AND role=? ORDER BY ordinal LIMIT n`, so the work is bounded by the limits, never by the size
// of the stored cast (a mixed role/ordinal ORDER BY would sort the whole Film range). Parameters: film_id, director limit, film_id, actor limit (limit = budget + 1, so the
// caller can tell a complete role from a truncated one). Rows come back directors first, then actors, each in stored ordinal order, with the Person's usable name: the
// localized/effective value (reviewed over provisional), else the lowest name alias of the SAME Person. A whitespace-only value is not a name and never hides a usable alias.
// No name matching, no Person merge, no write.
const CREDIT_USABLE=value=>`${value} IS NOT NULL AND trim(${value},' '||char(9)||char(10)||char(13))<>''`;
export const CREDIT_NAME_SQL=person=>`COALESCE((SELECT d.value FROM person_dimension d WHERE d.person_id=${person} AND d.dimension='localization' AND d.status IN ('provisional','reviewed') AND ${CREDIT_USABLE('d.value')} ORDER BY CASE d.status WHEN 'reviewed' THEN 0 ELSE 1 END LIMIT 1),(SELECT a.value FROM person_alias a WHERE a.person_id=${person} AND a.kind='name' AND ${CREDIT_USABLE('a.value')} ORDER BY a.value LIMIT 1))`;
// AIR-764 (ADR 0236 decisions 1, 4, 6, 9 and 11.6): the representation follows canonical_person_authority, read in the SAME statement as the rows, so a flip or a
// rollback of the mode switches every reader of this selection at once and the marker, the membership and the name facts are one snapshot.
// The inactive representation is gated in its probe's LIMIT (0), not only in WHERE: SQLite evaluates a LIMIT once before the range loop, so the inactive branch
// reads no row whatever the size of its table (a WHERE-only marker predicate may be re-checked per row of the indexed range).
// Legacy (any mode but 'canonical'): the legacy credit rows and names exactly as before; name_facts and original are NULL.
// Canonical: the effective credits (decision 4: one per holder and role over the member records' rows) in the decision 1 order: source rank, then source ordinal, then
// record id, then source (the stable tie-break of two sources of one record at one ordinal) — the SAME order in each probe, in the dedup and in the result. Source rank: `legacy` (the display order the runtime writers maintain, src/canonical-person-shadow.js) is 0, every other source 1; ADR 0236
// defines no rank between other credit sources, so they tie on rank and break by ordinal, record id and source name, deterministically. Each rank is one probe in the
// order of the staged index film_person_credit_record_by_rank (migrations/staged/film-person-credit-record-rank.sql; its expression is CREDIT_SOURCE_RANK verbatim) reading
// at most CREDIT_RAW_FACTOR x limit rows: with the index the work is bounded by the limit, without it the result is the same but each probe walks the (film, role) range;
// when the legacy probe is full, rank-1 rows are not served (unread legacy rows would precede them). Each holder takes its first contribution; `ordinal` is its position. At most `limit` holders are returned (the caller's budget + 1 sentinel), so the member facts are
// projected only for the holders the caller consumes. `name` is NULL: the caller derives it from `name_facts`
// (the localization facts of ALL member records, the rows S7 reads) and `original` (the original-alphabet alias) through the shared name policy (canonicalCreditName).
// `probe_full` is 1 when the role's probe hit its bound, so the role is partial even when grouping left fewer Persons than the budget.
// Parameters are unchanged: film_id, director limit, film_id, actor limit.
export const CREDIT_RAW_FACTOR=4;
const CREDIT_MODE=`(SELECT mode FROM canonical_person_authority WHERE id=1)`;
const CREDIT_SOURCE_RANK=`CASE WHEN source='legacy' THEN 0 ELSE 1 END`;
export const PERSON_NAME_FACTS_SQL=holder=>`(SELECT json_group_array(json_array(origin,record_id,status,source,authority,value,provenance_json,source_version,observed_at,scope_spans)) FROM (SELECT 'dimension' AS origin,d.person_id AS record_id,d.status AS status,d.source AS source,d.authority AS authority,d.value AS value,d.provenance_json AS provenance_json,NULL AS source_version,d.updated_at AS observed_at,0 AS scope_spans FROM person_record m INNER JOIN person_dimension d ON d.person_id=m.record_id AND d.dimension='localization' WHERE m.person_id=${holder} UNION ALL SELECT 'source',s.person_id,NULL,s.source,NULL,s.value,s.provenance_json,s.source_version,s.observed_at,CASE WHEN json_valid(s.provenance_json) AND json_type(s.provenance_json,'$.scope')='array' AND EXISTS (SELECT 1 FROM json_each(s.provenance_json,'$.scope') j WHERE j.value NOT IN (SELECT o.record_id FROM person_record o WHERE o.person_id=${holder})) THEN 1 ELSE 0 END FROM person_record m INNER JOIN person_localization_source s ON s.person_id=m.record_id WHERE m.person_id=${holder}))`;
export const PERSON_ORIGINAL_SQL=holder=>`(SELECT json_array(a.value,a.type,a.record_id) FROM person_record m INNER JOIN person_record_alias a ON a.record_id=m.record_id WHERE m.person_id=${holder} AND a.kind='name' ORDER BY CASE WHEN a.record_id GLOB 'person:tmdb_*' AND a.value GLOB '*[А-Яа-яЁё]*' THEN 0 ELSE 1 END,CASE a.type WHEN 'original' THEN 0 WHEN 'credit' THEN 1 WHEN 'legacy' THEN 2 ELSE 3 END,a.record_id,a.value LIMIT 1)`;
const CREDIT_PROBE=(role,rank,film,limit)=>`SELECT ${rank} AS rank,c.role AS role,c.ordinal AS ordinal,c.person_id AS person_id,p.role_id AS role_id,${CREDIT_NAME_SQL('c.person_id')} AS name,0 AS probe_full,NULL AS name_facts,NULL AS original FROM (SELECT role,ordinal,person_id FROM film_person_credit WHERE film_id=${film} AND role='${role}' ORDER BY ordinal LIMIT CASE WHEN ${CREDIT_MODE} IS NOT 'canonical' THEN ${limit} ELSE 0 END) c INNER JOIN person p ON p.id=c.person_id`;
const CANONICAL_ARM=(role,film,limit,legacy)=>`SELECT * FROM (SELECT record_id,source,source_ordinal,${legacy?0:1} AS sr FROM film_person_credit_record WHERE film_id=${film} AND role='${role}' AND ${CREDIT_SOURCE_RANK}=${legacy?0:1} ORDER BY source_ordinal,record_id,source LIMIT CASE WHEN ${CREDIT_MODE}='canonical' THEN ${limit}*${CREDIT_RAW_FACTOR} ELSE 0 END)`;
// facts=false leaves name_facts and original NULL so that a caller can compute them once over the union of both role arms (CANONICAL_CREDIT_SELECTION_SQL).
const CANONICAL_CREDIT_PROBE=(role,rank,film,limit,facts=true)=>`SELECT ${rank} AS rank,'${role}' AS role,g.pos AS ordinal,g.holder AS person_id,p.role_id AS role_id,NULL AS name,g.probe_full AS probe_full,${facts?PERSON_NAME_FACTS_SQL('g.holder'):'NULL'} AS name_facts,${facts?PERSON_ORIGINAL_SQL('g.holder'):'NULL'} AS original FROM (SELECT c.holder AS holder,ROW_NUMBER() OVER (ORDER BY c.sr,c.source_ordinal,c.record_id,c.source)-1 AS pos,c.probe_full AS probe_full FROM (SELECT r.person_id AS holder,y.sr AS sr,y.source AS source,y.source_ordinal AS source_ordinal,y.record_id AS record_id,y.probe_full AS probe_full,ROW_NUMBER() OVER (PARTITION BY r.person_id ORDER BY y.sr,y.source_ordinal,y.record_id,y.source) AS first FROM (SELECT * FROM (SELECT g.*,CASE WHEN MAX(g.n) OVER () >= ${limit}*${CREDIT_RAW_FACTOR} THEN 1 ELSE 0 END AS probe_full,MAX(CASE WHEN g.sr=0 THEN g.n END) OVER () AS legacy_n FROM (SELECT u.*,COUNT(*) OVER (PARTITION BY u.sr) AS n FROM (${CANONICAL_ARM(role,film,limit,true)} UNION ALL ${CANONICAL_ARM(role,film,limit,false)}) u) g) WHERE sr=0 OR legacy_n IS NULL OR legacy_n < ${limit}*${CREDIT_RAW_FACTOR}) y CROSS JOIN person_record r ON r.record_id=y.record_id) c WHERE c.first=1) g INNER JOIN person p ON p.id=g.holder WHERE g.pos < ${limit}`;
const CREDIT_ARGS=`a(film_d,limit_d,film_a,limit_a) AS (SELECT ?,?,?,?)`;
const ARG=name=>`(SELECT ${name} FROM a)`;
const CREDIT_COLUMNS='rank,role,ordinal,person_id,role_id,name,probe_full,name_facts,original';
export const CREDIT_SELECTION_SQL=`SELECT ${CREDIT_COLUMNS} FROM (WITH ${CREDIT_ARGS} SELECT ${CREDIT_COLUMNS} FROM (${CREDIT_PROBE('director',0,ARG('film_d'),ARG('limit_d'))} UNION ALL ${CREDIT_PROBE('actor',1,ARG('film_a'),ARG('limit_a'))} UNION ALL ${CANONICAL_CREDIT_PROBE('director',0,ARG('film_d'),ARG('limit_d'))} UNION ALL ${CANONICAL_CREDIT_PROBE('actor',1,ARG('film_a'),ARG('limit_a'))})) ORDER BY rank,ordinal,person_id`;
// The same selection without the name facts, for a reader of the stored names (storedCreditSelection).
export const CREDIT_SELECTION_NAMELESS_SQL=`SELECT ${CREDIT_COLUMNS} FROM (WITH ${CREDIT_ARGS} SELECT ${CREDIT_COLUMNS} FROM (${CREDIT_PROBE('director',0,ARG('film_d'),ARG('limit_d'))} UNION ALL ${CREDIT_PROBE('actor',1,ARG('film_a'),ARG('limit_a'))} UNION ALL ${CANONICAL_CREDIT_PROBE('director',0,ARG('film_d'),ARG('limit_d'),false)} UNION ALL ${CANONICAL_CREDIT_PROBE('actor',1,ARG('film_a'),ARG('limit_a'),false)})) ORDER BY rank,ordinal,person_id`;
// The actors of one Film that a programme record carries: the legacy Watchlist display record keeps the first ten (parseFilm of src/sources.js; tests/admin-live-reader.mjs pins the equality). Directors are not cut.
export const PROGRAMME_ACTOR_LIMIT=10;
// The canonical credit rows of a SET of Films (bound as one JSON id list), for the programme People: one statement that reads one row per credit and no other table (`person_id` is the maintained copy of the
// record's current Person). The order, the one-holder-per-role rule and the cap of the per-Film selection above are applied by programmeHolders. Canonical mode only: the caller proves the mode.
export const PROGRAMME_CREDITS_SQL="SELECT c.film_id AS film_id,c.role AS role,c.person_id AS person_id,c.record_id AS record_id,c.source AS source,c.source_ordinal AS source_ordinal FROM json_each(?) f CROSS JOIN film_person_credit_record c ON c.film_id=f.value AND c.role IN ('director','actor')";
// AIR-1025. The same rows cut to what `programmeHolders` can use, so a page of the programme People does not read every cast: all directors, and of the actors the legacy rows below the source ordinal bound.
// Those rows sort before every other actor row, so a Film that gives PROGRAMME_ACTOR_LIMIT distinct actors within them is complete; any other Film is read whole (PROGRAMME_CAST_SQL).
export const PROGRAMME_ORDINAL_BOUND=12;
const CREDIT_ROW_SQL="SELECT c.film_id AS film_id,c.role AS role,c.person_id AS person_id,c.record_id AS record_id,c.source AS source,c.source_ordinal AS source_ordinal FROM json_each(?) f CROSS JOIN film_person_credit_record c ON c.film_id=f.value";
export const PROGRAMME_CAST_HEAD_SQL=CREDIT_ROW_SQL+" AND c.role='director' UNION ALL "+CREDIT_ROW_SQL+" AND c.role='actor' AND (CASE WHEN c.source='legacy' THEN 0 ELSE 1 END)=0 AND c.source_ordinal<?";
export const PROGRAMME_CAST_SQL=CREDIT_ROW_SQL+" AND c.role='actor'";
// The holders those rows give a programme record: every director and the first PROGRAMME_ACTOR_LIMIT actors of each Film, in the selection's order (source rank, source ordinal, record id, source). Sorted by
// Person id. tests/admin-live-reader.mjs holds it equal to the selection.
export function programmeHolders(rows){
 const order=(a,b)=>(a.source==='legacy'?0:1)-(b.source==='legacy'?0:1)||a.source_ordinal-b.source_ordinal||(a.record_id<b.record_id?-1:a.record_id>b.record_id?1:a.source<b.source?-1:a.source>b.source?1:0);
 const roles=new Map();
 for(const row of rows){const key=row.film_id+'\u0000'+row.role;if(!roles.has(key))roles.set(key,[]);roles.get(key).push(row);}
 const holders=new Set();
 for(const list of roles.values()){
  const seen=new Set();
  for(const row of list.sort(order)){
   if(row.role==='actor'&&seen.size>=PROGRAMME_ACTOR_LIMIT)break;
   seen.add(row.person_id);holders.add(row.person_id);
  }
 }
 return [...holders].sort();
}
// Canonical-mode statement for a reader that has already proven mode 'canonical' (the Film page credits, film-credits-reader): the legacy probes are not sent, name facts and original
// are computed once over the union of the two role arms, and a row of rank -1 and role 'guard' is returned when the mode is not 'canonical' at statement time
// (the same-statement guard of CREDIT_SELECTION_SQL, which otherwise would answer with no rows). The caller must refuse a guard row and keeps its own
// closing mode and generation fence: the guard reads the mode at statement time only.
export const CANONICAL_CREDIT_SELECTION_SQL=`SELECT rank,role,ordinal,person_id,role_id,name,probe_full,${PERSON_NAME_FACTS_SQL('u.person_id')} AS name_facts,${PERSON_ORIGINAL_SQL('u.person_id')} AS original FROM (WITH ${CREDIT_ARGS} SELECT ${CREDIT_COLUMNS} FROM (${CANONICAL_CREDIT_PROBE('director',0,ARG('film_d'),ARG('limit_d'),false)} UNION ALL ${CANONICAL_CREDIT_PROBE('actor',1,ARG('film_a'),ARG('limit_a'),false)} UNION ALL SELECT -1,'guard',0,'','',NULL,0,NULL,NULL WHERE ${CREDIT_MODE} IS NOT 'canonical')) u ORDER BY rank,ordinal,person_id`;
export const CANONICAL_CREDIT_SELECTION_NAMELESS_SQL=`SELECT rank,role,ordinal,person_id,role_id,name,probe_full,NULL AS name_facts,NULL AS original FROM (WITH ${CREDIT_ARGS} SELECT ${CREDIT_COLUMNS} FROM (${CANONICAL_CREDIT_PROBE('director',0,ARG('film_d'),ARG('limit_d'),false)} UNION ALL ${CANONICAL_CREDIT_PROBE('actor',1,ARG('film_a'),ARG('limit_a'),false)} UNION ALL SELECT -1,'guard',0,'','',NULL,0,NULL,NULL WHERE ${CREDIT_MODE} IS NOT 'canonical')) u ORDER BY rank,ordinal,person_id`;
// The same canonical selection for a SET of Films (catalogEmbeddedCast): two statements over one JSON film id list, to be sent in ONE batch (one transaction, one snapshot of the rows,
// the membership and the name facts), and canonicalCastSelection to select in code what CANONICAL_CREDIT_PROBE selects in SQL.
// CANONICAL_CAST_ROWS_SQL: every director and actor credit row of the Films with the record's current holder, per Film and role in the probe order (the order of
// film_person_credit_record_by_rank). A mode that is not 'canonical' at statement time gives one row with `guard` 1 instead. Parameter: the film id list.
// CANONICAL_CAST_FACTS_SQL: what the name of each named holder is derived from, as flat rows, and canonicalCastFacts to assemble them. Parameter: the Person id list (no id twice).
const CAST_ROWS_FROM=`FROM json_each(?) f CROSS JOIN film_person_credit_record c ON c.film_id=f.value AND c.role IN ('director','actor') CROSS JOIN person_record r ON r.record_id=c.record_id`;
export const CANONICAL_CAST_ROWS_SQL=`SELECT c.film_id AS film_id,c.role AS role,CASE WHEN c.source='legacy' THEN 0 ELSE 1 END AS sr,c.source_ordinal AS source_ordinal,c.record_id AS record_id,c.source AS source,r.person_id AS person_id,0 AS guard ${CAST_ROWS_FROM} WHERE ${CREDIT_MODE}='canonical' UNION ALL SELECT '','',0,0,'','','',1 WHERE ${CREDIT_MODE} IS NOT 'canonical' ORDER BY film_id,role,sr,source_ordinal,record_id,source`;
// AIR-764 read cost: D1 counts every row of a correlated subquery, its co-routine and its sorter, so the two subqueries of PERSON_NAME_FACTS_SQL and PERSON_ORIGINAL_SQL cost about twice the rows they use.
// This statement walks each holder's member records once: one row per record and localization source (a record has at most one localization dimension), with the first name alias of the record in the order of
// PERSON_ORIGINAL_SQL. canonicalCastFacts gives per holder exactly the `name_facts` and `original` of those two subqueries. A change to either of them must be made here too.
// The scope check is the one of PERSON_NAME_FACTS_SQL; a scope entry equal to the source's own record is a member by the join, so the member list is read only for another entry.
const CAST_ORIGINAL_ORDER=`CASE WHEN a.record_id GLOB 'person:tmdb_*' AND a.value GLOB '*[А-Яа-яЁё]*' THEN 0 ELSE 1 END,CASE a.type WHEN 'original' THEN 0 WHEN 'credit' THEN 1 WHEN 'legacy' THEN 2 ELSE 3 END,a.value`;
export const CANONICAL_CAST_FACTS_SQL=`SELECT u.value AS person_id,p.role_id AS role_id,(SELECT revision FROM canonical_revision WHERE kind='person' AND id=u.value) AS holder_revision,m.record_id AS record_id,d.person_id AS d_record,d.status AS d_status,d.source AS d_source,d.authority AS d_authority,d.value AS d_value,d.provenance_json AS d_provenance,d.updated_at AS d_observed,s.source AS s_source,s.value AS s_value,s.provenance_json AS s_provenance,s.source_version AS s_version,s.observed_at AS s_observed,CASE WHEN json_valid(s.provenance_json) AND json_type(s.provenance_json,'$.scope')='array' AND EXISTS (SELECT 1 FROM json_each(s.provenance_json,'$.scope') j WHERE j.value<>s.person_id AND j.value NOT IN (SELECT o.record_id FROM person_record o WHERE o.person_id=u.value)) THEN 1 ELSE 0 END AS s_spans,(SELECT json_array(a.value,a.type,a.record_id) FROM person_record_alias a WHERE a.record_id=m.record_id AND a.kind='name' ORDER BY ${CAST_ORIGINAL_ORDER} LIMIT 1) AS original FROM json_each(?) u CROSS JOIN person p ON p.id=u.value LEFT JOIN person_record m ON m.person_id=u.value LEFT JOIN person_dimension d ON d.person_id=m.record_id AND d.dimension='localization' LEFT JOIN person_localization_source s ON s.person_id=m.record_id`;
// SQLite's BINARY text order (UTF-8 bytes) is the code point order.
const byCodePoint=(a,b)=>{const left=[...a],right=[...b];for(let i=0;i<left.length&&i<right.length;i++){const d=left[i].codePointAt(0)-right[i].codePointAt(0);if(d)return d;}return left.length-right.length;};
const ORIGINAL_TYPE_RANK={original:0,credit:1,legacy:2};
const originalRank=([value,type,record])=>[record.startsWith('person:tmdb_')&&/[А-Яа-яЁё]/.test(value)?0:1,Object.hasOwn(ORIGINAL_TYPE_RANK,type)?ORIGINAL_TYPE_RANK[type]:3,record];
const originalOrder=(a,b)=>a.rank[0]-b.rank[0]||a.rank[1]-b.rank[1]||byCodePoint(a.rank[2],b.rank[2]);
// rows: CANONICAL_CAST_FACTS_SQL answers, in any order. Returns [{person_id,role_id,holder_revision,name_facts,original}]; the facts are the localization dimensions in record order, then the sources in record and source order.
export function canonicalCastFacts(rows){
 const holders=new Map();
 for(const row of rows){
  let holder=holders.get(row.person_id);
  if(!holder)holders.set(row.person_id,holder={row,dimensions:new Map(),sources:[],original:null});
  if(row.d_record!=null)holder.dimensions.set(row.d_record,['dimension',row.d_record,row.d_status,row.d_source,row.d_authority,row.d_value,row.d_provenance,null,row.d_observed,0]);
  if(row.s_source!=null)holder.sources.push(['source',row.record_id,null,row.s_source,null,row.s_value,row.s_provenance,row.s_version,row.s_observed,row.s_spans]);
  if(row.original!=null){const found={text:row.original,rank:originalRank(JSON.parse(row.original))};if(!holder.original||originalOrder(found,holder.original)<0)holder.original=found;}
 }
 return [...holders.values()].map(({row,dimensions,sources,original})=>({person_id:row.person_id,role_id:row.role_id,holder_revision:row.holder_revision,
  name_facts:JSON.stringify([...[...dimensions.values()].sort((a,b)=>byCodePoint(a[1],b[1])),...sources.sort((a,b)=>byCodePoint(a[1],b[1])||byCodePoint(a[3],b[3]))]),original:original?.text??null}));
}
// ---- ADR 0334 (AIR-1319): the stored derived Person name ----
// `person_display_name` holds, per Person, what canonicalCreditName derives from the facts above. The maintenance seam writes it in the writer's own batch and the triggers of migration 0126 delete it when an
// input moves, so a row that exists and carries the current rules version is current. A reader takes such a row and derives every other Person live; it never writes.
// Raise the version with any change of the name policy, the declared-language rule or the original-name order (tests/person-display-name-rules.mjs).
export const PERSON_NAME_RULES_VERSION=1;
export const PERSON_NAME_CHUNK=500;
// A column probe of one table, never a scan of sqlite_master; only the positive answer is kept (src/schema-fact.js).
const NAME_TABLE_FACT='person_display_name.table';
const NAME_TABLE_SQL="SELECT name FROM pragma_table_info('person_display_name')";
// `answered`: the rows of the probe, when the caller sent it in its own batch (personNameTableSpecs).
export async function personNameTablePresent(db,answered){
 return readSchemaFact(db,NAME_TABLE_FACT,async()=>(answered??await many(db,NAME_TABLE_SQL)).length>0);
}
export const personNameTableSpecs=db=>schemaFactKept(db,NAME_TABLE_FACT)?[]:[[NAME_TABLE_SQL,[],'many']];
const STORED_COLUMNS='n.preferred_name AS preferred_name,n.original_name AS stored_original,n.name_status AS stored_status,n.conflicts_json AS conflicts_json';
const CURRENT=person=>`EXISTS (SELECT 1 FROM person_display_name n WHERE n.person_id=${person} AND n.rules_version=${PERSON_NAME_RULES_VERSION})`;
// A reader takes a stored name only in canonical mode, proven by the statement that reads it: in any other mode every name is what it was without the table.
const CANONICAL_NAMES=`${CREDIT_MODE} IS 'canonical'`;
// Every current row, whatever the mode: for the comparison and the test oracle, never for a reader.
export const PERSON_NAME_ROWS_SQL=`SELECT u.value AS person_id,${STORED_COLUMNS} FROM json_each(?) u CROSS JOIN person_display_name n ON n.person_id=u.value WHERE n.rules_version=${PERSON_NAME_RULES_VERSION}`;
export const PERSON_STORED_NAMES_SQL=`${PERSON_NAME_ROWS_SQL} AND ${CANONICAL_NAMES}`;
// The programme cast also needs the role id and the Person revision it keeps a name under.
export const PERSON_STORED_HOLDERS_SQL=`SELECT u.value AS person_id,p.role_id AS role_id,(SELECT revision FROM canonical_revision WHERE kind='person' AND id=u.value) AS holder_revision,${STORED_COLUMNS} FROM json_each(?) u CROSS JOIN person_display_name n ON n.person_id=u.value CROSS JOIN person p ON p.id=u.value WHERE n.rules_version=${PERSON_NAME_RULES_VERSION} AND ${CANONICAL_NAMES}`;
// One row per requested id, in the shape canonicalCreditName reads: the stored name, else the facts of the set-based fallback. `run(sql,params)` answers rows.
export async function readPersonNameRows(run,personIds){
 const ids=[...new Set(personIds)],found=new Map();
 const chunks=list=>{const out=[];for(let at=0;at<list.length;at+=PERSON_NAME_CHUNK)out.push(list.slice(at,at+PERSON_NAME_CHUNK));return out;};
 for(const chunk of chunks(ids))for(const row of await run(PERSON_STORED_NAMES_SQL,[JSON.stringify(chunk)]))found.set(row.person_id,{...row,name:null});
 for(const chunk of chunks(ids.filter(id=>!found.has(id))))for(const row of canonicalCastFacts(await run(CANONICAL_CAST_FACTS_SQL,[JSON.stringify(chunk)])))found.set(row.person_id,{...row,name:null});
 return ids.map(id=>found.get(id)??{person_id:id,name:null,name_facts:'[]',original:null});
}
// The stored name of one holder as one JSON value (NULL without a current row), for a statement that cannot take another FROM level.
// `''||` drops the JSON subtype, so an enclosing json_array keeps the value as text.
export const storedNameValue=person=>`(SELECT ''||json_array(n.name_status,n.preferred_name,n.original_name,n.conflicts_json) FROM person_display_name n WHERE n.person_id=${person} AND n.rules_version=${PERSON_NAME_RULES_VERSION} AND ${CANONICAL_NAMES})`;
export const storedNameColumns=value=>{if(value==null)return {stored_status:null};const [stored_status,preferred_name,stored_original,conflicts_json]=JSON.parse(value);return {stored_status,preferred_name,stored_original,conflicts_json};};
export const CREDIT_IS_CANONICAL_SQL=`(${CREDIT_MODE} IS 'canonical')`;
// A credit selection with the stored name beside each holder; `canon` says the statement read the canonical representation (only those rows have a name to derive).
export const storedCreditSelection=selection=>`SELECT c.*,${CREDIT_MODE} IS 'canonical' AS canon,${STORED_COLUMNS} FROM (${selection}) c LEFT JOIN person_display_name n ON n.person_id=c.person_id AND n.rules_version=${PERSON_NAME_RULES_VERSION} AND ${CANONICAL_NAMES}`;
// The fallback facts of the holders of ONE capped credit selection that have no current row, as ONE statement, so it can ride in the reader's own batch. It reads members only for the credits the
// reader shows. `table` is a common table of the statement with `rank` and `person_id`; nothing is answered outside canonical mode.
export const missingSelectedNameFacts=table=>CANONICAL_CAST_FACTS_SQL.replace('FROM json_each(?) u ',()=>`FROM json_each((SELECT json_group_array(person_id) FROM (SELECT DISTINCT c.person_id AS person_id FROM ${table} AS c WHERE c.rank>=0 AND ${CANONICAL_NAMES} AND NOT ${CURRENT('c.person_id')}))) u `);
// The same fallback as a second statement, sent only when some row needs it. `run(sql,params)` answers rows.
export async function fillCreditNames(run,rows){
 const ids=[...new Set(rows.filter(row=>row.stored_status==null&&Number(row.canon??1)&&Number(row.rank??0)>=0).map(row=>row.person_id))],facts=[];
 for(let at=0;at<ids.length;at+=PERSON_NAME_CHUNK)facts.push(...await run(CANONICAL_CAST_FACTS_SQL,[JSON.stringify(ids.slice(at,at+PERSON_NAME_CHUNK))]));
 return completeCreditNames(rows,facts);
}
// Gives every canonical credit row without a stored name the facts of the fallback. A holder that neither statement answers lost its records between the two: the read moved.
export function completeCreditNames(rows,factRows){
 const facts=new Map(canonicalCastFacts(factRows.filter(row=>row.record_id!=null)).map(row=>[row.person_id,row]));
 let moved=false;
 for(const row of rows){
  if(row.stored_status!=null||!Number(row.canon??1)||Number(row.rank??0)<0)continue;
  const own=facts.get(row.person_id);
  if(!own){moved=true;continue;}
  row.name_facts=own.name_facts;row.original=own.original;
 }
 return {rows,moved};
}
// rows: CANONICAL_CAST_ROWS_SQL answers (in its order). Returns Map film_id -> the selected {role,person_id,probe_full}:
// per role and source rank at most CREDIT_RAW_FACTOR x limit rows; a full legacy probe excludes rank 1 and either full probe marks the role partial; one row per holder, at most `limit`.
export function canonicalCastSelection(rows,limit){
 const bound=limit*CREDIT_RAW_FACTOR,roles=new Map();
 for(const row of rows){
  const key=row.film_id+'\u0000'+row.role;
  let role=roles.get(key);
  if(!role)roles.set(key,role={film:row.film_id,role:row.role,arms:[[],[]]});
  const arm=role.arms[Number(row.sr)];
  if(arm.length<bound)arm.push(row);
 }
 const out=new Map();
 for(const {film,role,arms:[legacy,other]} of roles.values()){
  const probeFull=legacy.length>=bound||other.length>=bound?1:0,seen=new Set();
  if(!out.has(film))out.set(film,[]);
  for(const list of [legacy,legacy.length>=bound?[]:other])for(const row of list){
   if(seen.size>=limit)break;
   if(seen.has(row.person_id))continue;
   seen.add(row.person_id);
   out.get(film).push({role,person_id:row.person_id,probe_full:probeFull});
  }
 }
 return out;
}
