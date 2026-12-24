// AIR-367 / ADR 0099 (Accepted). Fenced canonical Film/Person mutations over the D1 binding. Every mutation is ONE D1 batch whose first
// statements prove (a) the authority marker is `d1`/`open` at the generation the caller read and (b) the expected revision of every
// entity it touches; a statement that proves false sets film_person_cas.ok to 0, the CHECK fails and the batch rolls back whole. There is
// no partial write and no blind retry: a lost fence or revision is a retryable conflict the caller resolves by reading again.
// While the marker is r2 or prepared (and in legacy, held or unreadable states) no mutation reaches the database: the projector stays
// the only writer. Nothing here is bundled into the Worker, scores a candidate, or writes localization, dimensions, metadata, the
// watchlist link, a fingerprint or a prediction (a reviewed or owner value is never touched). Credits are keyed upserts: an existing
// (film, person, role) keeps its ordinal, a new one is appended or takes a free explicit ordinal, nothing is renumbered, and the
// D1-only TMDB credits (AIR-286) are never deleted by a roster write.
import {anticipationMergeStatements} from './film-anticipation.js';
import {personalMergeStatements} from './personal-updated.js';
import {assertWritable,database,dropGateReuse,failed,many,one,readAuthority,readWriterGate} from './film-person-authority.js';
import {bindProducerFence,fenceStatements} from './canonical-producer-fence.js';
import {readControl,reconcileMetadata} from './film-metadata-provenance.js';
// AIR-755 (ADR 0236 card S4): the identity-first shadow of the Person and credit writers, appended to the writer's own batch (see that module).
import {assertNoCreditConflict,creditShadowStatements,mergeFilmShadowStatements,personShadowStatements,plannedHolderOf,readCreditAdmissionModel,readShadowPlan,shadowAliasRowsOf} from './canonical-person-shadow.js'
import {personSearchIndexPresent,personSearchIndexUnplanned,planPersonSearchMaintenance} from './person-search-index-writer.js';
import {mergeIndexRefusal,planFilmSearchIndexUnit,planFilmSearchMergeUnit} from './film-search-index-unit.js';
import {discoveryOrderMergeStatement} from './film-discovery-order.js';

export const MUTATION_STATEMENT_CAP=60;
const FILM_ID=/^film:.+/;
const PERSON_ID=/^person:.+/;
const ROLES=new Set(['director','actor']);
// ADR 0214 decision 5 / ADR 0218 decision 6 (B1): the ONE metadata lock predicate on (film_id,'metadata'): status 'reviewed' OR authority 'owner'. W1 (planFilmFacts),
// the merge below and PV1 (AIR-631) read this same function; it is not re-implemented elsewhere.
export const metadataLocked=row=>!!row&&(row.status==='reviewed'||row.authority==='owner');

// An assertion is an upsert of ok = 1 or 0. Its value also requires the fence row to exist when the statement runs: a deleted row gives
// ok = 0 and the CHECK fails, where a zero-row UPDATE would pass silently and let the batch commit without any proven assertion.
const assertSql=(condition)=>'INSERT INTO film_person_cas (id,ok) VALUES (1,(SELECT CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND ('+condition+') THEN 1 ELSE 0 END)) ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
const FENCE=assertSql("EXISTS (SELECT 1 FROM film_person_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?)");
const REVISION=assertSql('COALESCE((SELECT revision FROM canonical_revision WHERE kind=? AND id=?),0)=?');
const BUMP='INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES (?,?,1,?) ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at=excluded.updated_at';
// ADR 0244 decision 15 (AIR-725, node D1): the WITNESS BUMP of a scoped receipt-carrying write. It is the plain BUMP plus the request id and the exact revision it produced (`last_request_revision` is the NEW revision), so a witness is valid only
// for the revision it was written with and a later plain bump leaves it unusable. It needs migration 0061 (columns `last_request_id`, `last_request_revision`); no writer uses it before node D3, and the plain BUMP is unchanged.
const WITNESS_BUMP='INSERT INTO canonical_revision (kind,id,revision,updated_at,last_request_id,last_request_revision) VALUES (?,?,1,?,?,1) ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at=excluded.updated_at, last_request_id=excluded.last_request_id, last_request_revision=revision+1';
const witnessBump=(kind,id,at,requestId)=>[WITNESS_BUMP,[kind,id,at,requestId]];

// AIR-374 P3-0a. The two statements that mark a receipt applied INSIDE a writer's own fenced batch (the SQL is owned here so the writers need no import of the receipt module, which imports this one;
// the receipt module's `appliedStatements` delegates to it). They read the entity revision AFTER the writer's BUMP, so they come last, and the changes()>=1 assertion rolls the whole batch back when the
// receipt is no longer this attempt's pending row.
export const RECEIPT_TAIL_STATEMENTS=2;
// The UPDATE matches the STORED pending row on its whole identity, not just its id: request_id, state 'pending', attempt, the stored target (target_kind, target_id = the entity this writer bumps), the stored planned revision
// (planned_revision + 1 must equal the entity revision AFTER the writer's BUMP, i.e. the revision this batch just proved with REVISION and produced) and the stored marker generation (it must equal the live marker generation,
// which the batch's own FENCE statement already proved equals the generation the writer read). Any mismatch updates no row, changes()>=1 fails and the whole batch (entity data, revision and receipt) rolls back.
const APPLIED="UPDATE canonical_write_receipt SET state='applied',applied_revision=COALESCE((SELECT revision FROM canonical_revision WHERE kind=? AND id=?),0),error_class=NULL,next_attempt_at=NULL,updated_at=?,settled_at=? WHERE request_id=? AND state=? AND attempts=? AND target_kind=? AND target_id=? AND planned_revision+1=COALESCE((SELECT revision FROM canonical_revision WHERE kind=? AND id=?),0) AND marker_generation=COALESCE((SELECT generation FROM film_person_authority WHERE id=1),-1)";
// ADR 0244 (AIR-725, node D1): `measure` = {sets:'measure_state=?,...',values:[...]} appends the receipt measurement columns to the SAME applied UPDATE. Without it the statement is the constant above, byte for byte.
// The columns exist only after migration 0061 is applied (node D2); nothing calls this with a measurement before node D3.
const appliedUpdate=measure=>measure?APPLIED.replace('settled_at=? WHERE','settled_at=?,'+measure.sets+' WHERE'):APPLIED;
const appliedTail=({requestId,attempt,target,now,measure})=>[[appliedUpdate(measure),measure?[target.kind,target.id,now,now,...measure.values,requestId,'pending',attempt,target.kind,target.id,target.kind,target.id]:[target.kind,target.id,now,now,requestId,'pending',attempt,target.kind,target.id,target.kind,target.id]],[assertSql('changes()>=1'),[]]];
// What a writer appends when its caller passes `receiptMark` = {requestId,attempt,now,target:{kind,id}} (the values `receiptedWrite` hands to `run`, plus the clock reading). The mark's target must be exactly
// the entity the writer bumps: any other shape is refused with film_person_invalid before the database is touched. Without a mark the tail is empty and the writer behaves exactly as before.
function receiptTail(mark,entity){
 if(mark===undefined||mark===null)return [];
 const ok=typeof mark==='object'&&typeof mark.requestId==='string'&&mark.requestId&&Number.isInteger(mark.attempt)&&mark.attempt>=1&&typeof mark.now==='string'&&mark.now
  &&mark.target&&mark.target.kind===entity.kind&&mark.target.id===entity.id;
 if(!ok)throw failed('film_person_invalid');
 return appliedTail({requestId:mark.requestId,attempt:mark.attempt,target:entity,now:mark.now});
}

function filmId(value){if(typeof value!=='string'||!FILM_ID.test(value))throw failed('film_person_invalid');return value;}
function personId(value){if(typeof value!=='string'||!PERSON_ID.test(value))throw failed('film_person_invalid');return value;}
function revisionOf(value){if(!Number.isInteger(value)||value<0)throw failed('film_person_invalid');return value;}
function text(value){if(typeof value!=='string'||!value)throw failed('film_person_invalid');return value;}
const json=value=>value===undefined||value===null?null:JSON.stringify(value);
function trustedFlag(item){return item?.trusted&&!item?.conflicting?1:0;}

// AIR-368: the automatic localization source table exists from schema 14. A merge adopts the retired Film's rows only where it can.
async function hasSourceTable(db){return !!(await one(db,"SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='film_localization_source'"));}

// AIR-369: the admission and retention tables exist from schema 15; a merge moves or drops the retired Film's rows only where they exist.
async function hasTable(db,name){return !!(await one(db,"SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?",[name]));}

async function current(db,kind,id){return Number((await one(db,'SELECT revision FROM canonical_revision WHERE kind=? AND id=?',[kind,id]))?.revision??0);}

// Runs the statements as one batch and names the failure. After a failed batch the marker and the revisions are read again, so the
// error says whether the authority moved, an entity moved, or the data itself refused (a trusted id, an ordinal, a missing person).
// ADR 0219 causal wake. After a commit that touched a table whose triggers write the Catalog Enrichment inbox, make idle runnable work start without waiting for the cron.
// Best effort, AFTER the commit (never inside the batch, no network in a transaction): a lost wake is recovered by reconcile, and while the producer is dormant (not bundled, schema absent, control not active) it is a no-op.
// AIR-631: an ACTUAL protection release (the owner `release` statement and the owner clear's own signal) wakes too; an ordinary provenance upsert matches neither.
const ENRICHMENT_CAUSAL=/film_external_id|film_dimension|film_redirect|tmdb_retirement_decision|letterboxd_admission|film_rated_admission|UPDATE\s+film_metadata_field\s+SET\s+tier=|INTO\s+enrichment_signal/i;
async function wakeEnrichment(env,statements){
 if(typeof CatalogEnrichmentRunner==='undefined')return;
 if(!statements.some(([sql])=>ENRICHMENT_CAUSAL.test(sql)))return;
 try{
  const now=new Date().toISOString();
  if(await CatalogEnrichmentRunner.hasRunnable(env,{now}))await CatalogEnrichmentRunner.kick(env);
 }catch{}
}
// The copy of the generated merged-name aliases (used only while the search index exists; ADR 0243). A new row is copied as it is. On a collision the retired row's contributions are
// appended to the stored value with the SAME lossless textual semantics as the preserved-name upsert of the search index seam: the stored text is kept verbatim, a stored
// non-array (object, scalar, text) is converted to a list that keeps it, a retired contribution is added only when it is not already there (booleans and nulls keep their type), and
// a replay changes nothing. `OLDT`/`NEWT` are the two sides as list text.
const WS_TRIM=" '||char(9)||char(10)||char(13)||'";
const LIST=value=>"(CASE WHEN "+value+" IS NULL THEN '[]' WHEN json_valid("+value+") AND json_type("+value+")='array' THEN "+value+" WHEN json_valid("+value+") THEN '['||trim("+value+",'"+WS_TRIM+"')||']' ELSE '['||json_object('legacy_text',"+value+")||']' END)";
const OLDT=LIST('film_alias.provenance_json'),NEWT=LIST('excluded.provenance_json');
const ELEMENT="(CASE n.type WHEN 'object' THEN json(n.value) WHEN 'array' THEN json(n.value) WHEN 'text' THEN json_quote(n.value) WHEN 'null' THEN 'null' WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE CAST(n.value AS TEXT) END)";
const MISSING="(SELECT group_concat(e,',') FROM (SELECT "+ELEMENT+" AS e FROM json_each("+NEWT+") n WHERE NOT EXISTS (SELECT 1 FROM json_each("+OLDT+") o WHERE o.type=n.type AND o.value IS n.value)))";
const MERGED_ALIAS_COPY="INSERT INTO film_alias (film_id,kind,value,provenance_json) SELECT ?,kind,value,provenance_json FROM film_alias WHERE film_id=? AND kind IN ('merged_title','merged_owner_candidate') ON CONFLICT(film_id,kind,value) DO UPDATE SET provenance_json=CASE"
 +" WHEN film_alias.provenance_json IS NULL THEN excluded.provenance_json"
 +" WHEN "+MISSING+" IS NULL THEN film_alias.provenance_json"
 +" WHEN json_array_length("+OLDT+")=0 THEN '['||"+MISSING+"||']'"
 +" ELSE substr(rtrim("+OLDT+",'"+WS_TRIM+"'),1,length(rtrim("+OLDT+",'"+WS_TRIM+"'))-1)||','||"+MISSING+"||']' END";
async function commit(env,gate,statements,entities,tail=[],index=[],cap=MUTATION_STATEMENT_CAP){
 const db=database(env);
 if(!db||typeof db.batch!=='function')throw failed('film_person_unavailable');
 // The writer's own statements are capped; the receipt tail (AIR-374 P3-0a, at most two statements, after the revision bump) rides on top of the cap.
 // `cap` is the writer's own cap plus the statements of its Person shadow (AIR-755): the legacy statements stay capped at MUTATION_STATEMENT_CAP.
 if(statements.length>cap||tail.length>2)throw failed('film_person_bounded');
 // The index unit (AIR-808 S3.2b) rides BEFORE the writer's last statement (its revision bump) so the bump stays immediately in front of the receipt tail, as every receipt reader expects.
 // A merge (AIR-808 S3.3) places its index statements at named positions of the writer's statements: `index={insert:[[position,[statement,...]],...]}` puts them in front of statements[position].
 const placed=Array.isArray(index)?(index.length?[...statements.slice(0,-1),...index,statements[statements.length-1]]:statements):statements.flatMap((item,at)=>[...index.insert.filter(([position])=>position===at).flatMap(([,list])=>list),item]);
 try{await db.batch([...placed,...tail].map(([sql,params])=>db.prepare(sql).bind(...params)));}
 catch(error){
  dropGateReuse(env);
  const message=String(error?.message||error);
  if(/CHECK constraint failed/i.test(message)){
   let again;
   try{again=await readAuthority(env);}catch{throw failed('film_person_unavailable',error);}
   if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_fence',error);
   if(await letterboxdEpochMoved(db,gate))throw failed('letterboxd_epoch_fence',error);
   for(const entity of entities){
    if(await current(db,entity.kind,entity.id)!==entity.expected)throw failed('film_person_revision_conflict',error);
   }
   throw failed('film_person_precondition',error);
  }
  if(/UNIQUE constraint failed: film_external_id/i.test(message))throw failed('identity_collision',error);
  if(/UNIQUE constraint failed: film_person_credit|UNIQUE constraint failed: index 'film_person_credit_order'/i.test(message))throw failed('credit_ordinal_conflict',error);
  if(/UNIQUE constraint failed: person\.role_id/i.test(message))throw failed('person_role_collision',error);
  // AIR-755: the shadow's own refusals (a second owner of a claimed key; a membership or marker that moved between the read and the commit)
  if(/person_key_claim_conflict/i.test(message))throw failed('person_key_claim_conflict',error);
  if(/person_record_membership|person_record_marker|canonical_person_marker/i.test(message))throw failed('film_person_precondition',error);
  if(/FOREIGN KEY constraint failed/i.test(message))throw failed('film_person_reference',error);
  // an UNCERTAIN outcome (the batch may have committed before the answer was lost) wakes too: a wake with nothing runnable is a no-op, and the committed signal never waits for the reconcile alone
  await wakeEnrichment(env,statements);
  throw failed('film_person_unavailable',error);
 }
 await wakeEnrichment(env,statements);
}

// The pieces the other fenced writers of the canonical domain reuse (the localization source writer); not a second API.
export const fenced={scopeConditions,schemaScopeOf,assertSql,FENCE,REVISION,BUMP,WITNESS_BUMP,witnessBump,appliedTail,receiptTail,bindProducerFence,bindLetterboxdFence,bindApprovedPins,approvedPinsOf,letterboxdEpochMoved,head:(gate,entities)=>head(gate,entities),MUTATION_STATEMENT_CAP,commit:(env,gate,statements,entities,tail,index,cap)=>commit(env,gate,statements,entities,tail,index,cap),filmId,personId,revisionOf,text,json};

// AIR-599 / ADR 0207 decision 4b: ONLY the Letterboxd producer fence (kind `letterboxd`, the Sync epoch) is bound by the writers that did not bind a producer fence before
// (the rated admission and the receipt transitions). Any other fence kind on the env is left alone there, so no other producer's batches change.
function bindLetterboxdFence(env,gate){
 if(env&&env.producerFence&&env.producerFence.kind==='letterboxd')gate.producerFence=env.producerFence;
 // AIR-599 (fifth review of PR #1009): the check reservation of a Letterboxd identity effect (see ratings-d1 effectGuardStatements) is asserted in the same batch.
 if(env&&env.effectGuard)gate.effectGuard=env.effectGuard;
 return gate;
}
// After a failed CHECK: true when the batch carried the Letterboxd fence and the Sync epoch it asserted is no longer the running one.
async function letterboxdEpochMoved(db,gate){
 const fence=gate&&gate.producerFence;
 if(!fence||fence.kind!=='letterboxd')return false;
 try{const row=await one(db,"SELECT 1 AS ok FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare' AND epoch=?",[fence.epoch]);return !row;}catch{return false;}
}
const RESERVATION_SQL=/^\(EXISTS \(SELECT 1 FROM ratings_document WHERE key=\? AND instr\(body,\?\)>0\) OR EXISTS \(SELECT 1 FROM ratings_document a JOIN ratings_document b /;
function rowsReservationSql(){return typeof PersonalGuards!=='undefined'?PersonalGuards.RESERVATION_ROWS_SQL:null;}
// AIR-664: the authority pins an OPERATION froze at its approval (Film/Person generation, schema contract version, owner-review generation and writes). The operation binds them with bindApprovedPins and the
// fixed statements below are asserted in the SAME batch as every statement the gate heads: the marker generation the writer read fresh proves no approved generation. The caller supplies values, never SQL.
const APPROVED_WRITES=['open','held'];
function approvedPinsOf(pins){
 if(!pins||typeof pins!=='object'||Array.isArray(pins)||!Number.isInteger(pins.filmPersonGeneration)||pins.filmPersonGeneration<0||!Number.isInteger(pins.schemaVersion)||pins.schemaVersion<1||!Number.isInteger(pins.ownerReviewGeneration)||pins.ownerReviewGeneration<0||!APPROVED_WRITES.includes(pins.ownerReviewWrites))throw failed('film_person_invalid');
 // AIR-653: optional extra approved conditions of the same operation (for example another authority's generation, or the absence of a witness row), asserted with the fixed pins in the same batches. The caller supplies SQL conditions with
 // their values like `guards` of the writers (a boolean expression, at most 4); they are absent for every earlier caller, so its pins and statements are unchanged.
 let guards;
 if(pins.guards!==undefined){
  if(!Array.isArray(pins.guards)||pins.guards.length>4)throw failed('film_person_invalid');
  guards=Object.freeze(pins.guards.map(guard=>{
   if(!guard||typeof guard.sql!=='string'||!guard.sql||!Array.isArray(guard.params)||guard.params.some(value=>value===undefined))throw failed('film_person_invalid');
   return Object.freeze({sql:guard.sql,params:Object.freeze([...guard.params])});
  }));
 }
 return Object.freeze({filmPersonGeneration:pins.filmPersonGeneration,schemaVersion:pins.schemaVersion,ownerReviewGeneration:pins.ownerReviewGeneration,ownerReviewWrites:pins.ownerReviewWrites,...(pins.schemaScope!==undefined?{schemaScope:schemaScopeOf(pins.schemaScope)}:{}),...(guards?{guards}:{})});
}
function bindApprovedPins(gate,pins){gate.approvedPins=approvedPinsOf(pins);return gate;}
// AIR-930 (owner decision 13.12): an OPT-IN scoped schema compatibility contract for ONE operation, in place of the exact global schema version. A DDL elsewhere in the database must not stop an unrelated operation, but a change to anything this operation reads or
// writes must. The scope is the full set of schema objects (tables, indexes, triggers, views) whose `tbl_name` is one of the scope tables, each with its exact SQL, where the scope tables are the operation's tables CLOSED over what their own triggers and foreign keys reach (a trigger fires only when ITS table is written, so the dependencies of a write are exactly the tables its triggers and cascades touch; the closure is computed by src/schema-scope.js). It is asserted in
// the SAME batch as the reservation and as the domain write (both go through approvedPinStatements), so a relevant change between the preflight, the reservation and the commit fails the domain batch whole (no claim, no evidence; a reservation made BEFORE the change stays and is reconciled by the operator's STOP and readback protocol). `schemaVersion` then only acts as a floor (a prerequisite,
// never the only check). Callers that pass no `schemaScope` keep the exact global equality unchanged.
const SCOPE_NAME=/^[a-z][a-z0-9_]{0,63}$/,SCOPE_KINDS=['table','index','trigger','view'],SCOPE_MAX_TABLES=80,SCOPE_MAX_OBJECTS=500,SCOPE_MAX_BYTES=393216;
function schemaScopeOf(scope){
 const bad=()=>failed('film_person_invalid');
 if(!scope||typeof scope!=='object'||Array.isArray(scope)||!Array.isArray(scope.tables)||!Array.isArray(scope.objects))throw bad();
 if(scope.tables.length<1||scope.tables.length>SCOPE_MAX_TABLES||scope.tables.some(name=>typeof name!=='string'||!SCOPE_NAME.test(name))||new Set(scope.tables).size!==scope.tables.length||scope.tables.some((name,i)=>i&&scope.tables[i-1]>=name))throw bad();
 if(scope.objects.length<1||scope.objects.length>SCOPE_MAX_OBJECTS)throw bad();
 const seen=new Set();
 for(const entry of scope.objects){
  if(!Array.isArray(entry)||entry.length!==4||!SCOPE_KINDS.includes(entry[0])||typeof entry[1]!=='string'||!entry[1]||typeof entry[2]!=='string'||!scope.tables.includes(entry[2])||(entry[3]!==null&&typeof entry[3]!=='string'))throw bad();
  const id=entry[0]+'\u0000'+entry[1];if(seen.has(id))throw bad();seen.add(id);
 }
 if(JSON.stringify(scope.objects).length>SCOPE_MAX_BYTES||scope.objects.some(entry=>Buffer.byteLength(JSON.stringify(entry),'utf8')>SCOPE_CHUNK_BYTES))throw bad();
 return Object.freeze({tables:Object.freeze([...scope.tables]),objects:Object.freeze(scope.objects.map(entry=>Object.freeze([...entry])))});
}
// D1 refuses a statement over 100 KB (bound parameters included) and the footprint of the real chain is ~110 KB, so the exact-SQL assertion is CHUNKED: the table/object COUNT stays one small statement, and every pinned object is then matched
// exactly (type, name, table, SQL) by one statement per slice of at most SCOPE_CHUNK_BYTES. The slices partition the object list, so the conjunction is the same exact-footprint assertion.
const SCOPE_CHUNK_BYTES=40000;
function scopeChunks(objects){
 const out=[];let cur=[],size=2;
 for(const object of objects){const n=Buffer.byteLength(JSON.stringify(object),'utf8')+1;if(cur.length&&size+n>SCOPE_CHUNK_BYTES){out.push(cur);cur=[];size=2;}cur.push(object);size+=n;}
 if(cur.length)out.push(cur);
 return out;
}
function scopeConditions(scope){return [
 ['(SELECT COUNT(*) FROM sqlite_master WHERE tbl_name IN (SELECT value FROM json_each(?)))=?',[JSON.stringify(scope.tables),scope.objects.length]],
 ...scopeChunks(scope.objects).map(chunk=>["(SELECT COUNT(*) FROM json_each(?) j JOIN sqlite_master m ON m.type=json_extract(j.value,'$[0]') AND m.name=json_extract(j.value,'$[1]') AND m.tbl_name=json_extract(j.value,'$[2]') AND m.sql IS json_extract(j.value,'$[3]'))=?",[JSON.stringify(chunk),chunk.length]]),
];}
const approvedPinStatements=pins=>[
 [assertSql("EXISTS (SELECT 1 FROM film_person_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?)"),[pins.filmPersonGeneration]],
 [assertSql(pins.schemaScope?'EXISTS (SELECT 1 FROM schema_contract WHERE id=1 AND version>=?)':'EXISTS (SELECT 1 FROM schema_contract WHERE id=1 AND version=?)'),[pins.schemaVersion]],
 ...(pins.schemaScope?scopeConditions(pins.schemaScope).map(([sql,params])=>[assertSql(sql),params]):[]),
 [assertSql("EXISTS (SELECT 1 FROM owner_review_authority WHERE id=1 AND mode='d1' AND generation=? AND writes=?)"),[pins.ownerReviewGeneration,pins.ownerReviewWrites]],
 ...(pins.guards||[]).map(guard=>[assertSql(guard.sql),[...guard.params]]),
];
function head(gate,entities){
 const out=[[FENCE,[gate.generation]]];
 if(gate.approvedPins)out.push(...approvedPinStatements(approvedPinsOf(gate.approvedPins)));
 if(gate.producerFence)out.push(...fenceStatements(gate.producerFence));
 if(gate.effectGuard){
  const guard=gate.effectGuard;
  if(typeof guard.sql!=='string'||!Array.isArray(guard.params))throw failed('film_person_invalid');
  const rowsSql=rowsReservationSql();
  if(rowsSql&&guard.sql===rowsSql){
   if(guard.params.length!==1)throw failed('film_person_invalid');
  }else if(!RESERVATION_SQL.test(guard.sql)||guard.params.length!==6)throw failed('film_person_invalid');
  out.push([assertSql(guard.sql),guard.params]);
 }
 for(const entity of entities)out.push([REVISION,[entity.kind,entity.id,entity.expected]]);
 return out;
}

// ADR 0249: set-based legacy credit statements. The order of the input is the contract of the standing writer and is kept: an existing credit keeps its ordinal, a credit with an explicit ordinal takes it, and a credit without one is appended after the
// highest ordinal of its role AT ITS POSITION in the list. The list is cut into contiguous runs of the same kind (explicit or appended), one statement per run, so a homogeneous list of any length is one statement and a mixed list is a few, each run seeing
// the rows of the runs before it. A pair listed twice counts once (its first occurrence); removals run first, as before.
function creditStatements(filmId,remove,upsert){
 const out=[];
 for(const item of [...remove,...upsert])if(!ROLES.has(item.role))throw failed('film_person_invalid');
 if(remove.length)out.push(['DELETE FROM film_person_credit WHERE film_id=? AND EXISTS (SELECT 1 FROM json_each(?) WHERE json_extract(value,\'$[0]\')=film_person_credit.person_id AND json_extract(value,\'$[1]\')=film_person_credit.role)',[filmId,JSON.stringify(remove.map(item=>[personId(item.personId),item.role]))]]);
 const runs=[];
 for(const item of upsert){
  const person=personId(item.personId),explicit=item.ordinal!==undefined&&item.ordinal!==null;
  if(explicit&&(!Number.isInteger(item.ordinal)||item.ordinal<0))throw failed('film_person_invalid');
  const last=runs[runs.length-1];
  if(last&&last.explicit===explicit)last.items.push(explicit?[person,item.role,item.ordinal]:[person,item.role]);
  else runs.push({explicit,items:[explicit?[person,item.role,item.ordinal]:[person,item.role]]});
 }
 for(const run of runs){
  if(run.explicit)out.push(['INSERT INTO film_person_credit (film_id,person_id,role,ordinal) SELECT ?,p,r,o FROM (SELECT json_extract(value,\'$[0]\') AS p,json_extract(value,\'$[1]\') AS r,json_extract(value,\'$[2]\') AS o,MIN(key) FROM json_each(?) GROUP BY 1,2) WHERE NOT EXISTS (SELECT 1 FROM film_person_credit c WHERE c.film_id=? AND c.person_id=p AND c.role=r)',[filmId,JSON.stringify(run.items),filmId]]);
  else out.push(['INSERT INTO film_person_credit (film_id,person_id,role,ordinal) SELECT ?,p,r,(SELECT COALESCE(MAX(m.ordinal),-1)+1 FROM film_person_credit m WHERE m.film_id=? AND m.role=r)+ROW_NUMBER() OVER (PARTITION BY r ORDER BY k)-1 FROM (SELECT json_extract(value,\'$[0]\') AS p,json_extract(value,\'$[1]\') AS r,MIN(key) AS k FROM json_each(?) GROUP BY 1,2) WHERE NOT EXISTS (SELECT 1 FROM film_person_credit c WHERE c.film_id=? AND c.person_id=p AND c.role=r)',[filmId,filmId,JSON.stringify(run.items),filmId]]);
 }
 return out;
}


// One Film: its row, typed external ids, aliases and credits. Absent fields are left as they are.
// input: {id, expectedRevision, at, film:{contractVersion, canonicalIdentity?, originalTitle?, externalIds?, removeExternalIds?, aliases?},
//         credits?:{upsert?:[{personId,role,ordinal?}], remove?:[{personId,role}]}, requireExisting?:true, guards?:[{sql,params}]}
// `guards` (AIR-559) are caller-supplied proof conditions asserted INSIDE the same fenced batch, after the redirect and presence assertions and before any write: each is one SQL boolean expression over rows of this database with its bound params (internal code only, never request input). A guard that does not hold fails the whole batch with the receipt tail and nothing is written. At most 12.
// `evidence` (AIR-618, ADR 0215 decision 1, canonical path): at most 4 [sql,params] statements of the caller's identity evidence row (an insert and its assertion, built by src/identity-evidence-writer.js), appended INSIDE the same fenced batch after the Film's own writes and before the revision bump, so the evidence row and the canonical effect commit together or not at all. Absent: the batch is exactly as before.
// AIR-702 (ADR 0227): `evidence` may instead be `{before, after}` (each at most 4 statements). `before` runs after the Film row upsert and BEFORE the `film_external_id` writes: the evidence row and the single-use commit witness that the database trigger consumes at the guarded insert; `after` runs right after those writes (the consume assertion), before the revision bump.
// `requireExisting: true` (AIR-374 P3a, ADR 0126) adds ONE assertion INSIDE the same fenced batch, before the Film upsert: the Film row must exist when the batch runs. A Film that vanished after the caller's last read then fails the whole batch
// (receipt tail included) with `film_person_precondition`, and this writer never recreates it. Without the option nothing changes (the upsert creates the Film, as every other caller relies on).
function guardsOf(guards){
 if(guards===undefined)return [];
 if(!Array.isArray(guards)||guards.length>12)throw failed('film_person_invalid');
 return guards.map(guard=>{
  if(!guard||typeof guard.sql!=='string'||!guard.sql||!Array.isArray(guard.params)||guard.params.some(value=>value===undefined))throw failed('film_person_invalid');
  return {sql:guard.sql,params:guard.params};
 });
}
function evidenceStatements(list){
 if(!Array.isArray(list)||list.length>4)throw failed('film_person_invalid');
 return list.map(statement=>{
  if(!Array.isArray(statement)||typeof statement[0]!=='string'||!statement[0]||!Array.isArray(statement[1])||statement[1].some(value=>value===undefined))throw failed('film_person_invalid');
  return [statement[0],statement[1]];
 });
}
// An array is the statements appended after the Film's own writes (the form before the commit-time fence); `{before,after}` (ADR 0227) places the witness and the evidence rows it names BEFORE the
// `film_external_id` writes it authorizes, and its consume assertion right AFTER them.
function evidenceOf(evidence){
 if(evidence===undefined)return {before:[],after:[]};
 if(Array.isArray(evidence))return {before:[],after:evidenceStatements(evidence)};
 if(!evidence||typeof evidence!=='object'||Object.keys(evidence).some(key=>key!=='before'&&key!=='after'))throw failed('film_person_invalid');
 return {before:evidenceStatements(evidence.before??[]),after:evidenceStatements(evidence.after??[])};
}
export async function mutateFilm(env,input){
 const id=filmId(input?.id),expected=revisionOf(input?.expectedRevision),at=text(input?.at),film=input?.film||{};
 if(!Number.isInteger(film.contractVersion))throw failed('film_person_invalid');
 const tail=receiptTail(input.receiptMark,{kind:'film',id});
 if(input.requireExisting!==undefined&&input.requireExisting!==true)throw failed('film_person_invalid');
 const evidence=evidenceOf(input.evidence);
 const gate=bindProducerFence(env,assertWritable(await readWriterGate(env)));
 // AIR-653: an operation that froze authority pins at its approval (see approvedPinsOf) binds them here too, so the domain batch asserts them next to the receipt reservation's.
 if(input.approvedPins!==undefined&&input.approvedPins!==null)bindApprovedPins(gate,input.approvedPins);
 const db=database(env);
 // AIR-755: only a write that changes credits touches the Person tables, so only it reads the Person schema state.
 const creditsTouched=(input.credits?.upsert||[]).length>0||(input.credits?.remove||[]).length>0;
 const shadowPlan=creditsTouched?await readShadowPlan(env):null;
 const redirect=await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[id]);
 if(redirect)throw failed('film_person_redirect');
 const entities=[{kind:'film',id,expected}];
 const statements=head(gate,entities);
 statements.push([assertSql('NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[id]]);
 if(input.requireExisting===true)statements.push([assertSql('EXISTS (SELECT 1 FROM film WHERE id=?)'),[id]]);
 for(const guard of guardsOf(input.guards))statements.push([assertSql(guard.sql),guard.params]);
 statements.push(['INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET contract_version=excluded.contract_version,canonical_identity=COALESCE(excluded.canonical_identity,film.canonical_identity),original_title=COALESCE(excluded.original_title,film.original_title),updated_at=excluded.updated_at',[id,film.contractVersion,film.canonicalIdentity??null,film.originalTitle??null,at]]);
 statements.push(...evidence.before);
 for(const item of film.removeExternalIds||[])statements.push(['DELETE FROM film_external_id WHERE film_id=? AND scheme=? AND value=?',[id,text(item.scheme),String(item.value)]]);
 for(const item of film.externalIds||[])statements.push(['INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES (?,?,?,?,?,?) ON CONFLICT(film_id,scheme,value) DO UPDATE SET trusted=excluded.trusted,conflicting=excluded.conflicting,provenance_json=excluded.provenance_json',[id,text(item.scheme),String(item.value),trustedFlag(item),item.conflicting?1:0,json(item.provenance)]]);
 for(const item of film.aliases||[])statements.push(['INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES (?,?,?,?) ON CONFLICT(film_id,kind,value) DO NOTHING',[id,item.kind||'title',text(item.value),json(item.provenance)]]);
 // ADR 0249: credits travel as bound JSON lists, so the statement count does not depend on the list size.
 statements.push(...creditStatements(id,input.credits?.remove||[],input.credits?.upsert||[]));
 // AIR-755: the shadow of the credit changes, after the legacy credit statements, in the same batch.
 const shadow=shadowPlan?creditShadowStatements({assertSql,BUMP},shadowPlan,{filmId:id,upsert:input.credits?.upsert||[],remove:input.credits?.remove||[],at}):[];
 statements.push(...shadow);
 statements.push(...evidence.after);
 statements.push([BUMP,['film',id,at]]);
 // AIR-808 S3.2b: the derived search index unit rides in the SAME fenced batch (before the writer's revision bump, so the bump stays right before the receipt tail) and outside the project statement cap, which
 // bounds the writer's own statements only. `null` while the maintenance gate is closed or the index tables are absent: the batch is then exactly the old one.
 const index=await planFilmSearchIndexUnit(env,{id,assertSql,pending:{originalTitle:film.originalTitle,aliases:(film.aliases||[]).map(item=>text(item.value))}});
 // AIR-982 S2 (ADR 0270 decision 3): the credit shadow admits records and mirrors their legacy name aliases, so the search units of the Persons it touches are rewritten in this same fenced batch.
 const people=shadowPlan&&shadowPlan.state==='ready'&&(input.credits?.upsert||[]).length?await planCreditSearchIndex(db,{ids:(input.credits?.upsert||[]).map(item=>item.personId),at}):null;
 await commit(env,gate,statements,entities,tail,[...(index?index.statements:[]),...(people?people.statements:[])],MUTATION_STATEMENT_CAP+shadow.length);
 return {id,revision:expected+1};
}

// One Person: its row, external ids and aliases. A Person has no localization write here (a reviewed or owner name is never touched).
// input: {id, expectedRevision, at, person:{roleId, contractVersion, externalIds?, removeExternalIds?, aliases?}, presence?:'existing'|'absent'}
// `presence` (AIR-374 P3a, ADR 0130) adds ONE assertion INSIDE the same fenced batch, before the row upsert: 'existing' requires the Person row to exist when the batch runs (it never creates one), 'absent' requires that it does not (it never
// overwrites one). A Person that appeared or vanished after the caller's last read then fails the whole batch (receipt tail included) with `film_person_precondition`. Without the option nothing changes (the upsert creates or updates, as every other caller relies on).
// `uniqueTrusted: true` (ADR 0130) adds ONE more assertion in the same batch: no OTHER Person owns any of the trusted, non-conflicting external ids this call upserts (schema v1 has no unique index for person_external_id, unlike film_external_id), so a trusted
// owner that appears after the caller's read rolls the whole batch back with `film_person_precondition`. The trusted ids travel as one bound JSON list (ADR 0249: no count ceiling of our own). Without it nothing changes.
export async function mutatePerson(env,input){
 const id=personId(input?.id),expected=revisionOf(input?.expectedRevision),at=text(input?.at),person=input?.person||{};
 if(!Number.isInteger(person.contractVersion))throw failed('film_person_invalid');
 const roleId=text(person.roleId);
 if(input.presence!==undefined&&input.presence!=='existing'&&input.presence!=='absent')throw failed('film_person_invalid');
 if(input.uniqueTrusted!==undefined&&input.uniqueTrusted!==true)throw failed('film_person_invalid');
 const tail=receiptTail(input.receiptMark,{kind:'person',id});
 const gate=bindProducerFence(env,assertWritable(await readWriterGate(env)));
 const shadowPlan=await readShadowPlan(env);
 const plannedHolder=await plannedHolderOf(env,shadowPlan,id,person);
 const entities=[{kind:'person',id,expected}];
 const statements=head(gate,entities);
 // ADR 0211 decision 3 (AIR-605): optional caller guards, the same bounded shape as mutateFilm's, asserted INSIDE the batch (an invalidated Film plan, a stale epoch, a lost lease or a moved control generation refuse the Person unit).
 for(const guard of guardsOf(input.guards))statements.push([assertSql(guard.sql),guard.params]);
 if(input.presence==='existing')statements.push([assertSql('EXISTS (SELECT 1 FROM person WHERE id=?)'),[id]]);
 if(input.presence==='absent')statements.push([assertSql('NOT EXISTS (SELECT 1 FROM person WHERE id=?)'),[id]]);
 if(input.uniqueTrusted===true){
  const trusted=(person.externalIds||[]).filter(item=>trustedFlag(item)===1);
  // AIR-755 (review P1 #1): with the schema ready, another legacy Person that holds the key is not a collision when ITS record is held by the same holder as this record (role siblings and compatible bridges are one human); the holder is proven in this batch. Without the schema nothing changes.
  const relax=plannedHolder?plannedHolder.holder:null;
  if(trusted.length)statements.push([assertSql('NOT EXISTS (SELECT 1 FROM person_external_id e WHERE e.trusted=1 AND e.conflicting=0 AND e.person_id<>? AND (e.scheme,e.value) IN (SELECT json_extract(value,\'$[0]\'),json_extract(value,\'$[1]\') FROM json_each(?))'+(relax?' AND NOT COALESCE((SELECT r.person_id FROM person_record r WHERE r.record_id=e.person_id)=?,0)':'')+')'),[id,JSON.stringify(trusted.map(item=>[text(item.scheme),String(item.value)])),...(relax?[relax]:[])]]);
 }
 statements.push(['INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET role_id=excluded.role_id,contract_version=excluded.contract_version,updated_at=excluded.updated_at',[id,roleId,person.contractVersion,at]]);
 // ADR 0249: external ids and aliases travel as bound JSON lists (one statement each however long), so the legacy statement count does not depend on the number of items.
 const removed=(person.removeExternalIds||[]).map(item=>[text(item.scheme),String(item.value)]);
 if(removed.length)statements.push(['DELETE FROM person_external_id WHERE person_id=? AND (scheme,value) IN (SELECT json_extract(value,\'$[0]\'),json_extract(value,\'$[1]\') FROM json_each(?))',[id,JSON.stringify(removed)]]);
 const externalIds=(person.externalIds||[]).map(item=>[text(item.scheme),String(item.value),trustedFlag(item),item.conflicting?1:0,json(item.provenance)]);
 if(externalIds.length)statements.push(['INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) SELECT ?,json_extract(value,\'$[0]\'),json_extract(value,\'$[1]\'),json_extract(value,\'$[2]\'),json_extract(value,\'$[3]\'),json_extract(value,\'$[4]\') FROM json_each(?) WHERE true ON CONFLICT(person_id,scheme,value) DO UPDATE SET trusted=excluded.trusted,conflicting=excluded.conflicting,provenance_json=excluded.provenance_json',[id,JSON.stringify(externalIds)]]);
 const aliases=(person.aliases||[]).map(item=>[item.kind||'name',text(item.value),json(item.provenance)]);
 if(aliases.length)statements.push(['INSERT INTO person_alias (person_id,kind,value,provenance_json) SELECT ?,json_extract(value,\'$[0]\'),json_extract(value,\'$[1]\'),json_extract(value,\'$[2]\') FROM json_each(?) WHERE true ON CONFLICT(person_id,kind,value) DO NOTHING',[id,JSON.stringify(aliases)]]);
 // AIR-755: the shadow of this write (record, evidence, aliases, claims), identity first, in the same batch; before the legacy BUMP.
 const shadow=await personShadowStatements(env,{assertSql,BUMP},shadowPlan,{id,person,at,planned:plannedHolder});
 statements.push(...shadow);
 statements.push([BUMP,['person',id,at]]);
 // AIR-982 S2 (ADR 0270 decision 3): the shadow admits the record to its planned holder and writes its source aliases; the holder's search unit is rewritten in this same fenced batch (nothing while the staged tables are absent).
 const index=await planPersonWriteSearchIndex(env,{id,person,at,planned:plannedHolder});
 await commit(env,gate,statements,entities,tail,index?index.statements:[],MUTATION_STATEMENT_CAP+shadow.length);
 return {id,revision:expected+1};
}

// The credited legacy Person ids whose records the credit shadow admits and whose legacy name aliases it mirrors. `null` while the staged index tables are absent.
async function planCreditSearchIndex(db,{ids,at}){
 if(!(await personSearchIndexPresent(db)))return null;
 const model=await readCreditAdmissionModel(db,ids);
 if(!model.personIds.length&&!ids.length)return null;
 return planPersonSearchMaintenance(db,{assertSql,personIds:model.personIds,admits:model.admits,present:true,apply:world=>model.apply(world,at)});
}

async function planPersonWriteSearchIndex(env,{id,person,at,planned}){
 const db=database(env);
 if(!(await personSearchIndexPresent(db)))return null;
 if(!planned)throw personSearchIndexUnplanned();
 const aliases=shadowAliasRowsOf(id,person,at);
 return planPersonSearchMaintenance(db,{assertSql,personIds:[planned.holder],admits:[id],present:true,apply:world=>{
  world.admit(id,planned.holder);
  for(const alias of aliases)world.upsertAlias(id,{kind:alias.kind,value:alias.value,source:alias.source,type:alias.type,observed_at:alias.observedAt},{mode:'ignore'});
 }});
}

// A merge of one Film into another: a redirect from the retired id to the survivor, with the retired Film's aliases, credits, external ids,
// membership, metadata, dimensions and sync clocks adopted by the survivor or refused, never silently dropped (see `reconcile` below). It touches two entities and proves both revisions, that the survivor is not itself a redirect
// (no chain grows, no cycle forms), that the retired Film is not already redirected and has no generation or EPG history, all in the same
// batch. Different trusted values of one scheme need `evidence.verified === true` (ADR 0009); `tmdb` and `tmdb_tv` are different schemes.
// input: {from, to, expected:{from, to}, at, evidence?:{verified?}, resolve?:{metadata?, identity?, metadataState?, localization?, fingerprint?,
// prediction?, sync?}} where a value is 'survivor' or 'retired' (and 'newest' for sync): the caller's explicit choice when both Films hold
// different data of that kind. A repeated merge of an already
// redirected id is a no-op.
export async function mergeFilms(env,input){
 const from=filmId(input?.from),to=filmId(input?.to),at=text(input?.at);
 if(from===to)throw failed('film_person_invalid');
 const expectedFrom=revisionOf(input?.expected?.from),expectedTo=revisionOf(input?.expected?.to);
 const gate=bindProducerFence(env,assertWritable(await readWriterGate(env)));
 const db=database(env);
 // AIR-755: a merge moves credits, so its batch keeps the Person shadow of the credits in step (the shadow credit references the retired Film row it deletes).
 const shadowPlan=await readShadowPlan(env);
 await assertNoCreditConflict(env,shadowPlan,{from,to});
 const shadow=mergeFilmShadowStatements({assertSql,BUMP},shadowPlan,{from,to,at});
 const existing=await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[from]);
 if(existing){
  if(existing.to_film_id===to)return {merged:false,already:true,from,to};
  throw failed('film_person_redirect_conflict');
 }
 if(await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[to]))throw failed('film_person_redirect');
 const [fromRow,toRow]=await Promise.all([one(db,'SELECT id FROM film WHERE id=?',[from]),one(db,'SELECT id FROM film WHERE id=?',[to])]);
 if(!fromRow||!toRow)throw failed('film_person_reference');
 const [fromIds,toIds]=await Promise.all([many(db,'SELECT scheme,value FROM film_external_id WHERE film_id=? AND trusted=1 AND conflicting=0',[from]),many(db,'SELECT scheme,value FROM film_external_id WHERE film_id=? AND trusted=1 AND conflicting=0',[to])]);
 for(const left of fromIds)for(const right of toIds){
  if(left.scheme===right.scheme&&String(left.value)!==String(right.value)&&input?.evidence?.verified!==true)throw failed('film_person_identity_conflict');
 }
 // AIR-370: a Film with an owner TMDB retirement decision (schema 16) is not merged away silently; its history outlives it.
 const decisions=!!(await one(db,"SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tmdb_retirement_decision'"));
 if(decisions&&await one(db,'SELECT 1 AS present FROM tmdb_retirement_decision WHERE film_id=? LIMIT 1',[from]))throw failed('film_person_retirement_history');
 const entities=[{kind:'film',id:from,expected:expectedFrom},{kind:'film',id:to,expected:expectedTo}];
 const s=head(gate,entities);
 s.push(...shadow.proof);
 if(decisions)s.push([assertSql('NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision WHERE film_id=?)'),[from]]);
 s.push([assertSql('NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[to]]);
 s.push([assertSql('NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[from]]);
 s.push([assertSql('NOT EXISTS (SELECT 1 FROM film_generation WHERE film_id=?) AND NOT EXISTS (SELECT 1 FROM film_epg_last_airing WHERE film_id=?)'),[from,from]]);
 const proofAt=s.length;
 // External ids move as untrusted copies first, then the retired Film's rows go, then the trusted ones are restored on the survivor, so
 // the one-trusted-owner index is never violated and a different owner of the same trusted value still refuses the batch.
 s.push(['INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) SELECT ?,scheme,value,0,conflicting,provenance_json FROM film_external_id WHERE film_id=? ON CONFLICT(film_id,scheme,value) DO NOTHING',[to,from]]);
 s.push(['DELETE FROM film_external_id WHERE film_id=?',[from]]);
 for(const item of fromIds)s.push(['UPDATE film_external_id SET trusted=1 WHERE film_id=? AND scheme=? AND value=? AND conflicting=0',[to,item.scheme,String(item.value)]]);
 const copyAt=s.length;
 s.push(['INSERT INTO film_alias (film_id,kind,value,provenance_json) SELECT ?,kind,value,provenance_json FROM film_alias WHERE film_id=? ON CONFLICT(film_id,kind,value) DO NOTHING',[to,from]]);
 const namesAt=s.length;
 // The survivor's own credits keep their ordinals; the retired Film's credits follow them in their own order (their ordinal plus the survivor's next free one), so no ordinal collides however the statement is evaluated.
 s.push(['INSERT INTO film_person_credit (film_id,person_id,role,ordinal) SELECT ?,c.person_id,c.role,c.ordinal+(SELECT COALESCE(MAX(s.ordinal),-1)+1 FROM film_person_credit s WHERE s.film_id=? AND s.role=c.role) FROM film_person_credit c WHERE c.film_id=? AND NOT EXISTS (SELECT 1 FROM film_person_credit s WHERE s.film_id=? AND s.person_id=c.person_id AND s.role=c.role)',[to,to,from,to]]);
 s.push(...shadow.adopt);
 s.push(["INSERT INTO localization_conflict (id,entity_kind,entity_id,value,source,provenance_json,authority,reason,at) SELECT 'film:'||?||':'||json_object('reason',reason,'value',value,'source',source),'film',?,value,source,provenance_json,authority,reason,at FROM localization_conflict WHERE entity_kind='film' AND entity_id=? ON CONFLICT(id) DO NOTHING",[to,to,from]]);
 s.push(['INSERT INTO watchlist_film (film_id,updated_at) SELECT ?,updated_at FROM watchlist_film WHERE film_id=? ON CONFLICT(film_id) DO NOTHING',[to,from]]);
 s.push(['UPDATE film_redirect SET to_film_id=? WHERE to_film_id=? AND from_id<>?',[to,from,to]]);
 // Automatic localization sources (schema 14): the survivor keeps its own row per source unless the retired Film observed that source later.
 const sources=await hasSourceTable(db);
 if(sources)s.push(['INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) SELECT ?,source,value,source_version,provenance_json,request_id,observed_at,? FROM film_localization_source WHERE film_id=? ON CONFLICT(film_id,source) DO UPDATE SET value=excluded.value,source_version=excluded.source_version,provenance_json=excluded.provenance_json,request_id=excluded.request_id,observed_at=excluded.observed_at,updated_at=excluded.updated_at WHERE excluded.observed_at>film_localization_source.observed_at',[to,at,from]]);
 // Verified rated admission (schema 15): one row per Film. The survivor keeps its own; an identical retired one is dropped, a retired one the
 // survivor lacks moves, and two different movie ids or short codes refuse the merge. The retention fact keeps the later observation.
 const admissions=await hasTable(db,'film_rated_admission');
 if(admissions){
  const [left,right]=await Promise.all([one(db,'SELECT tmdb,source_code FROM film_rated_admission WHERE film_id=?',[from]),one(db,'SELECT tmdb,source_code FROM film_rated_admission WHERE film_id=?',[to])]);
  if(left&&right&&(left.tmdb!==right.tmdb||left.source_code!==right.source_code))throw failed('film_person_data_conflict');
  if(left&&!right)s.push(['UPDATE film_rated_admission SET film_id=? WHERE film_id=?',[to,from]]);
  s.push(['INSERT INTO film_retention (film_id,basis,watchlist,evidence_json,request_id,observed_at,updated_at) SELECT ?,basis,watchlist,evidence_json,request_id,observed_at,? FROM film_retention WHERE film_id=? ON CONFLICT(film_id) DO UPDATE SET watchlist=excluded.watchlist,evidence_json=excluded.evidence_json,request_id=excluded.request_id,observed_at=excluded.observed_at,updated_at=excluded.updated_at WHERE excluded.observed_at>film_retention.observed_at',[to,at,from]]);
 }
 // Lid-only admission (schema 48, ADR 0217 decision 5c, AIR-674): the immutable proof row of a lid-only Film follows the merge to the survivor. Only `film_id` moves (the trigger freezes every other column), so the proof, receipt key and
 // history stay as admitted and the row is never deleted. One row per lid and one lid-only Film per row: a survivor that holds a different admission is a competing ownership and refuses the merge, as two rated admissions do.
 // The existence of both sides is asserted INSIDE the batch, so a stale survivor or an admission that appeared after the read rolls everything back. Absent table (schema below 48): nothing can be admitted, nothing moves.
 if(await hasTable(db,'film_lid_admission')){
  const [left,right]=await Promise.all([one(db,'SELECT lid FROM film_lid_admission WHERE film_id=?',[from]),one(db,'SELECT lid FROM film_lid_admission WHERE film_id=?',[to])]);
  if(left&&right)throw failed('film_person_data_conflict');
  // The proof must never outlive its LID claim (ADR 0217 5b ownership, independent review of AIR-674): after the external-id moves above, in this same batch, the lid has exactly one `letterboxd` claim on the whole table and it is the survivor's, trusted and
  // not conflicting. A survivor that holds the same lid as an unresolved (untrusted or conflicting) claim, or any other Film holding a claim of it, refuses the merge (`evidence.verified` does not bless it): nothing is resolved here.
  const lid=(left||right)?.lid;
  if(lid)s.push([assertSql("(SELECT COUNT(*) FROM film_external_id WHERE scheme='letterboxd' AND value=?)=1 AND EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='letterboxd' AND value=? AND trusted=1 AND conflicting=0)"),[lid,to,lid]]);
  if(left){
   s.push([assertSql('EXISTS (SELECT 1 FROM film_lid_admission WHERE lid=? AND film_id=?) AND NOT EXISTS (SELECT 1 FROM film_lid_admission WHERE film_id=?)'),[left.lid,from,to]]);
   s.push(['UPDATE film_lid_admission SET film_id=? WHERE lid=? AND film_id=?',[to,left.lid,from]]);
  }else s.push([assertSql('NOT EXISTS (SELECT 1 FROM film_lid_admission WHERE film_id=?)'),[from]]);
 }
 const discarded=[];
 // Discovery order is a column of the Film row, so the survivor must adopt the earlier proven fact before the retired row is deleted. No statement while the columns are absent; a partial set refuses the merge.
 const discoveryOrder=await discoveryOrderMergeStatement(db,from,to);
 if(discoveryOrder)s.push(discoveryOrder);
 // ADR 0214 (AIR-631): with the provenance control row at enforce or hold the metadata of the two Films is merged FIELD-WISE (six values plus their field rows, pins kept, history for every discarded value, release rows around it); the control row is asserted in the batch.
 const control=await readControl(db);
 const meta=control&&control.mode!=='off'?await reconcileMetadata(db,from,to,input?.resolve||{},at):null;
 if(control)s.push([assertSql('EXISTS (SELECT 1 FROM film_metadata_provenance_control WHERE id=1 AND mode=? AND revision=?)'),[control.mode,control.revision]]);
 if(meta)for(const item of meta.pre)s.push(item);
 const trace={};
 for(const item of await reconcile(db,from,to,input?.resolve||{},at,discarded,meta,trace))s.push(item);
 // Catalog Enrichment (schema 47): the retained membership of the retired Film moves to the survivor and its state rows go, in the SAME batch as the delete (both tables reference the Film, so the delete would otherwise be refused);
 // the survivor's own anchor_changed signal (written by the redirect trigger) then plans it from its anchors.
 if(await hasTable(db,'catalog_enrichment_member')){
  s.push(['INSERT OR IGNORE INTO catalog_enrichment_member (film_id,scope,admitted_at,signal_key) SELECT ?,scope,admitted_at,signal_key FROM catalog_enrichment_member WHERE film_id=?',[to,from]]);
  s.push(["INSERT OR IGNORE INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at,plan_epoch) SELECT ?,'film','*',0,'active','check_anchors',?,?,0 WHERE EXISTS (SELECT 1 FROM catalog_enrichment_member WHERE film_id=?)",[to,at,at,to]]);
  s.push(['DELETE FROM catalog_enrichment_state WHERE film_id=?',[from]]);
  s.push(['DELETE FROM catalog_enrichment_member WHERE film_id=?',[from]]);
 }
 s.push(...shadow.retire);
 // ADR 0285 decision 5 (AIR-1047): the owner's «Особо жду» row follows the merge to the survivor in this SAME batch, before the retired Film's delete (the foreign key would refuse it). None while the table is absent.
 const anticipation=await anticipationMergeStatements(db,from,to);
 s.push(...anticipation);
 s.push(...await personalMergeStatements(db,from,to));
 const FILM_ROW_DELETE='DELETE FROM film WHERE id=?';
 let filmDeleteAt=-1;
 for(const sql of [
  'DELETE FROM film_person_credit WHERE film_id=?',
  'DELETE FROM film_alias WHERE film_id=?',
  ...(sources?['DELETE FROM film_localization_source WHERE film_id=?']:[]),
  ...(admissions?['DELETE FROM film_rated_admission WHERE film_id=?','DELETE FROM film_retention WHERE film_id=?']:[]),
  'DELETE FROM film_metadata WHERE film_id=?',
  'DELETE FROM film_dimension WHERE film_id=?',
  'DELETE FROM film_sync_state WHERE film_id=?',
  'DELETE FROM watchlist_film WHERE film_id=?',
  "DELETE FROM localization_conflict WHERE entity_kind='film' AND entity_id=?",
  FILM_ROW_DELETE,
 ]){if(sql===FILM_ROW_DELETE)filmDeleteAt=s.length;s.push([sql,[from]]);}
 if(meta)for(const item of meta.post)s.push(item);
 s.push(['INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (?,?,?)',[from,to,at]]);
 const unitAt=s.length;
 s.push([BUMP,['film',to,at]]);
 s.push([BUMP,['film',from,at]]);
 // AIR-808 S3.3: the derived search index moves in this SAME batch, outside the project statement cap (which bounds the writer's own statements): the owner proof of both closures before the first mutation, the preserved
 // names of the retired Film with their row-size guard after the alias copy, the retired Film's index rows before its Film delete, and the survivor's replacement before the revision bumps. `null` while the maintenance gate is closed or the index tables are absent.
 const index=await planFilmSearchMergeUnit(env,{from,to,at,assertSql,localizationRow:trace.localization??null});
 // AIR-982 S2 (ADR 0270 decision 3): the merge shadow admits the credited records of the survivor (the legacy adoption has just moved the retired Film's credits) and mirrors their legacy name aliases: the Persons' search units move in this same batch, before the revision bumps.
 const credited=shadowPlan.state==='ready'?await many(db,'SELECT DISTINCT person_id FROM film_person_credit WHERE film_id IN (?,?)',[from,to]):[];
 const people=credited.length?await planCreditSearchIndex(db,{ids:credited.map(row=>row.person_id),at}):null;
 const peopleAt=people&&people.statements.length?[[unitAt,people.statements]]:[];
 if(index){
  // While the index exists, ordinary aliases keep the original contract (the survivor row wins) and the generated merged-name aliases are appended losslessly; without the index the
  // original single copy above is the whole behavior (no unapproved change of the legacy path).
  s.splice(copyAt,1,[s[copyAt][0].replace('WHERE film_id=? ON CONFLICT',"WHERE film_id=? AND kind NOT IN ('merged_title','merged_owner_candidate') ON CONFLICT"),s[copyAt][1]],[MERGED_ALIAS_COPY,[to,from]]);
  try{await commit(env,gate,s,entities,[],{insert:[[proofAt,index.proof],[namesAt+1,index.names],[filmDeleteAt+1,index.removal],...peopleAt,[unitAt+1,index.unit]]},MUTATION_STATEMENT_CAP+shadow.proof.length+shadow.adopt.length+shadow.retire.length+(discoveryOrder?1:0)+anticipation.length);}
  catch(error){throw await mergeIndexRefusal(error,index);}
 }else await commit(env,gate,s,entities,[],peopleAt.length?{insert:peopleAt}:[],MUTATION_STATEMENT_CAP+shadow.proof.length+shadow.adopt.length+shadow.retire.length+(discoveryOrder?1:0)+anticipation.length);
 return {merged:true,from,to,revisions:{from:expectedFrom+1,to:expectedTo+1},discarded};
}

// What the retired Film holds that the survivor would lose. Nothing is dropped silently: a difference is moved, shown to be covered, or refused
// until the caller names a side, and a chosen side that discards data is reported in `discarded`.
// - film_metadata: moved when the survivor has none; dropped when identical; otherwise refused unless `resolve.metadata` is 'survivor' or 'retired'.
// - film_dimension: a row the survivor lacks is moved; an identical one is dropped. A different identity, metadata (lifecycle), fingerprint or
//   prediction row is refused unless `resolve.identity`, `.metadataState`, `.fingerprint` or `.prediction` is 'survivor' or 'retired' (the identity
//   row carries the source version and provenance of corrections). A different localization: the survivor keeps its own and a
//   localization_conflict row records the other, except that a reviewed or owner value of the retired Film that the survivor would not keep is
//   refused unless `resolve.localization` chose.
// - film_sync_state: moved when the survivor has none. When both exist and differ the retired row is dropped only if it adds nothing: every one of
//   its clocks is null or covered by the survivor's (equal, or older with the survivor holding one), and the survivor's metadata body stands. A clock
//   the retired row holds that the survivor does not cover (newer, or the survivor's is null), or a body that came from the retired Film, is refused
//   unless `resolve.sync` is 'survivor', 'retired' or 'newest' (the field-wise newest non-null value). A missing row and null clocks differ (ADR 0070).
const SYNC_FIELDS=['metadata_at','synopsis_fetched_at','people_names_version','people_localized_at'];
const SYNC_SELECT='SELECT metadata_at,synopsis_fetched_at,people_names_version,people_localized_at FROM film_sync_state WHERE film_id=?';
function covers(survivor,retired){
 if(retired===null||retired===undefined)return true;
 if(survivor===null||survivor===undefined)return false;
 return survivor>=retired;
}
function newest(left,right){
 if(left===null||left===undefined)return right??null;
 if(right===null||right===undefined)return left;
 return left>=right?left:right;
}
async function reconcile(db,from,to,resolve,at,discarded,meta=null,trace={}){
 const out=[];
 const choice=(kind,allowed=['survivor','retired'])=>{const value=resolve?.[kind];if(value!==undefined&&!allowed.includes(value))throw failed('film_person_invalid');return value;};
 const [fromMeta,toMeta]=meta?[null,null]:await Promise.all([one(db,'SELECT payload_json,content_sha256 FROM film_metadata WHERE film_id=?',[from]),one(db,'SELECT payload_json,content_sha256 FROM film_metadata WHERE film_id=?',[to])]);
 let bodyFromRetired=false;
 if(meta){out.push(...meta.items);discarded.push(...meta.discarded);bodyFromRetired=meta.bodyFromRetired;}
 if(fromMeta){
  if(!toMeta){out.push(['UPDATE film_metadata SET film_id=? WHERE film_id=?',[to,from]]);bodyFromRetired=true;}
  else if(fromMeta.payload_json!==toMeta.payload_json||fromMeta.content_sha256!==toMeta.content_sha256){
   const pick=choice('metadata');
   if(!pick)throw failed('film_person_data_conflict');
   if(pick==='retired'){out.push(['DELETE FROM film_metadata WHERE film_id=?',[to]]);out.push(['UPDATE film_metadata SET film_id=? WHERE film_id=?',[to,from]]);discarded.push('metadata:survivor');bodyFromRetired=true;}
   else discarded.push('metadata:retired');
  }
 }
 const [fromDims,toDims]=await Promise.all([many(db,'SELECT * FROM film_dimension WHERE film_id=?',[from]),many(db,'SELECT * FROM film_dimension WHERE film_id=?',[to])]);
 const held=new Map(toDims.map(row=>[row.dimension,row]));
 const same=(left,right)=>['status','source','source_version','provenance_json','value','authority'].every(key=>(left[key]??null)===(right[key]??null));
 const strong=row=>!!row&&(row.status==='reviewed'||row.authority==='owner');
 const KEY={identity:'identity',metadata:'metadataState',fingerprint:'fingerprint',prediction:'prediction'};
 // ADR 0218 decision 6 / ADR 0214 decisions 9 and 11: a merge with a metadata lock on EITHER side must move or keep it with the release row and the history rows. That path
 // (PV1, AIR-631) does not exist yet, so such a merge refuses before any statement; it never drops, moves or overwrites a lock silently.
 if(!meta&&(fromDims.some(row=>row.dimension==='metadata'&&metadataLocked(row))||toDims.some(row=>row.dimension==='metadata'&&metadataLocked(row))))throw failed('film_person_metadata_locked');
 for(const row of fromDims){
  const other=held.get(row.dimension);
  const move=()=>{out.push(['UPDATE film_dimension SET film_id=? WHERE film_id=? AND dimension=?',[to,from,row.dimension]]);if(row.dimension==='localization')trace.localization=row;};
  if(!other){move();continue;}
  if(same(row,other))continue;
  if(row.dimension==='localization'){
   const pick=choice('localization');
   const conflict=(value,source,provenance,authority,reason)=>out.push(["INSERT INTO localization_conflict (id,entity_kind,entity_id,value,source,provenance_json,authority,reason,at) VALUES (?,'film',?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",['film-merge:'+to+':'+from+':'+reason,to,value??null,source??null,provenance??null,authority??null,reason,at]]);
   if(pick==='retired'){out.push(['DELETE FROM film_dimension WHERE film_id=? AND dimension=?',[to,'localization']]);move();conflict(other.value,other.source,other.provenance_json,other.authority,'merge_kept_retired');discarded.push('localization:survivor');continue;}
   // Without a choice the survivor keeps its own value and the other is recorded as a conflict, unless the retired Film's value is reviewed or owner: then it would be lost and the batch is refused.
   if(pick==='survivor'||(!pick&&!strong(row))){conflict(row.value,row.source,row.provenance_json,row.authority,'merge_kept_survivor');if(pick==='survivor')discarded.push('localization:retired');continue;}
   throw failed('film_person_data_conflict');
  }
  const kind=KEY[row.dimension];
  if(!kind)throw failed('film_person_data_conflict');
  const pick=choice(kind);
  if(!pick)throw failed('film_person_data_conflict');
  if(pick==='retired'){out.push(['DELETE FROM film_dimension WHERE film_id=? AND dimension=?',[to,row.dimension]]);move();discarded.push(row.dimension+':survivor');}
  else discarded.push(row.dimension+':retired');
 }
 const [fromSync,toSync]=await Promise.all([one(db,SYNC_SELECT,[from]),one(db,SYNC_SELECT,[to])]);
 if(fromSync){
  if(!toSync)out.push(['UPDATE film_sync_state SET film_id=? WHERE film_id=?',[to,from]]);
  else if(!SYNC_FIELDS.every(key=>(fromSync[key]??null)===(toSync[key]??null))){
   const covered=!bodyFromRetired&&SYNC_FIELDS.every(key=>covers(toSync[key],fromSync[key]));
   if(!covered){
    const pick=choice('sync',['survivor','retired','newest']);
    if(!pick)throw failed('film_person_data_conflict');
    if(pick==='retired'){out.push(['DELETE FROM film_sync_state WHERE film_id=?',[to]]);out.push(['UPDATE film_sync_state SET film_id=? WHERE film_id=?',[to,from]]);discarded.push('sync:survivor');}
    else if(pick==='newest'){out.push(['UPDATE film_sync_state SET metadata_at=?,synopsis_fetched_at=?,people_names_version=?,people_localized_at=? WHERE film_id=?',[...SYNC_FIELDS.map(key=>newest(toSync[key],fromSync[key])),to]]);discarded.push('sync:merged');}
    else discarded.push('sync:retired');
   }
  }
 }
 return out;
}
