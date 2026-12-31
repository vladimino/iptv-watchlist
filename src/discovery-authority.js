// D1 authority for discovery observations, decisions, admission, the lease and
// the continuation (ADR 0085, ADR 0162). Mode d1 with cutover open is the only
// authority. Held fails closed for readers and writers. A missing binding, a
// missing schema, a contract below version 11, a bad marker, a loading transfer
// or a failed read is refused; none of these serves the R2 ledger. The explicit
// local stand-in (DISCOVERY_DB_OPTIONAL) covers only a domain that is not
// installed at all.
// Nothing here inserts a film or a person, calls TMDB, or starts a chunk.
import {readSchemaFact} from './schema-fact.js';
import {discoveryAdmission,pauseRowWrite,admissionBounds,DISCOVERY_EPG_PRIORITY_POLL_MS} from './domain/epg-priority-pause.js';
import {revokeWriteMatches,originalStillEffective} from './domain/discovery-identity-review.js';
import {planDomainEvidence,domainEvidenceStatements,readWriter,WRITER_ACTIVE_SQL} from './identity-evidence-writer.js';
import {HISTORY_WRITER_CONTROL,historyFence,openFence,readFenceStatus} from './identity-evidence-fence.js';
import {planOwnerEvidence,ownerFenceStatements,OWNER_WRITER} from './discovery-owner-evidence.js';
import {slotEligibility,slotScanConfirmation,decisionAnchor,slotMinutes,revalidationPlan,revalidatedDecision,REVALIDATION_LIMIT as SLOT_REVALIDATION_LIMIT} from './domain/slot-evidence.js';
import {createGateReuse,peekSchemaFact,rememberSchemaFact} from './film-person-authority.js';
import {carryRunSql} from './published-epg.js';
export const planRevalidation=revalidationPlan;
export const REVALIDATION_LIMIT=SLOT_REVALIDATION_LIMIT;
export const decisionAfterRevalidation=revalidatedDecision;
const TABLES=['discovery_authority','discovery_cas','discovery_transfer','discovery_lease','discovery_continuation','discovery_status','discovery_checkpoint','discovery_workflow','discovery_observation','discovery_observation_show','discovery_decision','discovery_decision_history','discovery_admission','discovery_segment','discovery_score','discovery_intent'];
export const DISCOVERY_TABLES=TABLES;
export const DISCOVERY_INVENTORY_SQL="SELECT CASE WHEN name='published_epg_authority' THEN 'col:finalized_run_id' ELSE name END AS name FROM sqlite_master WHERE type='table' AND (name LIKE 'discovery\\_%' ESCAPE '\\' OR (name='published_epg_authority' AND sql LIKE '%finalized_run_id%'))";
const NO_SUCH_TABLE=/no such table/i;
const NO_SUCH_COLUMN=/no such column/i;
const SIBLINGS=TABLES.filter(name=>name!=='discovery_authority'&&name!=='discovery_transfer');
// Sibling LIMIT 1 probes prove the sixteen Discovery tables without scanning sqlite_master. A missing sibling throws `no such table` and inventories.
const MARKER_SQL='SELECT mode, cutover, programme_run_id AS programmeRunId, generation, published_programme_run_id AS publishedProgrammeRunId, (SELECT state FROM discovery_transfer WHERE id=1) AS transferState, (SELECT batches FROM discovery_transfer WHERE id=1) AS transferBatches'+SIBLINGS.map((name,i)=>', (SELECT 1 FROM '+name+' LIMIT 1) AS s'+i).join('')+' FROM discovery_authority WHERE id=1';
const FENCE_SQL='UPDATE discovery_cas SET ok=changes() WHERE id=1';
// AIR-687: recognises (never builds) the generation fence statement of a batch; it is a pattern, not a generation bump.
const GENERATION_FENCE_PATTERN=/^UPDATE discovery_authority SET generation\s*=\s*generation\+1 WHERE id=1 AND mode='d1' AND cutover='open' AND generation=\?/;
// ADR 0142 decision 4: an assigned row (`basis = 'discovery'`, `match_reason` = the observation key) of the published run lives only while the stored
// decision of its observation is `verified` with the TMDB identity of the Film the row names. A decision write that changes that identity (the status
// leaves `verified`, the TMDB id or the Film changes) ends its batch with this statement, so the rows go in the same batch as the decision and a batch
// that fails as a whole removes nothing. Rows of any other EPG run are historical and stay, except as below for an owner write.
const ASSIGNED_ROWS_DELETE="DELETE FROM published_epg_show WHERE programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1) AND basis='discovery' AND match_reason=?";
// ADR 0267: until the pinned run is replayed the readers also serve the previous run's rows, so an owner write deletes there too the rows of its observation that
// name another Film than the decision now verifies; otherwise a rejected or replaced Film would keep showing. One run by its primary-key prefix; no carry run, no row.
const CARRY_COLUMN_SQL="SELECT COUNT(*) AS n FROM pragma_table_info('published_epg_generation') WHERE name='discovery_replayed_at'";
async function carriedRows(db){
 const carry=carryRunSql('(SELECT programme_run_id FROM published_epg_authority WHERE id=1)');
 if(!carry||Number((await one(db,CARRY_COLUMN_SQL))?.n)!==1)return ()=>[];
 return (key,next)=>[["DELETE FROM published_epg_show WHERE programme_run_id="+carry+" AND basis='discovery' AND match_reason=? AND film_id<>?",[key,assignedIdentity(next)===null?'':String(next.filmId??'')]]];
}
function assignedIdentity(decision){
 if(!decision||typeof decision!=='object'||decision.status!=='verified'||decision.tmdbId==null||mediaKind(decision)!=='movie')return null;
 return String(decision.tmdbId)+'|'+String(decision.filmId??'');
}
function assignedRowsDelete(key,previous,next){
 return assignedIdentity(previous)===assignedIdentity(next)&&previous?[]:[[ASSIGNED_ROWS_DELETE,[key]]];
}
// AIR-617 / ADR 0215 Table 3 (E2a, DORMANT): the `discovery_decision` identity evidence writer. A decision write that records a NEW decision (a new decision hash: the condition of
// its history row) appends two statements to its own batch, so the evidence row and the decision commit together or not at all. Only a `verified` decision of a known source
// writes a row; every other status, deferral, policy exclusion, admission and minting claim writes none, and nothing is invented (no alias text, no response, no Film). The row is
// written only while the writer's control row is `pending` or `on` (no row = `off`), so until an owner-approved activation this adds an assertion and writes nothing.
const EVIDENCE_SOURCES=Object.freeze({
 tmdb_detail:Object.freeze({method:'tmdb_detail_check',scope:null}),
 known_epg_alias:Object.freeze({method:'known_alias',scope:'known_epg_alias'}),
 known_alias_year_runtime:Object.freeze({method:'known_alias',scope:'known_alias_year_runtime'}),
});
const EVIDENCE_ASSERT=condition=>'UPDATE discovery_cas SET ok=CASE WHEN '+condition+' THEN 1 ELSE 0 END WHERE id=1';
// Pure. The evidence input of one decision, or null when the decision states no checked identity. The root is the observation key (a re-check of one observation is one root, never
// independent corroboration); the time is the decision's own `checkedAt`, never the write time. An owner decision (`identitySource: 'owner'`), a policy exclusion and a decision without
// `identitySource` give null. A carried `ownerIdentity` / `rejectedTmdbIds` marker (discovery.js `ownerMarkerCarry`) is history, not a discriminator: an automated detail check of another id after an
// owner rejection is an ordinary new check.
export function decisionEvidenceInput(key,decision){
 if(typeof key!=='string'||!key||!decision||typeof decision!=='object'||decision.status!=='verified')return null;
 const source=Object.hasOwn(EVIDENCE_SOURCES,decision.identitySource)?EVIDENCE_SOURCES[decision.identitySource]:null;
 if(!source||decision.tmdbId==null)return null;
 return {subject:{kind:'discovery_observation',value:key},relation:'candidate_for',object:{kind:mediaKind(decision)==='tv'?'tmdb_tv':'tmdb_movie',value:String(decision.tmdbId)},polarity:'asserts',route:'discovery_scan',
  method:source.method,sourceRoot:key,sourceScope:source.scope,observedAt:decision.checkedAt};
}
// Pure. Whether the transition `previous -> next` records a check that was PERFORMED (ADR 0215 decision 5: a row only for a step that checked, never for an inherited verification). A new
// decision hash is necessary but not sufficient: a revalidation that reconfirmed nothing (`revalidatedDecision` with only failed durations), a metadata or deferral rewrite and any write that
// leaves the verified fields alone change `checkedAt` or other fields of an inherited verification without a successful check. A check is performed when the decision becomes verified
// (from any other state), when its source, TMDB id or media kind changes (a known alias confirmed by a detail check, another id), or when the anchor gains a duration (a reconfirmed one).
export function decisionCheckPerformed(previous,next){
 if(!previous||typeof previous!=='object'||previous.status!=='verified')return true;
 if(previous.identitySource!==next?.identitySource||previous.tmdbId==null||String(previous.tmdbId)!==String(next?.tmdbId)||mediaKind(previous)!==mediaKind(next))return true;
 const known=decisionAnchor(previous);
 return decisionAnchor(next).some(duration=>!known.includes(duration));
}
// The statements to place BEFORE the history insert of a batch, in the same batch (see above), or [] for a decision without evidence. A value the ledger model refuses (an id or a time
// outside its shape) is a decision that states no recordable check: no row, the domain step is unchanged. A damaged evidence schema fails the decision write closed.
// The two statements of one row (or the single commit-time guard on a schema without the control tables), or [] when the ledger model refuses the value (no recordable check).
async function decisionEvidenceStatements(env,key,decision,hash,at){
 let plan;
 try{plan=await planDomainEvidence('discovery_decision',decisionEvidenceInput(key,decision));}
 catch(error){
  if(error?.code==='identity_evidence_invalid'||error?.code==='identity_evidence_out_of_slice')return {statements:[],evidenceKey:null,unplannable:true};
  throw failed('discovery_unavailable',error);
 }
 try{
  const statements=await domainEvidenceStatements(env,plan,{requestId:'discovery_decision:'+hash,at,assertSql:EVIDENCE_ASSERT,
   when:{sql:'NOT EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND decision_hash=?)',params:[key,hash]}});
  return {statements,evidenceKey:plan.evidenceKey};
 }catch(error){throw failed('discovery_unavailable',error);}
}
// Options. `check` (optional boolean) is the producer's explicit outcome (a revalidation that reconfirmed a duration, or not) and wins over the transition rule. `unknown` means the stored decision could
// not be read or verified: that is NOT an absent decision, so no check is assumed; while the writer records, the batch fails closed (and the caller replans), while it is off nothing changes. `bind` (the
// document path, whose predecessor is read outside the batch) asserts inside the batch that the stored decision is still the predecessor, again only while the writer records; `previousHash` is its hash.
async function fenceStatus(env){
 try{return await readFenceStatus(env);}catch(error){throw failed('discovery_unavailable',error);}
}
// ADR 0227 section 4: while E2a records, every transfer OPENING carries a single-use `open` witness (the database refuses the opening update without it, so an invocation that predates the fence is refused at its
// opening batch and can never strand a `loading` transfer). A resumed `loading` transfer is not an opening and carries none. `before` goes immediately before the opening update, `after` right after it.
async function openingFence(env,gate){
 if(gate?.transfer==='loading')return {before:[],after:[]};
 const status=await fenceStatus(env);
 if(!status.fence||status.control!=='ready')return {before:[],after:[]};
 return openFence({assertSql:EVIDENCE_ASSERT});
}
async function decisionEvidenceRows(env,key,decision,hash,at,previous,{check,unknown=false,bind=false,previousHash=null}={}){
 if(!decisionEvidenceInput(key,decision))return {statements:[],evidenceKey:null};
 if(unknown){
  // Before the batch opens anything: a recording writer refuses an unknown predecessor outright (nothing is written, the transfer is untouched). The in-batch assertion below still covers a writer
  // that starts recording after this read.
  let state;
  try{state=(await readWriter(env,'discovery_decision')).state;}catch(error){throw failed('discovery_unavailable',error);}
  if(state!=='off')throw failed('discovery_unavailable',new Error('discovery_evidence_predecessor_unknown'));
  const planned=await decisionEvidenceStatements(env,key,decision,hash,at);
  if(planned.unplannable)return {statements:[],evidenceKey:null,unplannable:true};
  const guard=planned.statements;
  return {statements:guard.length===1?guard:guard.length?[[EVIDENCE_ASSERT('NOT '+WRITER_ACTIVE_SQL),['discovery_decision']]]:[],evidenceKey:null};
 }
 if(!(typeof check==='boolean'?check:decisionCheckPerformed(previous,decision)))return {statements:[],evidenceKey:null};
 const built=await decisionEvidenceStatements(env,key,decision,hash,at);
 if(!bind||built.statements.length<2)return built;
 const bound=previousHash==null?['NOT EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=?)',[key]]:['EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND decision_hash=?)',[key,previousHash]];
 return {statements:[...built.statements,[EVIDENCE_ASSERT('NOT '+WRITER_ACTIVE_SQL+' OR '+bound[0]),['discovery_decision',...bound[1]]]],evidenceKey:built.evidenceKey};
}
// ADR 0227: the statements of one decision write around its history insert. `before` goes immediately before the `discovery_decision_history` insert, `after` immediately after it. Before the commit-time
// fence schema (migration 0056) `before` is exactly the evidence statements of ADR 0215 and `after` is empty. With the fence, a single-use witness joins `before` while the writer is `pending` or `on`:
// `evidence` naming the row's key for an eligible check, `exempt/ineligible` for every other decision (it states no checked identity), none for the guard-only unknown-predecessor case (the writer is
// `off` and the commit-time assertion fails the batch if it started recording). `payload` is the exact `payload_json` the history insert binds; `fenceState` an optional memo of readFenceStatus.
async function decisionEvidence(env,key,decision,hash,at,previous,{payload,fenceState=null,historyWriter='resolver_chunk',...options}={}){
 // The witness follows the history writer the batch records: the fence trigger consumes only the witness of that writer's control. Any other writer than the resolver is an owner step that
 // checks no identity (ADR 0227: `exempt/ineligible`). A writer the closed map does not gate, or a checked identity under an owner writer, is a programming error and fails closed, fence or not.
 const control=HISTORY_WRITER_CONTROL[historyWriter];
 const historyWhen={sql:'NOT EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND decision_hash=?)',params:[key,hash]};
 if(historyWriter!=='resolver_chunk'){
  if(control!=='discovery_owner'||decisionEvidenceInput(key,decision))throw failed('discovery_conflict');
  const status=fenceState??await readFenceStatus(env);
  if(!status.fence||status.control!=='ready')return {before:[],after:[]};
  return historyFence({controlWriter:control,historyWriter,key,payload,exempt:true,historyWhen,assertSql:EVIDENCE_ASSERT});
 }
 const rows=await decisionEvidenceRows(env,key,decision,hash,at,previous,options);
 // ADR 0227: an eligible check whose evidence the ledger model cannot plan is NOT an exemption. While the writer records, the batch fails closed (the history trigger finds no witness and this assertion
 // fails first); while it is off, nothing changes.
 const status=fenceState??await readFenceStatus(env);
 if(rows.unplannable)return {before:status.control==='ready'?[[EVIDENCE_ASSERT('NOT '+WRITER_ACTIVE_SQL),['discovery_decision']]]:[],after:[],unplannable:status.control==='ready'};
 if(!status.fence||status.control!=='ready')return {before:rows.statements,after:[]};
 if(rows.statements.length===1)return {before:rows.statements,after:[]};
 const witness=historyFence({controlWriter:'discovery_decision',historyWriter,key,payload,
  ...(rows.statements.length>=2?{evidenceKeys:[rows.evidenceKey]}:{exempt:true}),
  historyWhen,assertSql:EVIDENCE_ASSERT});
 return {before:[...rows.statements,...witness.before],after:witness.after};
}
export const LEASE_TTL_MS=90000;
export const STATEMENT_CAP=40;
export const INDEX_CAP=3000;
const READ_CAP=20000;
export const LEDGER_PAGE=500;
export const BIND_CAP=100;
export const POLICY_EXCLUDE_OVERHEAD=4;
export const POLICY_EXCLUDE_STATEMENTS_PER=3;
export const POLICY_EXCLUDE_CAP=Math.floor((STATEMENT_CAP-POLICY_EXCLUDE_OVERHEAD)/POLICY_EXCLUDE_STATEMENTS_PER);
function policyExcludeStatementCount(n){return POLICY_EXCLUDE_OVERHEAD+POLICY_EXCLUDE_STATEMENTS_PER*n;}
const POLICY_DECISIONS_SQL="SELECT observation_key, status, tmdb_id, film_id, decision_hash, payload_json FROM discovery_decision WHERE media_kind='movie' AND tmdb_id=? ORDER BY observation_key";
const POLICY_FILM_ID=/^tmdb_[1-9]\d{0,11}$/;
function storedOverview(film){
 return typeof film?.overview==='string'&&film.overview?film.overview:(typeof film?.synopsis==='string'?film.synopsis:'');
}
function catalogPolicyKind(film,observation){
 if(!film||typeof film!=='object')return null;
 if(typeof filmAdmissionInput==='function'&&typeof admissionPolicy==='function'){
  const mapped=filmAdmissionInput(film);
  const classify=typeof catalogCleanupPolicy==='function'?catalogCleanupPolicy:admissionPolicy;
  return mapped.movie?classify(mapped.movie,observation||mapped.observation):null;
 }
 if(typeof admissionPolicy==='function')return admissionPolicy({...film,overview:storedOverview(film)},observation);
 const names=[...(film?.genres||[])].map(value=>String(typeof value==='string'?value:(value&&value.name)||'').normalize('NFKC').toLowerCase());
 const ids=new Set([...(film?.genreIds||[])].map(Number).filter(id=>id>0));
 for(const value of film?.genres||[]){const id=typeof value==='number'?value:value&&typeof value==='object'?Number(value.id):NaN;if(id>0)ids.add(id);}
 if(ids.has(99)||names.some(name=>name==='documentary'||name==='документальный'||name==='документальний'))return 'documentary';
 const titles=String([observation?.normalizedTitle,observation?.title,film?.title,film?.original,...(film?.aliases||[])].filter(Boolean).join(' ')).normalize('NFKC').toLowerCase();
 const overview=String(storedOverview(film)).normalize('NFKC').toLowerCase();
 const music=ids.has(10402)||names.some(name=>name==='music'||name==='музыка'||name==='музыкальный'||name==='музика');
 const strong=/\blive at\b|\blive from\b|\bin concert\b|concert film|concert recording|filmed live|live performance|recorded live|performing live|запись концерта|запись выступления|живой концерт|концертн/.test(titles+' '+overview)||/\blive in\b/.test(titles);
 if(music&&strong)return 'concert';
 if(music&&/\blive\b|\bconcert\b|\bконцерт\b/.test(titles))return 'ambiguous';
 return null;
}
function rejectedPolicyDecision(previous,tmdbId){
 const prior=previous&&typeof previous==='object'?previous:{};
 const id=String(tmdbId);
 const priorIds=[...new Set((Array.isArray(prior.rejectedTmdbIds)?prior.rejectedTmdbIds:[]).map(String).filter(value=>value&&value!==id))];
 const rejected=[id,...priorIds].slice(0,8);
 const clears=prior.tmdbId==null?false:String(prior.tmdbId)===id;
 return {
  ...prior,
  status:prior.status==='verified'||typeof prior.status!=='string'||!prior.status?'needs_verification':prior.status,
  tmdbId:clears?null:prior.tmdbId??null,
  filmId:clears?null:prior.filmId??null,
  canonicalIdentity:clears?null:prior.canonicalIdentity??null,
  identitySource:clears?null:prior.identitySource??null,
  terminalReason:null,retryAt:null,rejectedTmdbIds:rejected,
 };
}
const GENERATION_KEY=/^epg\/generations\/([^/]+)\/(discovery-latest|discovered-films)\.json$/;
function generationRequest(key){
 const match=GENERATION_KEY.exec(key);
 return match?match[1]:null;
}

const UNIQUE_TABLES=['discovery_observation_show','discovery_decision_history','published_epg_show','discovery_continuation','discovery_checkpoint','discovery_authority','discovery_admission','discovery_observation','discovery_decision','discovery_workflow','discovery_transfer','discovery_segment','discovery_intent','discovery_status','discovery_lease','discovery_score','discovery_cas'];
function uniqueConstraintCategory(message){
 const text=String(message||'');
 for(const table of UNIQUE_TABLES)if(text.includes(table))return 'unique.'+table;
 return 'unique.other';
}
// A caught storage error is a TEMPORARY outage only when its own text names a transport, timeout or overload failure. An unknown error, a missing table or column,
// a schema, syntax or constraint error is structural and stays a hard refusal. The same function is kept in src/published-epg.js, src/discovery-authority.js and src/film-person-authority.js (tests/mirror-fault-classifier.mjs asserts they agree).
const STRUCTURAL_STORAGE_ERROR=/no such (table|column)|has no column|syntax error|SQLITE_ERROR|SQLITE_CONSTRAINT|constraint failed|datatype mismatch|malformed|no such|not authorized|SQLITE_AUTH|SQLITE_READONLY|SQLITE_CORRUPT/i;
const TRANSIENT_STORAGE_ERROR=/overloaded|timed? ?out|timeout|network connection lost|connection (lost|reset|closed)|temporar|too many requests|try again|SQLITE_BUSY|database is locked|durable object.*(reset|overloaded)|internal error|service unavailable|storage operation exceeded/i;
export function transientStorageCause(cause){
 const text=String(cause?.message??cause??'');
 if(!text||STRUCTURAL_STORAGE_ERROR.test(text))return false;
 return TRANSIENT_STORAGE_ERROR.test(text);
}
function failed(code,cause){
 const error=new Error(code);error.code=code;if(cause){error.cause=cause;if(transientStorageCause(cause))error.temporary=true;}
 const message=String(cause?.message||cause||'');
 if(code==='discovery_conflict'&&/UNIQUE constraint failed/i.test(message)){
  error.failureKind='unique_constraint';
  error.failureConstraint=uniqueConstraintCategory(message);
 }else if(code==='discovery_conflict')error.failureKind='input_invariant';
 else if(code==='discovery_fence')error.failureKind='fence';
 return error;
}
function binding(db){return typeof db?.prepare==='function';}
function database(env){return env&&typeof env.prepare==='function'?env:env?.DB;}
async function one(db,sql,params=[]){
 if(binding(db))return (await db.prepare(sql).bind(...params).first())??null;
 return (await db.get(sql,params))??null;
}
async function many(db,sql,params=[]){
 if(binding(db))return (await db.prepare(sql).bind(...params).all()).results||[];
 return (await db.all(sql,params))||[];
}
// AIR-1005: independent reads of one unit of work in ONE round trip (a D1 batch of SELECTs is one query). `specs` is [[sql, params], ...]; the answer is the rows of each, in order. A missing, failed or malformed
// per-statement answer refuses; it is never an empty list.
async function manyTogether(db,specs){
 if(!binding(db)||typeof db.batch!=='function'){const out=[];for(const [sql,params] of specs)out.push(await many(db,sql,params));return out;}
 const answers=await db.batch(specs.map(([sql,params=[]])=>db.prepare(sql).bind(...params)));
 if(!Array.isArray(answers)||answers.length!==specs.length||answers.some(answer=>!answer||answer.success===false||!Array.isArray(answer.results)))throw failed('discovery_unavailable');
 return answers.map(answer=>answer.results);
}
async function commit(db,statements){
 if(statements.length>STATEMENT_CAP)throw failed('discovery_bounded');
 if(typeof db.batch!=='function')throw failed('discovery_unavailable');
 const prepared=statements.map(([sql,params])=>db.prepare(sql).bind(...params));
 try{await db.batch(prepared);}
 catch(error){
  const message=String(error?.message||error);
  if(/CHECK constraint failed/i.test(message)){
   const refused=failed('discovery_fence',error);
   // AIR-687: the generation this batch's own fence statement expected (its first bound parameter), so a caller can tell a moved counter from a CHECK that failed for another reason.
   const fenced=statements.find(([text])=>typeof text==='string'&&GENERATION_FENCE_PATTERN.test(text));
   if(fenced&&Number.isInteger(fenced[1]?.[0]))refused.fenceGeneration=fenced[1][0];
   throw refused;
  }
  if(/UNIQUE constraint failed/i.test(message))throw failed('discovery_conflict',error);
  throw failed('discovery_unavailable',error);
 }
}
function canonicalJson(value){
 if(Array.isArray(value))return '['+value.map(canonicalJson).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalJson(value[key])).join(',')+'}';
 return JSON.stringify(value??null);
}
export async function decisionHash(value){
 const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonicalJson(value))));
 return [...bytes].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
async function digest(text){
 const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));
 return [...bytes].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
function closed(){return {ready:false,held:false,tables:false,priorityTable:false,mode:'r2',cutover:null,version:null,generation:0,programmeRunId:null,publishedProgrammeRunId:null,transfer:'idle',transferBatches:0};}
// AIR-387. One catalog film by TMDB movie id, for the permanent film page. A bounded read-only lookup: one indexed row
// (media_kind, tmdb_id), no catalog scan, no write. It answers every state of that identity, so the caller can tell a film
// that was never admitted from one that was superseded, and it fails closed like `routeRead`: a held cutover, a catalog or
// decision load in progress, or a mid-read change of the authority throws and is never turned into "absent".
export async function readFilmAdmission(env,tmdbId){
 const id=String(tmdbId);
 if(!/^[1-9]\d{0,11}$/.test(id))throw failed('discovery_conflict');
 env=withReadSchemaScope(env);
 const opened=await readAuthority(env);
 if(!opened.ready)return {handled:false};
 let sealing=false;
 if(opened.transfer==='loading'){
  if(!await loadingIsLedgerSeal(env))throw failed('discovery_incomplete');
  sealing=true;
 }
 // A failed SELECT is wrapped at its own throw site, so its cause (a transport/timeout failure or a structural SQL error) decides whether the failure is temporary.
 let rows;
 try{rows=await many(database(env),"SELECT film_id, payload_json, canonical_identity, tmdb_id, state FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? ORDER BY film_id",[id]);}
 catch(error){throw error?.code?error:failed('discovery_unavailable',error);}
 const closedGate=await readFenceState(env);
 closeReadFence(opened,closedGate,{sealing,generationFence:false});
 const records=[];
 for(const row of rows){
  let film;try{film=JSON.parse(row.payload_json);}catch{throw failed('discovery_unavailable');}
  records.push({filmId:String(row.film_id),state:row.state,canonicalIdentity:row.canonical_identity,tmdbId:String(row.tmdb_id),film});
 }
 return {handled:true,records};
}
// AIR-431. Current admitted films by film id, for the prediction runner. One authority check, then indexed lookups in chunks of
// ADMISSION_IDS_PER_QUERY ids; each statement is atomic, so no generation recheck is needed or wanted: a runner step that needs
// 20 films must not fail because an unrelated Discovery chunk moved the generation between two statements. It fails closed like
// `routeRead` for a held cutover or a catalog/decision load in progress; `{handled:false}` means "not D1 authority" (R2 serves).
export const ADMISSION_IDS_PER_QUERY=80;
// The close of a catalog or by-id read needs only the fields `closeReadFence` compares, so it is one statement (a full
// `readAuthority` is MARKER_SQL with a LIMIT 1 probe per sibling table). After a Finds title-witness UNION ALL (~15k
// `json_valid` rows, ~9.5 s) that sibling pin is refused as `discovery_unavailable` even though the snapshot succeeded.
// Opening `readAuthority` already proved the tables. ADR 0162 still refuses a marker that is not d1/open.
const FENCE_STATE_SQL='SELECT a.mode AS mode, a.cutover AS cutover, a.programme_run_id AS programmeRunId, a.generation AS generation, t.state AS transfer, t.batches AS transferBatches FROM discovery_authority a JOIN discovery_transfer t ON t.id=1 WHERE a.id=1';
async function readFenceState(env){
 let row;
 try{row=await one(database(env),FENCE_STATE_SQL);}
 catch(error){throw failed('discovery_unavailable',error);}
 if(!row||row.mode!=='d1'||row.cutover!=='open'||!['idle','loading','committed'].includes(row.transfer))throw failed('discovery_unavailable');
 return {ready:true,programmeRunId:row.programmeRunId??null,generation:Number(row.generation),transfer:row.transfer,transferBatches:Number(row.transferBatches)};
}
// AIR-746: the stored records of the named current admissions for a caller that holds the Discovery lease (the resolver chunk reads a projection of the catalog and then a few Films in full).
// The statement carries the fence of the writes next to the rows: `lease_ok` is the lease check of `fence()` (the lease row names this lease and has not expired) and `gate_ok` is the gate
// of every admission write (`ADMISSION_FENCE_SQL`: authority `d1`/`open`, the programme of the lease, no catalog load in progress). A lease that was lost is the typed `discovery_lease`, a gate that moved is
// the typed `discovery_fence`, and a Film the caller knows but this read does not return is the caller's `discovery_fence` too, never an absence it may settle. No authority or transfer statement is read apart from that.
// Why that is the whole fence: every writer of `discovery_admission` (`upsertAdmissions`, `replaceCatalog`, `supersedeAdmissions`, `ownerPolicyExclude`) fences on `fence()`, so it must hold
// the one lease row, and a lease id never returns to that row once another holder took it; a chunk whose lease is current at its write has therefore seen no other writer since it took the lease.
// Each row passes the identity check of the whole-catalog read. `readAdmissionsById` above stays the reader for a caller without a lease; it costs about five statements more.
export async function readAdmissionRecords(env,ids,context={}){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 const wanted=[...new Set((ids||[]).map(String).filter(Boolean))];
 const films=new Map();
 const fenceSql=", EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>?) AS lease_ok, EXISTS (SELECT 1 FROM discovery_authority WHERE id=1 AND mode='d1' AND cutover='open'"+ADMISSION_FENCE_SQL+") AS gate_ok";
 for(let at=0;at<wanted.length;at+=ADMISSION_IDS_PER_QUERY){
  const slice=wanted.slice(at,at+ADMISSION_IDS_PER_QUERY);
  const rows=await many(database(env),"SELECT film_id, payload_json, canonical_identity, tmdb_id"+fenceSql+" FROM discovery_admission WHERE state='current' AND film_id IN ("+slice.map(()=>'?').join(',')+')',[lease.id,nowMs(),...slice]);
  for(const row of rows){
   if(!Number(row.lease_ok))throw failed('discovery_lease');
   if(!Number(row.gate_ok))throw failed('discovery_fence');
   let film;try{film=JSON.parse(row.payload_json);}catch{throw failed('discovery_unavailable');}
   row.payload_json=null;
   if(film.canonicalIdentity!==row.canonical_identity||String(film.tmdbId)!==row.tmdb_id)throw failed('discovery_unavailable');
   films.set(String(row.film_id),film);
  }
 }
 return films;
}
export async function readAdmissionsById(env,ids){
 const wanted=[...new Set((ids||[]).map(String).filter(Boolean))];
 const opened=await readAuthority(env);
 if(!opened.ready)return {handled:false};
 let sealing=false;
 if(opened.transfer==='loading'){
  if(!await loadingIsLedgerSeal(env))throw failed('discovery_incomplete');
  sealing=true;
 }
 const films=new Map();
 for(let at=0;at<wanted.length;at+=ADMISSION_IDS_PER_QUERY){
  const slice=wanted.slice(at,at+ADMISSION_IDS_PER_QUERY);
  const rows=await many(database(env),"SELECT film_id, payload_json FROM discovery_admission WHERE state='current' AND film_id IN ("+slice.map(()=>'?').join(',')+')',slice);
  for(const row of rows){
   let film;try{film=JSON.parse(row.payload_json);}catch{throw failed('discovery_unavailable');}
   films.set(String(row.film_id),film);
  }
 }
 // AIR-574: the same bounded close as `routeRead` and `readFilmAdmission`. The slices are separate statements, so a catalog replacement (or an ABA through `loading` back to `committed`, which moves the
 // transfer epoch) or a programme change between them must not return a transient absence as a genuine one: a caller settles an absent film out of the persisted queue. Generation-only progress
 // (continuation, status, Workflow writes, seal batches) is not a fence here, and an ordinary seal stays open.
 const closedGate=await readFenceState(env);
 closeReadFence(opened,closedGate,{sealing,generationFence:false});
 if(sealing&&!await loadingIsLedgerSeal(env))throw failed('discovery_fence');
 return {handled:true,films};
}
export function ownsKey(key){
 return key==='epg/discovery-latest.json'||key==='epg/discovered-films.json'||key==='epg/discovery-resolution.json'||key==='epg/discovery-status.json'||key==='epg/discovery-score-preview.json'||key==='epg/resolver-continuation.json'||key==='epg/resolver-lease.json'||key==='epg/discovery-workflow.json'||GENERATION_KEY.test(key);
}
function mediaKind(film){
 const id=film?.id==null?'':String(film.id),canon=typeof film?.canonicalIdentity==='string'?film.canonicalIdentity:'';
 if(id.startsWith('tmdb_tv')||canon.startsWith('tmdb_tv:')||film?.mediaType==='tv'||film?.kind==='tv')return 'tv';
 return 'movie';
}
export function evidenceKey(item){
 const shows=[...(item?.shows||[])].map(show=>`${show?.channelId||''}:${show?.start}`).sort();
 const durations=[...(item?.durations||[])].filter(value=>typeof value==='number'&&Number.isFinite(value)).sort((a,b)=>a-b);
 return [item?.normalizedTitle||'',item?.year||'',durations.join(','),shows.join(',')].join('|');
}
function leaseOf(env){const lease=env?.discoveryLease;return lease&&typeof lease.id==='string'&&lease.id?lease:null;}
function nowMs(){return Date.now();}

// ADR 0135 (AIR-459): the EPG-priority Discovery pause. INERT: the table `discovery_epg_priority` is optional. With it absent (migration 0022 not applied)
// every statement below is exactly what it was before, so a deploy changes nothing and there is no flag. With it present, a NEW Discovery admission
// (an `acquireLease` with no `role`, or any role but `epg`) and the three writers that move the generation without holding the lease are refused inside
// their own statement. `renewLease` and `role: 'epg'` are never refused. The rules live in `src/domain/epg-priority-pause.js`; the SQL only binds its facts.
const PRIORITY_TABLE='discovery_epg_priority';
// The day decision and the generation fence run INSIDE the statement, on the database clock. The Worker binds `armAt` (today's arming instant) and the two candidate
// dates from `admissionBounds`; the statement owes `today` from `armAt` on and `previous` before it, so a clock that crosses 16:55 between the Worker's read and the write
// is judged at the write. `requested` is the programme id the caller wants to lease for; it is checked against the pointer here, not only in a pre-read: a published day
// admits an id that equals the pointer (or no id), and an override admits only an id the pointer already names.
const PRIORITY_DB_NOW_SQL="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
// ADR 0175: with the certificate column `published_epg_authority.finalized_run_id` present, "published for the day" also needs the run certified complete
// (`finalized_run_id = programme_run_id`). The SQL is built twice, once for each state of that column; `psql(gate)` picks by the introspected gate.
const CERT_CLAUSE=' AND e.finalized_run_id=e.programme_run_id';
function buildPrioritySql(cert){
 const c=cert?CERT_CLAUSE:'';
 const PUBLISHED="EXISTS (SELECT 1 FROM published_epg_authority e, discovery_authority a WHERE e.id=1 AND a.id=1 AND e.madrid_run_key=? AND e.programme_run_id IS NOT NULL AND e.programme_run_id=a.published_programme_run_id AND (? IS NULL OR e.programme_run_id=?)"+c+")";
 const OVERRIDE="(p.override_day_key=? AND EXISTS (SELECT 1 FROM published_epg_authority e WHERE e.id=1 AND e.programme_run_id IS NOT NULL AND e.programme_run_id=?))";
 const DAYSQL="(("+PRIORITY_DB_NOW_SQL+">=? AND ("+PUBLISHED+" OR "+OVERRIDE+")) OR ("+PRIORITY_DB_NOW_SQL+"<? AND ("+PUBLISHED+" OR "+OVERRIDE+")))";
 const ADMIT="EXISTS (SELECT 1 FROM discovery_epg_priority p WHERE p.id=1 AND p.state IN ('clear','paused') AND "+DAYSQL+")";
 const ANY="EXISTS (SELECT 1 FROM published_epg_authority e, discovery_authority a WHERE e.id=1 AND a.id=1 AND e.madrid_run_key=? AND e.programme_run_id IS NOT NULL AND e.programme_run_id=a.published_programme_run_id"+c+")";
 const OWED="CASE WHEN "+PRIORITY_DB_NOW_SQL+">=? THEN ? ELSE ? END";
 const HANDED="CASE WHEN "+PRIORITY_DB_NOW_SQL+">=? THEN "+ANY+" ELSE "+ANY+" END";
 return {
  ADMIT,
  ARM:"UPDATE discovery_epg_priority SET state='paused', owed_day_key="+OWED+", override_day_key=NULL WHERE id=1 AND NOT ("+HANDED+" OR COALESCE(override_day_key="+OWED+",0)) AND NOT (state='paused' AND owed_day_key="+OWED+" AND override_day_key IS NULL)",
  CLEAR:"UPDATE discovery_epg_priority SET state='clear', owed_day_key=NULL, override_day_key=NULL WHERE id=1 AND "+HANDED+" AND (state<>'clear' OR override_day_key IS NOT NULL)",
 };
}
const PRIORITY_SQL={plain:buildPrioritySql(false),cert:buildPrioritySql(true)};
const psql=gate=>gate?.certColumn===true?PRIORITY_SQL.cert:PRIORITY_SQL.plain;
function priorityAdmitParams(bounds,requested){
 const asked=typeof requested==='string'&&requested!==''?requested:null;
 const day=key=>[key,asked,asked,key,asked];
 return [bounds.armAt,...day(bounds.today),bounds.armAt,...day(bounds.previous)];
}
// Admission predicate for a statement. A row that is missing or malformed matches nothing. `holder` is the lease holder's own write (an in-flight chunk finishes).
// ADR 0175: a pause table whose certificate column could not be introspected (`certColumn` null) is unreadable evidence: nothing is admitted.
function priorityGuard(gate,bounds,requested,holder){
 if(!gate?.priorityTable)return ['',[]];
 if(gate.certColumn!==true&&gate.certColumn!==false)return [' AND 0',[]];
 const admit=psql(gate).ADMIT;
 if(holder?.id)return [' AND (EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>?) OR '+admit+')',[holder.id,nowMs(),...priorityAdmitParams(bounds,requested)]];
 return [' AND '+admit,priorityAdmitParams(bounds,requested)];
}
function priorityRowStatements(write,bounds,gate){
 const owed=[bounds.armAt,bounds.today,bounds.previous],handed=[bounds.armAt,bounds.today,bounds.previous];
 if(write?.state==='paused')return [[psql(gate).ARM,[...owed,...handed,...owed,...owed]]];
 if(write?.state==='clear')return [[psql(gate).CLEAR,handed]];
 return [];
}
function priorityError(info){const error=failed('discovery_epg_priority');error.priority=info;return error;}
async function readPriorityFacts(env,nowMs_,context,gate){
 const db=database(env);
 const row=await one(db,'SELECT state, owed_day_key AS owedDayKey, override_day_key AS overrideDayKey FROM discovery_epg_priority WHERE id=1');
 const cert=gate?.certColumn===true;
 const published=await one(db,'SELECT e.madrid_run_key AS publishedDayKey, e.programme_run_id AS publishedProgrammeRunId, a.published_programme_run_id AS handoffProgrammeRunId'+(cert?', e.finalized_run_id AS finalizedRunId':'')+' FROM published_epg_authority e, discovery_authority a WHERE e.id=1 AND a.id=1');
 return {tablePresent:true,certRequired:cert,action:'acquire',role:context.role??null,nowMs:nowMs_,row:row||null,...(published||{}),requestedProgrammeRunId:context.programmeRunId??null};
}
// Who holds what, for the answer only (never for a decision): the kind and the expiry. No Film id, no SQL, no continuation body.
async function readPriorityHold(env,gate,now){
 const db=database(env);
 const lease=await one(db,'SELECT lease_id, expires_at AS expiresAt, holder_kind AS holderKind FROM discovery_lease WHERE id=1');
 const expiresAt=Number(lease?.expiresAt);
 if(lease?.lease_id&&Number.isFinite(expiresAt)&&expiresAt>now)return {ownerKind:lease.holderKind==='epg'?'epg':'discovery',holdExpiresAt:expiresAt};
 return {ownerKind:'none',holdExpiresAt:null};
}
async function priorityBusy(env,gate,decision,now){
 const hold=await readPriorityHold(env,gate,now);
 return {kind:'epg_priority',expiresAt:null,owedDayKey:decision.owedDayKey,nextCatchUpAt:decision.nextCatchUpAt,pollMs:DISCOVERY_EPG_PRIORITY_POLL_MS,...(decision.detail?{detail:decision.detail}:{}),...hold};
}
// A lease-free writer whose batch the pause refused learns why by re-asking the pure contract: a soft, typed refusal (the caller waits);
// anything else stays the ordinary fence failure.
async function throwIfPriorityPaused(env,gate,error,context={}){
 if(!gate?.priorityTable)return;
 let decision;
 try{decision=discoveryAdmission(await readPriorityFacts(env,nowMs(),context,gate));}catch{return;}
 if(decision.reason!=='epg_priority')return;
 throw Object.assign(priorityError(await priorityBusy(env,gate,decision,nowMs())),{cause:error});
}

// AIR-524 (ADR 0164). The soft write gate of the controlled Workflow rollover preflight, read only: the EPG-priority pause, as the writers would
// judge it now. An absent table is verified absence (`present: false`, open). It never writes and never throws a priority refusal; an unreadable
// source answers `unknown`, which the preflight treats as fail-closed.
export async function readDiscoveryGates(env,now=nowMs()){
 const gate=await readAuthority(env);
 const out={programmeRunId:gate.programmeRunId??null,publishedProgrammeRunId:gate.publishedProgrammeRunId??null,priority:{present:gate.priorityTable===true,paused:false,reason:gate.priorityTable?null:'inert',nextCatchUpAt:null}};
 if(gate.priorityTable){
  try{
   const decision=discoveryAdmission(await readPriorityFacts(env,now,{role:null,programmeRunId:gate.publishedProgrammeRunId??null},gate));
   out.priority={present:true,paused:decision.reason==='epg_priority',reason:decision.reason,...(decision.detail?{detail:decision.detail}:{}),nextCatchUpAt:decision.nextCatchUpAt??null,unreadable:decision.admit!==true&&decision.reason!=='epg_priority'};
  }catch{out.priority={present:true,paused:null,reason:'unknown',nextCatchUpAt:null};}
 }
 return out;
}

// AIR-849 (ADR 0248 decision 6, review P1.4): the published-EPG pin an availability correction must re-check at commit: the exact pinned run and generation the
// owner correction's fenced decision was addressed to, read before that batch. Null when the published marker is not `d1`/`open` with a pinned run (or unreadable).
export async function readPublishedPin(env){
 try{
  const row=await one(database(env),"SELECT programme_run_id AS programmeRunId, generation FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'");
  return row&&typeof row.programmeRunId==='string'&&row.programmeRunId.length>0&&Number.isSafeInteger(Number(row.generation))?{programmeRunId:row.programmeRunId,generation:Number(row.generation)}:null;
 }catch{return null;}
}

function ledgerBudgetExpired(options){
 if(Number.isFinite(options?.deadline)&&Date.now()>=options.deadline){const error=new Error('footer_source_timeout');error.code='footer_source_timeout';throw error;}
}
// AIR-968: a read that opens and closes the Discovery authority inventories twice. A local operation scope reuses the positive inventory for that read only. The copy is not written back onto the caller's env, so a later canonical writer still takes a fresh writer gate. Marker and transfer rows stay fresh.
function withReadSchemaScope(env){
 if(!env||env.gateReuse)return env;
 return {...env,gateReuse:createGateReuse()};
}
function rethrowLedgerBudget(error){
 if(error?.code==='footer_source_timeout'||error?.message==='footer_source_timeout')throw error;
}
function namesFromPin(extras){
 const names=[...TABLES];
 if(extras.priorityTable)names.push(PRIORITY_TABLE);
 if(extras.certColumn)names.push('col:finalized_run_id');
 return names;
}
function servePinned(pin,names,numeric){
 if(!pin||pin.mode!=='d1'||pin.cutover!=='open')throw failed('discovery_unavailable');
 if(!pin.transferState||!['idle','loading','committed'].includes(pin.transferState))throw failed('discovery_unavailable');
 const priorityTable=names.includes(PRIORITY_TABLE);
 const certColumn=priorityTable?names.includes('col:finalized_run_id'):false;
 return {ready:true,held:false,tables:true,priorityTable,certColumn,mode:pin.mode,cutover:pin.cutover,version:numeric,generation:Number(pin.generation),programmeRunId:pin.programmeRunId??null,publishedProgrammeRunId:pin.publishedProgrammeRunId??null,transfer:pin.transferState,transferBatches:Number(pin.transferBatches)||0};
}
// AIR-903. Optional extras are one bound pragma_table_info SELECT (missing table/column is COUNT 0, never a sqlite_master scan).
// `-- col:finalized_run_id` keeps the certificate probe interceptable; an unreadable probe still fails the whole gate.
const OPTIONAL_SQL="SELECT (SELECT COUNT(*) FROM pragma_table_info('discovery_epg_priority')) AS priority_cols,(SELECT COUNT(*) FROM pragma_table_info('published_epg_authority') WHERE name='finalized_run_id') AS cert_col -- col:finalized_run_id";
async function readOptionalFacts(db,options){
 ledgerBudgetExpired(options);
 const row=await one(db,OPTIONAL_SQL);
 return {priorityTable:Number(row?.priority_cols)>0,certColumn:Number(row?.cert_col)>0};
}
export async function readAuthority(env,options={}){
 const db=database(env);
 // ADR 0162: a missing binding, a missing schema_contract, a contract below 11 and a database without the tables are refused. Only the explicit local stand-in
 // (DISCOVERY_DB_OPTIONAL set to standin, never set by wrangler.jsonc) serves the R2 objects, and only for a domain that is not installed at all.
 const standin=env?.DISCOVERY_DB_OPTIONAL==='standin';
 if(!db){
  if(standin)return closed();
  throw failed('discovery_unavailable');
 }
 // AIR-968: a complete installed schema and a contract at 11 or later only move FORWARD. Inside an operation-scoped `env.gateReuse` that positive answer is reused for the scope TTL; absent, partial, unknown or failing answers keep nothing. The marker and transfer rows below stay fresh.
 // AIR-903. Producer pins through this function on every Discovery tick. sqlite_master LIKE 'discovery_%' scans the whole catalogue (~1000 rows_read) and fills the 10s window so a Finds GET bound Watchlist pin is refused as watchlist_unavailable. The installed production pin is one bound SELECT (authority PK, transfer fields, LIMIT 1 on each sibling) plus one pragma_table_info extras SELECT and schema_contract. sqlite_master inventories only on `no such table`.
 let names,numeric;
 const reused=peekSchemaFact(env,'discovery_schema');
 if(reused&&reused.installed===true&&Number.isFinite(reused.version)&&reused.version>=11&&Array.isArray(reused.names)){
  names=reused.names;
  numeric=reused.version;
  ledgerBudgetExpired(options);
  let pin;
  try{pin=await one(db,MARKER_SQL);}
  catch(error){rethrowLedgerBudget(error);throw failed('discovery_unavailable',error);}
  ledgerBudgetExpired(options);
  return servePinned(pin,names,numeric);
 }
 try{
  ledgerBudgetExpired(options);
  const pin=await one(db,MARKER_SQL);
  ledgerBudgetExpired(options);
  const extras=await readOptionalFacts(db,options);
  ledgerBudgetExpired(options);
  let version;
  try{version=(await one(db,'SELECT version FROM schema_contract WHERE id=1'))?.version??null;}
  catch(error){rethrowLedgerBudget(error);throw failed('discovery_unavailable',error);}
  numeric=Number(version);
  if(!Number.isFinite(numeric)||numeric<11)throw failed('discovery_unavailable');
  names=namesFromPin(extras);
  rememberSchemaFact(env,'discovery_schema',{installed:true,version:numeric,names:[...names]});
  return servePinned(pin,names,numeric);
 }catch(error){
  rethrowLedgerBudget(error);
  if(error?.code==='discovery_unavailable')throw error;
  if(!NO_SUCH_TABLE.test(String(error?.message||error?.cause?.message||error)))throw failed('discovery_unavailable',error);
 }
 // The tables are inventoried only when a Discovery table is absent, so that no stand-in path below can serve R2 over a partly installed domain, whatever schema_contract says.
 ledgerBudgetExpired(options);
 try{names=(await many(db,DISCOVERY_INVENTORY_SQL)).map(row=>row.name);}
 catch(error){rethrowLedgerBudget(error);throw failed('discovery_unavailable',error);}
 const installed=TABLES.every(name=>names.includes(name));
 if(!installed&&names.some(name=>name.startsWith('discovery_')))throw failed('discovery_unavailable');
 let version;
 ledgerBudgetExpired(options);
 try{version=(await one(db,'SELECT version FROM schema_contract WHERE id=1'))?.version??null;}
 catch(error){
  rethrowLedgerBudget(error);
  if(!installed&&standin&&NO_SUCH_TABLE.test(String(error?.message||error)))return closed();
  throw failed('discovery_unavailable',error);
 }
 numeric=Number(version);
 if(!installed){
  if(!standin)throw failed('discovery_unavailable');
  if(!Number.isFinite(numeric))return {...closed(),version:null};
  // A contract at 11 or later declares the domain installed: none of its tables is a broken install, not an uninstalled domain.
  if(numeric>=11)throw failed('discovery_unavailable');
  return {...closed(),version:numeric};
 }
 if(!Number.isFinite(numeric)||numeric<11)throw failed('discovery_unavailable');
 rememberSchemaFact(env,'discovery_schema',{installed:true,version:numeric,names:[...names]});
 let row,transfer;
 ledgerBudgetExpired(options);
 try{
  row=await one(db,'SELECT mode, cutover, programme_run_id AS programmeRunId, generation, published_programme_run_id AS publishedProgrammeRunId FROM discovery_authority WHERE id=1');
  ledgerBudgetExpired(options);
  transfer=await one(db,'SELECT state, batches FROM discovery_transfer WHERE id=1');
 }catch(error){rethrowLedgerBudget(error);throw failed('discovery_unavailable',error);}
 if(!row||row.mode!=='d1'||row.cutover!=='open')throw failed('discovery_unavailable');
 if(!transfer||!['idle','loading','committed'].includes(transfer.state))throw failed('discovery_unavailable');
 const priorityTable=names.includes(PRIORITY_TABLE);
 const certColumn=priorityTable?names.includes('col:finalized_run_id'):false;
 return {ready:true,held:false,tables:true,priorityTable,certColumn,mode:row.mode,cutover:row.cutover,version:numeric,generation:Number(row.generation),programmeRunId:row.programmeRunId??null,publishedProgrammeRunId:row.publishedProgrammeRunId??null,transfer:transfer.state,transferBatches:Number(transfer.batches)||0};
}

function assertOpen(gate){
 if(!gate.ready)throw failed('discovery_not_authoritative');
 if(gate.transfer==='loading')throw failed('discovery_incomplete');
}

// ADR 0091. A ledger seal that stopped before it finished leaves the transfer `loading`. The seal writes only the active
// ledger (observations and their shows), the transfer row, the lease and the generation; it never writes the catalog, the
// status or the continuation. Those three keys stay readable while the loading transfer is a ledger seal, and the answer
// says so. Every other owned key, every write and every ledger-dependent read stays closed.
const SEAL_SAFE_KEYS=new Set(['epg/discovered-films.json','epg/discovery-status.json','epg/resolver-continuation.json']);
function sealSafeKey(key){return SEAL_SAFE_KEYS.has(key)||(generationRequest(key)!==null&&key.endsWith('discovered-films.json'));}
// Multi-statement ledger/decision/score walks can mix pages if a writer lands between them. Those keys keep the global
// authority generation fence. Single-statement catalog and payload reads are one SQLite snapshot: continuation, status and
// Workflow writes still bump `discovery_authority.generation` but do not tear those rows, so fencing them on generation
// turns a live Discovery Workflow into a user-facing 502. Catalog replacement does bump `discovery_transfer.batches`
// (loading and committed), so snapshot reads compare that epoch and refuse an ABA empty catalog. Held cutover, a
// loading transfer that is not a ledger seal, a programme-run change and a lost D1 authority still fail closed.
function generationFencedKey(key){
 if(key==='epg/discovery-resolution.json'||key==='epg/discovery-latest.json'||key==='epg/discovery-score-preview.json')return true;
 const requested=generationRequest(key);
 return !!(requested&&key.endsWith('discovery-latest.json'));
}
function closeReadFence(opened,closed,{sealing=false,generationFence=true}={}){
 const epochMoved=closed.transferBatches!==opened.transferBatches;
 if(sealing){
  if(!closed.ready||closed.programmeRunId!==opened.programmeRunId||closed.transfer!=='loading'||epochMoved)throw failed('discovery_fence');
  return;
 }
 if(!closed.ready||closed.programmeRunId!==opened.programmeRunId||closed.transfer==='loading'||epochMoved)throw failed('discovery_fence');
 if(generationFence&&closed.generation!==opened.generation)throw failed('discovery_fence');
}
// `loading` is a ledger seal, and not a catalog, decision or segment load in progress, only when the ledger is mid-handoff
// (retiring rows, or a transfer for another programme) and no admission is pending.
export async function loadingIsLedgerSeal(env){
 if(!await ledgerSealLoading(env))return false;
 const pending=await one(database(env),"SELECT 1 AS n FROM discovery_admission WHERE state='pending' LIMIT 1");
 return !pending;
}
// `options.project` (AIR-519, catalog only) maps each admitted film after its identity is checked, so a reader that needs a few fields never holds
// every payload whole; a projection that answers `undefined` leaves that film out (AIR-586); without it the catalog is the stored payloads, as before.
export async function routeRead(env,key,options=null){
 if(!ownsKey(key))return {handled:false};
 env=withReadSchemaScope(env);
 const opened=await readAuthority(env);
 if(!opened.ready)return {handled:false};
 let sealing=false;
 if(opened.transfer==='loading'){
  if(!sealSafeKey(key)||!await loadingIsLedgerSeal(env))throw failed('discovery_incomplete');
  sealing=true;
 }
 const requested=generationRequest(key);
 if(sealing&&requested&&requested!==opened.programmeRunId)return {handled:true,value:null,transfer:'loading'};
 const value=await readKey(env,key,opened,options);
 const closedGate=await readFenceState(env);
 // A seal moves the generation with every batch; that does not touch these keys, so a sealing read is stable while the
 // authority, the programme and the loading state hold, and a finished or restarted seal fails the read.
 if(sealing){
  closeReadFence(opened,closedGate,{sealing:true});
  if(!await loadingIsLedgerSeal(env))throw failed('discovery_fence');
  return {handled:true,value,transfer:'loading'};
 }
 closeReadFence(opened,closedGate,{generationFence:generationFencedKey(key)});
 return {handled:true,value};
}
async function readKey(env,key,gate,options=null){
 const requested=generationRequest(key);
 if(requested&&requested!==gate.programmeRunId)return null;
 if(key==='epg/discovery-resolution.json')return readDecisions(env,gate);
 if(key==='epg/discovered-films.json'||requested&&key.endsWith('discovered-films.json'))return readCatalog(env,gate,options);
 if(key==='epg/discovery-latest.json'||requested&&key.endsWith('discovery-latest.json'))return readLedger(env,gate,options);
 if(key==='epg/discovery-status.json')return readPayload(env,'discovery_status');
 if(key==='epg/discovery-score-preview.json')return readScores(env,gate);
 if(key==='epg/resolver-continuation.json')return (await readContinuation(env)).record;
 if(key==='epg/resolver-lease.json')return readLeaseValue(env,gate);
 if(key==='epg/discovery-workflow.json')return (await readWorkflow(env)).record;
 return null;
}
export async function routeWrite(env,key,value,context={}){
 if(!ownsKey(key))return {handled:false};
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false};
 if(key==='epg/resolver-lease.json')throw failed('discovery_fence');
 if(gate.transfer==='loading')throw failed('discovery_incomplete');
 const requested=generationRequest(key);
 if(requested&&key.endsWith('discovery-latest.json')){
  const run=typeof value?.programmeRunId==='string'?value.programmeRunId:null;
  if(!run||run!==requested)throw failed('discovery_fence');
  if(gate.programmeRunId&&run!==gate.programmeRunId&&context.handoff!==true)throw failed('discovery_fence');
 }else if(requested&&gate.programmeRunId&&requested!==gate.programmeRunId)throw failed('discovery_fence');
 if(key==='epg/discovery-resolution.json')await writeDecisions(env,value,gate,context);
 else if(key==='epg/discovered-films.json'||requested&&key.endsWith('discovered-films.json'))await replaceCatalog(env,value,context);
 else if(key==='epg/discovery-latest.json'||requested&&key.endsWith('discovery-latest.json'))await replaceLedger(env,value,context);
 else if(key==='epg/discovery-status.json')await writeStatus(env,value,gate,context);
 else if(key==='epg/discovery-score-preview.json')await writeScores(env,value,gate,context);
 else if(key==='epg/resolver-continuation.json')await writeContinuation(env,value,undefined,context);
 else if(key==='epg/discovery-workflow.json')await writeWorkflow(env,value,undefined);
 else throw failed('discovery_fence');
 return {handled:true};
}

function fence(gate,lease,extraSql='',extraParams=[]){
 return ['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>?)'+extraSql,[gate.generation,lease.id,nowMs(),...extraParams]];
}
// ADR 0330: independent writes that share one fenced batch. A unit is {guardSql, guardParams, statements}: `guardSql` is the unit's own condition (' AND ...') and
// `statements` its writes. A batch of one is the single write's own statement list (the condition is part of the generation fence); a batch of several moves the
// generation once and asserts each condition in front of its writes. A refused batch writes nothing, so its caller resends the units one by one.
const PROGRAMME_GUARD=' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1)';
const assertUnit=condition=>'UPDATE discovery_cas SET ok=CASE WHEN 1=1'+condition+' THEN 1 ELSE 0 END WHERE id=1';
function commitUnits(db,gate,lease,units){
 if(units.length===1)return commit(db,[fence(gate,lease,PROGRAMME_GUARD+units[0].guardSql,units[0].guardParams),[FENCE_SQL,[]],...units[0].statements]);
 return commit(db,[fence(gate,lease,PROGRAMME_GUARD),[FENCE_SQL,[]],...units.flatMap(unit=>[[assertUnit(unit.guardSql),unit.guardParams],...unit.statements])]);
}
// Greedy packing under STATEMENT_CAP; a unit that does not fit a shared batch goes alone and `commit` judges it.
function packUnits(units){
 const chunks=[];let size=STATEMENT_CAP;
 for(const unit of units){
  if(size+unit.statements.length+1>STATEMENT_CAP){chunks.push([]);size=2;}
  chunks[chunks.length-1].push(unit);
  size+=unit.statements.length+1;
 }
 return chunks;
}

async function writeDecisions(env,map,gate,context){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 if(!map||typeof map!=='object'||Array.isArray(map))throw failed('discovery_conflict');
 const db=database(env);
 const entries=Object.entries(map).filter(([key])=>key!=='__canonicalizedAt');
 if(entries.length>READ_CAP)throw failed('discovery_bounded');
 if(!entries.length)return;
 const prepared=[];
 const fenceState=await fenceStatus(env);
 for(const [key,decision] of entries){
  if(!decision||typeof decision!=='object'||Array.isArray(decision))throw failed('discovery_conflict');
  const hash=await decisionHash(decision);
  const kind=mediaKind(decision);
  // The predecessor of the evidence rule: absent (no stored row) and unknown (the read failed, or the payload does not parse or match its hash) are different things.
  let previous=null,previousHash=null,unknown=false;
  try{
   const stored=await one(db,'SELECT payload_json, decision_hash FROM discovery_decision WHERE observation_key=?',[key]);
   if(stored){previous=JSON.parse(stored.payload_json);previousHash=stored.decision_hash;if(!previous||typeof previous!=='object'||Array.isArray(previous)||await decisionHash(previous)!==previousHash)throw new Error('predecessor_unverified');}
  }catch{previous=null;previousHash=null;unknown=true;}
  const payload=JSON.stringify(decision);
  const evidence=await decisionEvidence(env,key,decision,hash,new Date().toISOString(),previous,{unknown,bind:true,previousHash,payload,fenceState});
  // Known before anything opens: an unplannable eligible check cannot be recorded while the writer records, so the load is refused whole BEFORE the transfer opens (the in-batch assertion still covers a flip).
  if(evidence.unplannable){
   let recording;try{recording=(await readWriter(env,'discovery_decision')).state!=='off';}catch(error){throw failed('discovery_unavailable',error);}
   if(recording)throw failed('discovery_unavailable',new Error('discovery_evidence_unplannable'));
  }
  const observation=await one(db,'SELECT evidence_key FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\' AND observation_key=?',[key]);
  if(!observation)throw failed('discovery_fence');
  if(decision.evidenceKey!=null&&observation.evidence_key!=null&&observation.evidence_key!==decision.evidenceKey)throw failed('discovery_fence');
  prepared.push({key,decision,hash,kind,previous,evidence,payload});
 }
 if(gate.transfer==='loading')throw failed('discovery_incomplete');
 const opening=await openingFence(env,gate);
 // The opening epoch comes from the fenced opening itself: the fence statement binds `gate.generation`, so the transfer is exactly as read and the update writes `batches + 1`.
 const loadBatches=gate.transferBatches+1;
 await commit(db,[
  fence(gate,lease,' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1)'),
  [FENCE_SQL,[]],
  ...opening.before,
  ['UPDATE discovery_transfer SET state=\'loading\', batches=batches+1 WHERE id=1',[]],
  ...opening.after,
 ]);
 let pending=[];
 const flush=async()=>{
  if(!pending.length)return;
  const current=await readAuthority(env);
  if(!current.ready||current.transfer!=='loading')throw failed('discovery_incomplete');
  await commit(db,[...loadingFence(current.generation,lease),...pending]);
  pending=[];
 };
 try{
  for(const row of prepared){
   const addition=[
    ...row.evidence.before,
    ['INSERT INTO discovery_decision_history (observation_key, revision, generation, written_at, writer, payload_json) SELECT ?, COALESCE((SELECT MAX(revision)+1 FROM discovery_decision_history WHERE observation_key=?),1), ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND decision_hash=?)',[row.key,row.key,gate.generation,new Date().toISOString(),'resolver_chunk',row.payload,row.key,row.hash]],
    ...row.evidence.after,
    ['INSERT INTO discovery_decision (observation_key, programme_run_id, generation, status, attempts, evidence_key, terminal_reason, retry_at, tmdb_id, media_kind, film_id, decision_hash, payload_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(observation_key) DO UPDATE SET programme_run_id=excluded.programme_run_id, generation=excluded.generation, status=excluded.status, attempts=excluded.attempts, evidence_key=excluded.evidence_key, terminal_reason=excluded.terminal_reason, retry_at=excluded.retry_at, tmdb_id=excluded.tmdb_id, media_kind=excluded.media_kind, film_id=excluded.film_id, decision_hash=excluded.decision_hash, payload_json=excluded.payload_json',[row.key,gate.programmeRunId,gate.generation+1,row.decision.status??null,Number.isInteger(row.decision.attempts)?row.decision.attempts:null,row.decision.evidenceKey??null,row.decision.terminalReason??null,row.decision.retryAt??null,row.decision.tmdbId==null?null:String(row.decision.tmdbId),row.decision.tmdbId==null?null:row.kind,row.decision.filmId??null,row.hash,JSON.stringify(row.decision)]],
    ...assignedRowsDelete(row.key,row.previous,row.decision),
   ];
   if(pending.length+addition.length+2>STATEMENT_CAP)await flush();
   pending.push(...addition);
  }
  await flush();
  const end=await readAuthority(env);
  await commit(db,[
   ...loadingFence(end.generation,lease),
   ['UPDATE discovery_transfer SET state=\'committed\', batches=batches+1 WHERE id=1',[]],
  ]);
 }catch(error){
  await releaseRefusedLoad(env,db,lease,loadBatches,error);
  throw error.code?error:failed('discovery_unavailable',error);
 }
}
// ADR 0227 section 4: a data batch the commit-time fence refused must not leave the transfer `loading` for an owner recovery. Only a DEFINITE refusal releases it: the database aborted the batch with
// the fence's own error, so that batch changed nothing (an unknown outcome, such as a lost response, is never released). Every committed earlier batch holds whole decisions (decision, history and
// evidence rows together) and a decision is independent of the others, so the decisions table is consistent. The release is pinned to THIS load: the same lease and generation fence and the `batches`
// value this load opened, so another load or a late completion cannot be released by it. An invocation that predates this code never reaches here; see the evidence file for that case.
async function releaseRefusedLoad(env,db,lease,loadBatches,error){
 const text=String(error?.message||'')+' '+String(error?.cause?.message||'')+' '+String(error?.cause?.cause?.message||'');
 if(!/identity_evidence_commit_witness_missing|discovery_cas|CHECK constraint failed/.test(text)||!Number.isInteger(loadBatches))return;
 try{
  const current=await readAuthority(env);
  if(!current.ready||current.transfer!=='loading'||current.transferBatches!==loadBatches)return;
  await commit(db,[...loadingFence(current.generation,lease),['UPDATE discovery_transfer SET state=\'idle\', batches=batches+1 WHERE id=1 AND state=\'loading\' AND batches=?',[loadBatches]]]);
 }catch{/* the existing stalled-transfer behaviour applies */}
}
// AIR-386: the whole decisions document is read in keyset pages, never as one unbounded SELECT. A page is DECISION_PAGE rows, so one
// query result and one array stay small however many decisions exist; the Map that old readers still need is the only whole copy,
// and it is bounded by an explicit budget (payload bytes are one component of the heap: the parsed Map costs a small multiple of them, so the byte budget is deliberately well below the Worker's 128 MiB) (rows and UTF-8 payload bytes) instead of the 20000-row READ_CAP that stopped the D1 projector
// once the table reached 20001 rows. Over the budget the read fails closed as `discovery_bounded`; nothing is truncated.
// Consistency: the pages are separate statements, but every decision writer moves the authority generation in the same batch, and
// routeRead compares the generation before and after the read (`discovery_fence` on a change), so a read that raced a writer is
// refused whole and never returns missing, duplicated or mixed pages. Every row is still verified against its decision_hash.
export const DECISION_PAGE=1000;
export const DECISION_READ_ROWS=100000;
export const DECISION_READ_BYTES=16*1024*1024;
const utf8=new TextEncoder();
async function readDecisions(env){
 const db=database(env);
 const map={};
 let after=null,total=0,bytes=0;
 for(;;){
  const rows=after===null
   ?await many(db,'SELECT observation_key, payload_json, decision_hash FROM discovery_decision ORDER BY observation_key LIMIT ?',[DECISION_PAGE])
   :await many(db,'SELECT observation_key, payload_json, decision_hash FROM discovery_decision WHERE observation_key>? ORDER BY observation_key LIMIT ?',[after,DECISION_PAGE]);
  for(const row of rows){
   total++;
   bytes+=utf8.encode(String(row.payload_json??'')).length;
   if(total>DECISION_READ_ROWS||bytes>DECISION_READ_BYTES)throw failed('discovery_bounded');
   let parsed;try{parsed=JSON.parse(row.payload_json);}catch{throw failed('discovery_unavailable');}
   if(await decisionHash(parsed)!==row.decision_hash)throw failed('discovery_unavailable');
   map[row.observation_key]=parsed;
  }
  if(rows.length<DECISION_PAGE)return map;
  after=rows[rows.length-1].observation_key;
 }
}
async function readPayload(env,table){
 const row=await one(database(env),`SELECT payload_json FROM ${table} WHERE id=1`);
 if(!row?.payload_json)return null;
 try{return JSON.parse(row.payload_json);}catch{throw failed('discovery_unavailable');}
}
async function writeStatus(env,value,gate,context){
 const lease=context.lease||leaseOf(env);
 if(!lease||!value||typeof value!=='object')throw failed('discovery_lease');
 const current=await readAuthority(env);
 assertOpen(current);
 const text=JSON.stringify(value);
 if(text.length>200000)throw failed('discovery_bounded');
 const db=database(env);
 await commit(db,[
  fence(current,lease,' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1)'),
  [FENCE_SQL,[]],
  ['UPDATE discovery_status SET programme_run_id=?, generation=?, retry_at=?, payload_json=? WHERE id=1',[value.programmeRunId??current.programmeRunId,current.generation+1,typeof value.retryAt==='string'?value.retryAt:null,text]],
  ['UPDATE discovery_checkpoint SET programme_run_id=?, generation=?, hop_id=?, payload_json=? WHERE id=1',[value.programmeRunId??current.programmeRunId,current.generation+1,value.hopId??null,text]],
 ]);
}
async function readScores(env,gate){
 const rows=await many(database(env),'SELECT payload_json FROM discovery_score WHERE programme_run_id IS ? ORDER BY observation_key',[gate.programmeRunId]);
 const items={};
 for(const row of rows){const parsed=JSON.parse(row.payload_json);if(parsed?.observationKey)items[parsed.observationKey]=parsed;}
 return {schemaVersion:1,mode:'on',programmeRunId:gate.programmeRunId,items};
}
// The table is the last-chunk preview of the current programme. PK is observation_key, so a
// previous run's leftover row collides on the same key if we only DELETE the current run.
async function writeScores(env,value,gate,context){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 const items=value?.items&&typeof value.items==='object'?Object.values(value.items):[];
 if(items.length>64)throw failed('discovery_bounded');
 const current=await readAuthority(env);
 assertOpen(current);
 const db=database(env);
 const inserts=[];
 for(const item of items){
  if(!item?.observationKey)continue;
  inserts.push(['INSERT INTO discovery_score (observation_key, programme_run_id, generation, outcome, reason, payload_json) VALUES (?,?,?,?,?,?)',[item.observationKey,current.programmeRunId,current.generation+1,item.outcome??null,item.reason??null,JSON.stringify(item)]]);
 }
 const opening=[
  fence(current,lease,' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1)'),
  [FENCE_SQL,[]],
  ['DELETE FROM discovery_score',[]],
 ];
 if(opening.length+inserts.length<=STATEMENT_CAP){await commit(db,[...opening,...inserts]);return;}
 const openingWitness=await openingFence(env,current);
 await commit(db,[...opening,...openingWitness.before,['UPDATE discovery_transfer SET state=\'loading\', batches=batches+1 WHERE id=1',[]],...openingWitness.after]);
 let pending=[];
 const flush=async()=>{
  if(!pending.length)return;
  const opened=await readAuthority(env);
  if(!opened.ready||opened.transfer!=='loading')throw failed('discovery_incomplete');
  await commit(db,[...loadingFence(opened.generation,lease),...pending]);
  pending=[];
 };
 try{
  for(const statement of inserts){
   if(pending.length+3>STATEMENT_CAP)await flush();
   pending.push(statement);
  }
  await flush();
  const end=await readAuthority(env);
  await commit(db,[...loadingFence(end.generation,lease),['UPDATE discovery_transfer SET state=\'committed\', batches=batches+1 WHERE id=1',[]]]);
 }catch(error){throw error.code?error:failed('discovery_unavailable',error);}
}

function showsOf(item){
 // Every show is stored. A long list spans statement batches; it is not trimmed,
 // because the evidence key is the full list. The observation index has its own
 // smaller bound and does not remove these rows.
 const shows=Array.isArray(item?.shows)?item.shows:[];
 return shows.map((show,ordinal)=>({ordinal,channelId:show?.channelId??null,channel:show?.channel??null,start:Number.isFinite(Number(show?.start))?Number(show.start):null,end:Number.isFinite(Number(show?.end))?Number(show.end):null}));
}
function validateItems(items){
 if(!Array.isArray(items))throw failed('discovery_conflict');
 const seen=new Set();
 for(const item of items){
  if(!item||typeof item.key!=='string'||!item.key||item.key.length>200||/[\u0000-\u001f]/.test(item.key)||seen.has(item.key))throw failed('discovery_conflict');
  seen.add(item.key);
  showsOf(item);
 }
}
function itemStatements(item,run){
 const shows=showsOf(item);
 const payload={...item};delete payload.shows;
 const statements=[['INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, last_airing, confirmed_tmdb_id, payload_json) VALUES (\'active\',?,\'active\',?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_key, observation_key) DO UPDATE SET residence=\'active\', programme_run_id=excluded.programme_run_id, normalized_title=excluded.normalized_title, title=excluded.title, year=excluded.year, evidence_key=excluded.evidence_key, seen_in_latest=excluded.seen_in_latest, last_seen_at=excluded.last_seen_at, last_airing=excluded.last_airing, confirmed_tmdb_id=excluded.confirmed_tmdb_id, payload_json=excluded.payload_json',[item.key,run,item.normalizedTitle??null,item.title??null,Number.isInteger(item.year)?item.year:null,evidenceKey(item),item.seenInLatestSnapshot===true?1:item.seenInLatestSnapshot===false?0:null,item.lastSeenAt??null,Number.isFinite(Number(item.lastAiring))?Number(item.lastAiring):null,item.confirmedTmdbId==null?null:String(item.confirmedTmdbId),JSON.stringify(payload)]],['DELETE FROM discovery_observation_show WHERE source_key=\'active\' AND observation_key=?',[item.key]]];
 for(const show of shows)statements.push(['INSERT INTO discovery_observation_show (source_key, observation_key, ordinal, channel_id, channel, start_ms, end_ms) VALUES (\'active\',?,?,?,?,?,?)',[item.key,show.ordinal,show.channelId,show.channel,show.start,show.end]]);
 return statements;
}
const OBSERVATION_INSERT='INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, last_airing, confirmed_tmdb_id, payload_json) VALUES ';
const OBSERVATION_ROW='(\'active\',?,\'active\',?,?,?,?,?,?,?,?,?,?)';
const OBSERVATION_ROW_BINDS=11;
const OBSERVATION_CONFLICT=' ON CONFLICT(source_key, observation_key) DO UPDATE SET residence=\'active\', programme_run_id=excluded.programme_run_id, normalized_title=excluded.normalized_title, title=excluded.title, year=excluded.year, evidence_key=excluded.evidence_key, seen_in_latest=excluded.seen_in_latest, last_seen_at=excluded.last_seen_at, last_airing=excluded.last_airing, confirmed_tmdb_id=excluded.confirmed_tmdb_id, payload_json=excluded.payload_json';
function observationUpsert(item,run){
 const shows=showsOf(item);
 const payload={...item};delete payload.shows;
 const values=[item.key,run,item.normalizedTitle??null,item.title??null,Number.isInteger(item.year)?item.year:null,evidenceKey(item),item.seenInLatestSnapshot===true?1:item.seenInLatestSnapshot===false?0:null,item.lastSeenAt??null,Number.isFinite(Number(item.lastAiring))?Number(item.lastAiring):null,item.confirmedTmdbId==null?null:String(item.confirmedTmdbId),JSON.stringify(payload)];
 const upsert=[OBSERVATION_INSERT+OBSERVATION_ROW+OBSERVATION_CONFLICT,values];
 return {upsert,values,shows:shows.map(show=>[item.key,show.ordinal,show.channelId,show.channel,show.start,show.end])};
}
function loadingFence(generation,lease){
 return [
  ['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>?) AND EXISTS (SELECT 1 FROM discovery_transfer WHERE id=1 AND state=\'loading\')',[generation,lease.id,nowMs()]],
  [FENCE_SQL,[]],
 ];
}
async function beginLedgerSeal(env,run,lease){
  if(!lease)throw failed('discovery_lease');
  const gate=await readAuthority(env);
  const db=database(env);
  if(gate.transfer==='loading'){
   const holder=await one(db,'SELECT lease_id FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>?',[lease.id,nowMs()]);
   if(!holder)throw failed('discovery_incomplete');
  }else assertOpen(gate);
  const sealOpening=await openingFence(env,gate);
  await commit(db,[
   ['UPDATE discovery_lease SET expires_at=?, programme_run_id=COALESCE(programme_run_id,?) WHERE id=1 AND lease_id=? AND expires_at>?',[nowMs()+LEASE_TTL_MS,gate.programmeRunId,lease.id,nowMs()]],
   ['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND changes()=1',[gate.generation]],
   [FENCE_SQL,[]],
   ...sealOpening.before,
   ['UPDATE discovery_transfer SET state=\'loading\', programme_run_id=?, batches=batches+1 WHERE id=1',[run]],
   ...sealOpening.after,
   ['UPDATE discovery_observation SET residence=\'retiring\' WHERE source_key=\'active\' AND residence=\'active\'',[]],
  ]);
  let pending=[];
  const flush=async()=>{
   if(!pending.length)return;
   const current=await readAuthority(env);
   if(current.transfer!=='loading')throw failed('discovery_incomplete');
   await commit(db,[...loadingFence(current.generation,lease),...pending]);
   pending=[];
  };
  return {
   async push(item){
    for(const statement of itemStatements(item,run)){
     if(pending.length+3>STATEMENT_CAP)await flush();
     pending.push(statement);
    }
   },
   async finish(){
    await flush();
    const end=await readAuthority(env);
    await commit(db,[
     ...loadingFence(end.generation,lease),
     ['UPDATE discovery_observation_show SET source_key=\'archive:\'||(SELECT programme_run_id||\':\'||(SELECT generation FROM discovery_authority WHERE id=1)||\':\'||observation_key FROM discovery_observation o WHERE o.source_key=\'active\' AND o.residence=\'retiring\' AND o.observation_key=discovery_observation_show.observation_key) WHERE source_key=\'active\' AND observation_key IN (SELECT observation_key FROM discovery_observation WHERE source_key=\'active\' AND residence=\'retiring\')',[]],
     ['UPDATE discovery_observation SET residence=\'archive\', source_key=\'archive:\'||programme_run_id||\':\'||(SELECT generation FROM discovery_authority WHERE id=1)||\':\'||observation_key WHERE source_key=\'active\' AND residence=\'retiring\'',[]],
     ['UPDATE discovery_lease SET programme_run_id=? WHERE id=1 AND lease_id=?',[run,lease.id]],
     ['UPDATE discovery_authority SET programme_run_id=?, published_programme_run_id=? WHERE id=1',[run,run]],
     ['UPDATE discovery_transfer SET state=\'committed\', programme_run_id=?, batches=batches+1 WHERE id=1',[run]],
    ]);
   },
  };
}
export async function replaceLedger(env,document,context={}){
 const lease=context.lease||leaseOf(env);
 if(!document||typeof document!=='object'||!Array.isArray(document.items))throw failed('discovery_conflict');
 const run=typeof document.programmeRunId==='string'?document.programmeRunId:null;
 if(!run)throw failed('discovery_fence');
 validateItems(document.items);
 const seal=await beginLedgerSeal(env,run,lease);
 try{
  for(const item of document.items)await seal.push(item);
  await seal.finish();
 }catch(error){throw error.code?error:failed('discovery_unavailable',error);}
 return {handled:true,items:document.items.length};
}
// One item at a time. The caller is the publish handoff: it already holds the lease, and the
// programme moves only inside the seal. A killed seal stays `loading` and is not
// served. The same live lease may retry it. Once that lease expires or is
// released, the next handoff takes a new lease and replays the seal when the
// in-progress programme differs from the published programme, or retiring rows
// are present. Partial rows stay unserved until that replay commits. The
// interrupted lease cannot commit after the takeover. A catalog, decision or
// segment load is not taken over.
export async function ingestLedger(env,spec){
 if(!spec||spec.handoff!==true)throw failed('discovery_fence');
 const run=typeof spec.programmeRunId==='string'?spec.programmeRunId:null;
 if(!run||!spec.items||typeof spec.items[Symbol.asyncIterator]!=='function')throw failed('discovery_fence');
 const lease=spec.lease||leaseOf(env);
 const seal=await beginLedgerSeal(env,run,lease);
 const seen=new Set();
 let count=0;
 try{
  for await(const item of spec.items){
   if(!item||typeof item.key!=='string'||!item.key||item.key.length>200||/[\u0000-\u001f]/.test(item.key)||seen.has(item.key))throw failed('discovery_conflict');
   seen.add(item.key);
   showsOf(item);
   await seal.push(item);
   count++;
  }
  await seal.finish();
 }catch(error){throw error.code?error:failed('discovery_unavailable',error);}
 return {handled:true,items:count};
}
async function ledgerArchive(env,options={}){
 ledgerBudgetExpired(options);
 const archive=await one(database(env),'SELECT COUNT(*) AS n FROM discovery_observation WHERE residence=\'archive\' AND observation_key NOT IN (SELECT observation_key FROM discovery_observation WHERE residence=\'active\')');
 ledgerBudgetExpired(options);
 const unreferenced=await one(database(env),'SELECT COUNT(*) AS n FROM discovery_observation WHERE residence=\'unreferenced\'');
 ledgerBudgetExpired(options);
 const segments=await one(database(env),'SELECT COUNT(*) AS n FROM discovery_segment WHERE residence=\'archive\'');
 // These are D1 rows only. The immutable archive lives in R2 segments and may never have been imported, so a zero here is not an
 // empty archive: the counts are named for what they are and never stand for the archive as a whole.
 return {source:'d1',d1:{archiveOnlyRows:Number(archive?.n||0),unreferencedRows:Number(unreferenced?.n||0),segmentRows:Number(segments?.n||0)}};
}
// D1 does not store the ledger mode of a generation. The rows of the active ledger are the same whether the generation was written
// `full`, `frozen` or `bounded`, so every D1 read of the ledger answers `unknown`; a reader that needs the mode proves it from the
// generation document (see `sealSource`).
const LEDGER_MODE_UNPROVEN='unknown';
// The completed seal of a generation: which R2 document was sealed, its etag, and the byte offset just past its last item. One read,
// no authority gate (the caller already holds a consistent read of the ledger); null when the table or the row is not there.
export async function sealSource(env,options={}){
 const db=database(env);
 if(!db)return null;
 let row;
 ledgerBudgetExpired(options);
 try{row=await one(db,'SELECT programme_run_id, source_key, source_etag, item_total, cursor_items, cursor_bytes, phase FROM discovery_seal WHERE id=1');}
 catch(error){
  rethrowLedgerBudget(error);
  if(/no such table/i.test(String(error?.message||error)))return null;
  throw failed('discovery_unavailable',error);
 }
 if(!row)return null;
 return {programmeRunId:row.programme_run_id??null,sourceKey:row.source_key??null,sourceEtag:row.source_etag??null,itemTotal:Number(row.item_total||0),cursorItems:Number(row.cursor_items||0),cursorBytes:Number(row.cursor_bytes||0),phase:row.phase};
}
function decisionFromRow(row){
 if(!row?.payload_json)return null;
 let parsed;try{parsed=JSON.parse(row.payload_json);}catch{throw failed('discovery_unavailable');}
 return parsed;
}
function pageKeySet(rows){
 const keys=new Set();
 for(const row of rows)keys.add(row.observation_key);
 return keys;
}
async function loadPageShows(env,after,lastKey,pageKeys){
 const showRows=await many(database(env),'SELECT observation_key, channel_id, channel, start_ms, end_ms FROM discovery_observation_show WHERE source_key=\'active\' AND observation_key>? AND observation_key<=? ORDER BY observation_key, ordinal',[after,lastKey]);
 const shows=new Map();
 for(const show of showRows){
  if(!pageKeys.has(show.observation_key))continue;
  const list=shows.get(show.observation_key)||[];
  list.push({channelId:show.channel_id,channel:show.channel,start:show.start_ms,end:show.end_ms});
  shows.set(show.observation_key,list);
 }
 return shows;
}
async function loadPageDecisions(env,after,lastKey,pageKeys){
 const decisionRows=await many(database(env),'SELECT observation_key, payload_json FROM discovery_decision WHERE observation_key>? AND observation_key<=?',[after,lastKey]);
 const decisions=new Map();
 for(const row of decisionRows){
  if(!pageKeys.has(row.observation_key))continue;
  decisions.set(row.observation_key,decisionFromRow(row));
 }
 return decisions;
}
async function visitActivePage(env,after,limit,visit,options){
 const rows=await many(database(env),'SELECT observation_key, payload_json FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\' AND observation_key>? ORDER BY observation_key LIMIT ?',[after,limit]);
 if(!rows.length)return {after,count:0};
 const lastKey=rows[rows.length-1].observation_key;
 const pageKeys=pageKeySet(rows);
 ledgerBudgetExpired(options);
 const shows=await loadPageShows(env,after,lastKey,pageKeys);
 ledgerBudgetExpired(options);
 const decisions=await loadPageDecisions(env,after,lastKey,pageKeys);
 for(const row of rows)await visit(observationFromRow(row,shows.get(row.observation_key)||[]),decisions.get(row.observation_key)||null);
 return {after:lastKey,count:rows.length};
}
// Status and footer count every active observation without holding the ledger
// or the decision map. A page is LEDGER_PAGE rows. Shows and decisions for that
// page are a two-bind key range, then filtered to the page keys, so a query
// stays at or under BIND_CAP (D1's 100 bound parameters). READ_CAP stays the
// bound for a whole-document read; this walk is not that read and does not raise it.
export async function streamActiveLedger(env,visit,options={}){
 ledgerBudgetExpired(options);
 env=withReadSchemaScope(env);
 const opened=await readAuthority(env,options);
 if(!opened.ready)return {handled:false};
 if(opened.transfer==='loading')throw failed('discovery_incomplete');
 ledgerBudgetExpired(options);
 const counted=await one(database(env),'SELECT COUNT(*) AS n FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\'');
 const itemCount=Number(counted?.n||0);
 ledgerBudgetExpired(options);
 const archive=await ledgerArchive(env,options);
 let after='';
 for(;;){
  // The deadline stops the next storage call. A query already sent to D1 is not cancelled. A partial page is not returned as a complete count.
  ledgerBudgetExpired(options);
  const page=await visitActivePage(env,after,LEDGER_PAGE,visit,options);
  if(!page.count)break;
  after=page.after;
  if(page.count<LEDGER_PAGE)break;
 }
 ledgerBudgetExpired(options);
 const closedGate=await readAuthority(env,options);
 if(!closedGate.ready||closedGate.generation!==opened.generation||closedGate.programmeRunId!==opened.programmeRunId||closedGate.transfer==='loading')throw failed('discovery_fence');
 return {handled:true,programmeRunId:opened.programmeRunId,itemCount,ledgerMode:opened.programmeRunId?LEDGER_MODE_UNPROVEN:null,archive};
}
// AIR-746. `options.descriptor` is the paged chunk's request: it needs the ledger's size, never its rows. It gets the descriptor the reader gives above READ_CAP
// whatever the size, so the 13.9k observations and their 25.9k show rows are not materialized (about 28 MB of live heap beside the chunk's own state) only to be dropped.
// AIR-946 O4a. The archive counts are status facts. A read skips them only when the caller passes `archiveCounts:false`: the resolver preflight, or a caller that does not read `archive`. That holds for a descriptor, a ledger above READ_CAP and a whole-document read alike. Without the option every read still counts, and so does the status walk (`streamActiveLedger`). A skipped answer is null, never a fabricated zero. The gate, the fences, the rows and their parsing, and so their errors, are the same either way; only the three archive statements are left out (an error from one of those statements is deliberately not observed).
async function readLedger(env,gate,options=null){
 const counted=await one(database(env),'SELECT COUNT(*) AS n FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\'');
 const itemCount=Number(counted?.n||0);
 const skipArchive=options?.archiveCounts===false;
 if(itemCount>READ_CAP||options?.descriptor===true){
  const archive=skipArchive?null:await ledgerArchive(env);
  return {programmeRunId:gate.programmeRunId,paged:true,itemCount,items:null,ledgerMode:gate.programmeRunId?LEDGER_MODE_UNPROVEN:null,archive};
 }
 const rows=await many(database(env),'SELECT observation_key, payload_json, evidence_key, seen_in_latest, last_seen_at, last_airing, confirmed_tmdb_id FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\' ORDER BY observation_key');
 const showRows=await many(database(env),'SELECT observation_key, ordinal, channel_id, channel, start_ms, end_ms FROM discovery_observation_show WHERE source_key=\'active\' ORDER BY observation_key, ordinal');
 const shows=new Map();
 for(const show of showRows){const list=shows.get(show.observation_key)||[];list.push({channelId:show.channel_id,channel:show.channel,start:show.start_ms,end:show.end_ms});shows.set(show.observation_key,list);}
 const items=rows.map(row=>observationFromRow(row,shows.get(row.observation_key)||[]));
 return {programmeRunId:gate.programmeRunId,items,ledgerMode:gate.programmeRunId?LEDGER_MODE_UNPROVEN:null,archive:skipArchive?null:await ledgerArchive(env)};
}
function observationFromRow(row,shows){
 let payload;try{payload=JSON.parse(row.payload_json);}catch{throw failed('discovery_unavailable');}
 return {...payload,key:row.observation_key,shows:shows||[]};
}
export async function readObservationPage(env,options={}){
 const gate=await readAuthority(env);
 if(!gate.ready)throw failed('discovery_not_authoritative');
 if(gate.transfer==='loading')throw failed('discovery_incomplete');
 const limit=Math.min(LEDGER_PAGE,Number.isInteger(options.limit)&&options.limit>0?options.limit:LEDGER_PAGE);
 const after=typeof options.after==='string'?options.after:'';
 const rows=await many(database(env),'SELECT observation_key, payload_json FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\' AND observation_key>? ORDER BY observation_key LIMIT ?',[after,limit+1]);
 const more=rows.length>limit;
 const page=more?rows.slice(0,limit):rows;
 const shows=new Map();
 if(page.length){
  const loaded=await loadPageShows(env,after,page[page.length-1].observation_key,pageKeySet(page));
  for(const [key,list] of loaded)shows.set(key,list);
 }
 return {programmeRunId:gate.programmeRunId,items:page.map(row=>observationFromRow(row,shows.get(row.observation_key)||[])),more,after:page.length?page[page.length-1].observation_key:after};
}
// A chunk's whole-ledger read, in key-range pages that load `concurrency` at a time. The page starts come from one
// query, so a range is exactly LEDGER_PAGE rows and no page waits for its predecessor's last key. Pages reach
// `onPage` in key order. `beforeBatch` runs before each batch of loads, which is where the caller renews its lease
// (a read this long can outlast the lease TTL). `shouldStop` (the caller's budget check) stops it between batches with `complete: false`. The walk reads and writes nothing else; it fails closed when the
// authority marker, the programme or the generation changed while it ran.
export async function walkObservationPages(env,options={}){
 const opened=await readAuthority(env);
 if(!opened.ready)throw failed('discovery_not_authoritative');
 if(opened.transfer==='loading')throw failed('discovery_incomplete');
 const concurrency=Math.max(1,Math.min(6,Number.isInteger(options.concurrency)&&options.concurrency>0?options.concurrency:4));
 const db=database(env);
 const starts=(await many(db,'SELECT observation_key FROM (SELECT observation_key, ROW_NUMBER() OVER (ORDER BY observation_key) AS rn FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\') WHERE (rn-1)%?=0 ORDER BY observation_key',[LEDGER_PAGE])).map(row=>row.observation_key);
 const load=async index=>{
  const from=starts[index],to=index+1<starts.length?starts[index+1]:null;
  const range=to==null?' AND observation_key>=?':' AND observation_key>=? AND observation_key<?',params=to==null?[from]:[from,to];
  const rows=await many(db,'SELECT observation_key, payload_json FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\''+range+' ORDER BY observation_key',params);
  const showRows=await many(db,'SELECT observation_key, channel_id, channel, start_ms, end_ms FROM discovery_observation_show WHERE source_key=\'active\''+range+' ORDER BY observation_key, ordinal',params);
  const shows=new Map();
  for(const show of showRows){
   const list=shows.get(show.observation_key)||[];
   list.push({channelId:show.channel_id,channel:show.channel,start:show.start_ms,end:show.end_ms});
   shows.set(show.observation_key,list);
  }
  return rows.map(row=>observationFromRow(row,shows.get(row.observation_key)||[]));
 };
 let items=0,complete=true;
 for(let index=0;index<starts.length;index+=concurrency){
  // Out of budget: stop between batches. The caller learns the ledger was not fully read and must not select from it.
  if(options.shouldStop&&options.shouldStop()){complete=false;break;}
  if(options.beforeBatch)await options.beforeBatch({page:index,pages:starts.length});
  const batch=await Promise.all(Array.from({length:Math.min(concurrency,starts.length-index)},(_,offset)=>load(index+offset)));
  for(const page of batch){items+=page.length;await options.onPage(page);}
 }
 const closed=await readAuthority(env);
 if(!closed.ready||closed.generation!==opened.generation||closed.programmeRunId!==opened.programmeRunId||closed.transfer==='loading')throw failed('discovery_fence');
 return {programmeRunId:opened.programmeRunId,pages:starts.length,items,complete};
}

// Mirrors resolutionActionability except the title non-film screen (JavaScript only). Same-evidence
// excluded_nonfilm rows stay out: a screen-rule change without an evidence_key change is a follow-up.
// A missing decision evidence_key is "same", as in JS. Verified rows are never TMDB-actionable.
// The retry and terminal rules compare `observedEvidence` of the resolver: the key without its last segment, the airing list. The observation's prefix is located
// forward, in linear time: the title ends where `normalized_title` does (it may hold separators), then the year and the durations end at the next two. The decision
// has the same evidence when it starts with that prefix and holds no further separator. A stored exclusion is still reopened by the exact key: that is not a retry rule.
const TITLE_END=`(length(IFNULL(o.normalized_title,''))+1)`;
const YEAR_END=`(${TITLE_END}+instr(substr(o.evidence_key,${TITLE_END}+1),'|'))`;
const PREFIX_END=`(${YEAR_END}+instr(substr(o.evidence_key,${YEAR_END}+1),'|'))`;
export const ACTIONABLE_SAME=`(d.evidence_key IS NULL OR d.evidence_key=o.evidence_key OR (${YEAR_END}>${TITLE_END} AND ${PREFIX_END}>${YEAR_END}
  AND substr(d.evidence_key,1,${PREFIX_END})=substr(o.evidence_key,1,${PREFIX_END}) AND instr(substr(d.evidence_key,${PREFIX_END}+1),'|')=0))`;
// `terminalRecheckDue` of the resolver: a given-up row is selected again 30 days (less the half day of pass grace) after its last check. Bound: that instant.
export const TERMINAL_RECHECK_MS=30*86400000-12*3600000;
const TERMINAL_DUE=`json_extract(d.payload_json,'$.checkedAt')<=?`;
// ADR 0316: `descriptionRecheck` of the resolver. It reads only the two rows the selection already joins, so it adds no rows read.
const DESCRIPTION_RECHECK=`(d.status='needs_verification' AND json_extract(d.payload_json,'$.gateRevision') IS NULL AND IFNULL(json_extract(d.payload_json,'$.reason'),'')=''
  AND json_extract(d.payload_json,'$.scoring.status')='accepted' AND o.year IS NOT NULL AND o.year<>0 AND length(json_extract(o.payload_json,'$.description'))>=150)`;
const ACTIONABLE_FROM=`FROM discovery_observation o
LEFT JOIN discovery_decision d ON d.observation_key=o.observation_key
WHERE o.source_key='active' AND o.residence='active'
 AND o.seen_in_latest=1
 AND EXISTS (SELECT 1 FROM discovery_observation_show s WHERE s.source_key='active' AND s.observation_key=o.observation_key AND s.start_ms>=? AND s.start_ms<?)
 AND IFNULL(d.status,'')<>'verified'
 AND (
  d.observation_key IS NULL
  OR (d.status='excluded_nonfilm' AND d.evidence_key IS NOT NULL AND d.evidence_key IS NOT o.evidence_key)
  OR (IFNULL(d.status,'')<>'excluded_nonfilm' AND NOT ${ACTIONABLE_SAME})
  OR (
   IFNULL(d.status,'')<>'excluded_nonfilm'
   AND (d.terminal_reason IS NULL OR d.terminal_reason='' OR ${DESCRIPTION_RECHECK} OR ${TERMINAL_DUE})
   AND (d.retry_at IS NULL OR d.retry_at<=?)
  )
 )`;
const TOUCH_FROM=`FROM discovery_observation o
JOIN discovery_decision d ON d.observation_key=o.observation_key
WHERE o.source_key='active' AND o.residence='active' AND o.seen_in_latest=1 AND d.status='verified'
 AND EXISTS (SELECT 1 FROM discovery_observation_show s WHERE s.source_key='active' AND s.observation_key=o.observation_key AND s.start_ms>=? AND s.start_ms<?)`;
export const ACTIONABLE_COUNT_SQL='SELECT COUNT(*) AS n '+ACTIONABLE_FROM;
export const ACTIONABLE_PAGE_SQL='SELECT o.observation_key, o.payload_json, d.payload_json AS decision_json '+ACTIONABLE_FROM+' AND o.observation_key>? ORDER BY o.observation_key LIMIT ?';
// Current-window unresolved rows that SQL would treat as actionable except a future retry_at with
// deferReason=wall_budget. Completing a generation requires this count to be zero, not only the eligible-now COUNT.
// Ordinary uncertain-match retry_at does not keep a generation open.
const WAITING_RETRY_FROM=`FROM discovery_observation o
JOIN discovery_decision d ON d.observation_key=o.observation_key
WHERE o.source_key='active' AND o.residence='active'
 AND o.seen_in_latest=1
 AND EXISTS (SELECT 1 FROM discovery_observation_show s WHERE s.source_key='active' AND s.observation_key=o.observation_key AND s.start_ms>=? AND s.start_ms<?)
 AND IFNULL(d.status,'')<>'verified'
 AND IFNULL(d.status,'')<>'excluded_nonfilm'
 AND (d.terminal_reason IS NULL OR d.terminal_reason='')
 AND d.retry_at IS NOT NULL AND d.retry_at>?
 AND json_extract(d.payload_json,'$.deferReason')='wall_budget'
 AND ${ACTIONABLE_SAME}`;
export const WAITING_RETRY_SQL='SELECT COUNT(*) AS n, MIN(d.retry_at) AS next_retry '+WAITING_RETRY_FROM;
export const TOUCH_PAGE_SQL='SELECT o.observation_key, o.payload_json, d.payload_json AS decision_json '+TOUCH_FROM+' AND o.observation_key>? ORDER BY o.observation_key LIMIT ?';
// ADR 0301: unresolved active rows whose title may match the series rule, whatever their retry or window state. SQL only narrows
// (LIKE folds ASCII alone, so `normalized_title` carries the Cyrillic words); `screenedNonfilmReason` in JavaScript decides.
export const SCREEN_PAGE_SQL=`SELECT o.observation_key, o.payload_json, d.payload_json AS decision_json FROM discovery_observation o
LEFT JOIN discovery_decision d ON d.observation_key=o.observation_key
WHERE o.source_key='active' AND o.residence='active' AND o.observation_key>?
 AND IFNULL(d.status,'') NOT IN ('verified','excluded_nonfilm')
 AND (o.normalized_title LIKE '%сери%' OR o.normalized_title LIKE '%сері%' OR o.normalized_title LIKE '%сезон%' OR o.title LIKE '%с.%' OR o.title LIKE '%С.%' OR o.title LIKE '%#%'
  OR o.normalized_title LIKE '%уральские пельмени%' OR o.normalized_title LIKE '%я себя знаю%')
ORDER BY o.observation_key LIMIT ?`;
export const SELECT_PAGE=80;
export const SELECT_QUERIES=6;

// A paged chunk's candidate set: current-window observations that JS would still treat as
// resolution-actionable (without the title screen), as a keyset, never the whole ledger.
// `remaining` is that SQL set's size at selection time. `touches` are a keyset page of current
// verified rows so the cheap pass can copy airings without walking every verified observation.
// `touchAfter` is the last key of that page (wraps once). The same generation fence as the full walk.
// AIR-1187: one keyset page (after `options.after`) of the same actionable set, read only, for the daytime due-work check of the hourly reconcile. It takes no lease and writes nothing:
// the caller judges the rows with the resolver's own rule, and whatever it then does is fenced by its own writes.
export async function selectDueObservations(env,options={}){
 const gate=await readAuthority(env);
 if(!gate.ready||gate.transfer==='loading')return {items:[],after:null};
 const now=Number.isFinite(options.now)?options.now:Date.now();
 const params=[now-72*3600000,now+24*3600000,new Date(now-TERMINAL_RECHECK_MS).toISOString(),new Date(now).toISOString()];
 const db=database(env);
 const rows=await many(db,ACTIONABLE_PAGE_SQL,[...params,typeof options.after==='string'?options.after:'',SELECT_PAGE]);
 if(!rows.length)return {items:[],after:null};
 // The showings of exactly these keys: a key range would pull every showing between sparse selected rows.
 const shows=new Map();
 for(const show of await many(db,"SELECT observation_key, channel_id, channel, start_ms, end_ms FROM discovery_observation_show WHERE source_key='active' AND observation_key IN ("+marks(rows.length)+") ORDER BY observation_key, ordinal",rows.map(row=>row.observation_key))){
  const list=shows.get(show.observation_key)||[];
  list.push({channelId:show.channel_id,channel:show.channel,start:show.start_ms,end:show.end_ms});
  shows.set(show.observation_key,list);
 }
 const items=rows.map(row=>({candidate:observationFromRow(row,shows.get(row.observation_key)||[]),decision:row.decision_json?decisionFromRow({payload_json:row.decision_json}):null}));
 return {items,after:rows.length<SELECT_PAGE?null:rows[rows.length-1].observation_key};
}

export async function selectActionableObservations(env,options={}){
 const opened=await readAuthority(env);
 if(!opened.ready)throw failed('discovery_not_authoritative');
 if(opened.transfer==='loading')throw failed('discovery_incomplete');
 const now=Number.isFinite(options.now)?options.now:Date.now();
 const from=now-72*3600000,to=now+24*3600000,nowIso=new Date(now).toISOString();
 const pageSize=Math.min(LEDGER_PAGE,Math.max(1,Number.isInteger(options.pageSize)&&options.pageSize>0?options.pageSize:SELECT_PAGE));
 const maxQueries=Math.max(1,Math.min(8,Number.isInteger(options.maxQueries)&&options.maxQueries>0?options.maxQueries:SELECT_QUERIES));
 const startAfter=typeof options.after==='string'?options.after:'';
 const db=database(env);
 const windowParams=[from,to,nowIso];
 const actionableParams=[from,to,new Date(now-TERMINAL_RECHECK_MS).toISOString(),nowIso];
 if(options.beforeQuery)await options.beforeQuery({query:0,after:startAfter,phase:'count'});
 const counted=await one(db,ACTIONABLE_COUNT_SQL,actionableParams);
 const remaining=Number(counted?.n||0);
 if(options.beforeQuery)await options.beforeQuery({query:0,after:startAfter,phase:'waiting_retry'});
 const waitingRow=await one(db,WAITING_RETRY_SQL,windowParams);
 const waitingRetry=Number(waitingRow?.n||0);
 const nextRetryAt=typeof waitingRow?.next_retry==='string'&&waitingRow.next_retry?waitingRow.next_retry:null;
 const items=[];
 let cursor=startAfter,wrapped=false,queries=0,complete=false;
 while(items.length<pageSize&&queries<maxQueries){
  if(options.shouldStop&&options.shouldStop())break;
  if(options.beforeQuery)await options.beforeQuery({query:queries,after:cursor});
  const take=pageSize-items.length;
  const rows=await many(db,ACTIONABLE_PAGE_SQL,[...actionableParams,cursor,take]);
  queries++;
  if(!rows.length){
   if(!cursor||wrapped){complete=true;break;}
   cursor='';wrapped=true;continue;
  }
  const shows=await loadPageShows(env,cursor,rows[rows.length-1].observation_key,pageKeySet(rows));
  for(const row of rows){
   // After the wrap the read has come back to where it started: a key is not selected twice in one chunk.
   if(wrapped&&startAfter&&row.observation_key>startAfter){complete=true;break;}
   cursor=row.observation_key;
   items.push({candidate:observationFromRow(row,shows.get(row.observation_key)||[]),decision:row.decision_json?decisionFromRow({payload_json:row.decision_json}):null});
  }
  if(complete)break;
  if(rows.length<take){
   if(wrapped||!startAfter){complete=true;break;}
   cursor='';wrapped=true;
  }
 }
 if(options.beforeQuery)await options.beforeQuery({query:queries,after:cursor,phase:'touches'});
 const touchLimit=Math.max(0,Number.isInteger(options.touchLimit)?options.touchLimit:0);
 const startTouchAfter=typeof options.touchAfter==='string'?options.touchAfter:'';
 let touchCursor=startTouchAfter,touchWrapped=false,touchRows=[];
 if(touchLimit){
  touchRows=await many(db,TOUCH_PAGE_SQL,[from,to,touchCursor,touchLimit]);
  queries++;
  if(!touchRows.length&&touchCursor){
   touchCursor='';
   touchWrapped=true;
   if(options.beforeQuery)await options.beforeQuery({query:queries,after:touchCursor,phase:'touches'});
   touchRows=await many(db,TOUCH_PAGE_SQL,[from,to,touchCursor,touchLimit]);
   queries++;
  }
 }
 const touches=[];
 if(touchRows.length){
  const shows=await loadPageShows(env,touchCursor,touchRows[touchRows.length-1].observation_key,pageKeySet(touchRows));
  for(const row of touchRows){
   touchCursor=row.observation_key;
   touches.push({candidate:observationFromRow(row,shows.get(row.observation_key)||[]),decision:decisionFromRow({payload_json:row.decision_json})});
  }
 }
 const closed=await readAuthority(env);
 if(!closed.ready||closed.generation!==opened.generation||closed.programmeRunId!==opened.programmeRunId||closed.transfer==='loading')throw failed('discovery_fence');
 const screens=[];let screenAfter=typeof options.screenAfter==='string'?options.screenAfter:'';
 const screenLimit=Math.max(0,Number.isInteger(options.screenLimit)?options.screenLimit:0);
 if(screenLimit&&!(options.shouldStop&&options.shouldStop())){
  if(options.beforeQuery)await options.beforeQuery({query:queries,after:screenAfter,phase:'screen'});
  const rows=await many(db,SCREEN_PAGE_SQL,[screenAfter,screenLimit]);
  queries++;
  for(const row of rows)screens.push({candidate:observationFromRow(row,[]),decision:row.decision_json?decisionFromRow({payload_json:row.decision_json}):null});
  // A short page ends the lap; the next chunk starts from the first key again.
  screenAfter=rows.length<screenLimit?'':rows[rows.length-1].observation_key;
 }
 return {programmeRunId:opened.programmeRunId,items,touches,screens,screenAfter,after:cursor,touchAfter:touchCursor,wrapped,touchWrapped,queries,remaining,waitingRetry,nextRetryAt,complete};
}

// AIR-503 (owner decision, 20 Nov 2026; handoff of 21 Nov 2026). The legacy alias revalidation must not depend on the replay page and the touch page of a chunk meeting by
// chance: those are two independent cursors, a resting replay has no drifts at all, and a touch page holds 38 of thousands of verified keys. This is its own bounded, keyset-paged
// read of the current-window verified rows whose decision came from an alias (`known_epg_alias`). For each row it computes, with the same rule the replay uses (`slotEligibility`
// over `confirmedSlots` or the observation's confirmed id), the whole minutes of the slots that no rule makes eligible. `accept` is the caller's filter (it knows the Film
// records); the read stops when `want` rows are accepted or the page budget is spent, and `after` is the last key it examined, so the next chunk resumes there and every key is
// reached once per lap. It reads only, behind the same generation fence as the candidate walk.
export const LEGACY_ALIAS_PAGE=40;
export const LEGACY_ALIAS_QUERIES=2;
const LEGACY_ALIAS_FROM=`${TOUCH_FROM}
 AND json_extract(d.payload_json,'$.identitySource')='known_epg_alias'`;
export const LEGACY_ALIAS_PAGE_SQL='SELECT o.observation_key, o.payload_json, o.confirmed_tmdb_id, d.payload_json AS decision_json '+LEGACY_ALIAS_FROM+' AND o.observation_key>? ORDER BY o.observation_key LIMIT ?';
export async function selectLegacyAliasObservations(env,options={}){
 const opened=await readAuthority(env);
 if(!opened.ready)throw failed('discovery_not_authoritative');
 if(opened.transfer==='loading')throw failed('discovery_incomplete');
 const now=Number.isFinite(options.now)?options.now:Date.now();
 const from=now-72*3600000,to=now+24*3600000;
 const want=Math.max(1,Math.min(8,Number.isInteger(options.want)&&options.want>0?options.want:4));
 const pageSize=Math.min(LEGACY_ALIAS_PAGE,Math.max(1,Number.isInteger(options.pageSize)&&options.pageSize>0?options.pageSize:LEGACY_ALIAS_PAGE));
 const maxQueries=Math.max(1,Math.min(4,Number.isInteger(options.maxQueries)&&options.maxQueries>0?options.maxQueries:LEGACY_ALIAS_QUERIES));
 const accept=typeof options.accept==='function'?options.accept:()=>true;
 const startAfter=typeof options.after==='string'?options.after:'';
 const db=database(env);
 const accepted=[];
 let cursor=startAfter,wrapped=false,lapComplete=false,queries=0,scanned=0,examined=0;
 while(accepted.length<want&&queries<maxQueries){
  if(options.shouldStop&&options.shouldStop())break;
  if(options.beforeQuery)await options.beforeQuery({query:queries,after:cursor,phase:'legacy_alias'});
  const rows=await many(db,LEGACY_ALIAS_PAGE_SQL,[from,to,cursor,pageSize]);
  queries++;
  if(!rows.length){
   if(!cursor||wrapped){lapComplete=true;break;}
   cursor='';wrapped=true;continue;
  }
  const shows=await loadPageShows(env,cursor,rows[rows.length-1].observation_key,pageKeySet(rows));
  let stopped=false;
  for(const row of rows){
   // After the wrap the read has come back to where it started: the lap is complete, and a key that was accepted before the wrap is not accepted twice.
   if(wrapped&&startAfter&&row.observation_key>startAfter){lapComplete=true;stopped=true;break;}
   if(accepted.some(item=>item.candidate.key===row.observation_key))continue;
   cursor=row.observation_key;scanned++;examined++;
   const candidate=observationFromRow(row,shows.get(row.observation_key)||[]);
   const decision=decisionFromRow({payload_json:row.decision_json});
   const confirmation=Array.isArray(candidate.confirmedSlots)?candidate:{confirmedTmdbId:row.confirmed_tmdb_id};
   const minutes=[...new Set(candidate.shows.map(show=>({show,slot:{start:show.start,end:show.end}})).filter(({show,slot})=>!slotEligibility(decision,slot,slotScanConfirmation(confirmation,{channelId:show.channelId,start:show.start})).eligible).map(({slot})=>slotMinutes(slot.start,slot.end)).filter(value=>Number.isFinite(value)))];
   if(accept(candidate,decision,minutes)){accepted.push({candidate,decision,minutes});if(accepted.length>=want){stopped=true;break;}}
  }
  if(stopped)break;
  if(rows.length<pageSize){
   if(wrapped||!startAfter){lapComplete=true;break;}
   cursor='';wrapped=true;
  }
 }
 const closed=await readAuthority(env);
 if(!closed.ready||closed.generation!==opened.generation||closed.programmeRunId!==opened.programmeRunId||closed.transfer==='loading')throw failed('discovery_fence');
 return {programmeRunId:opened.programmeRunId,rows:accepted,after:lapComplete?'':cursor,wrapped,lapComplete,queries,scanned};
}

// ADR 0092. The ledger seal is a resumable job instead of one request. `discovery_seal` (schema 12) holds its identity
// and cursor; every batch of observation rows moves the cursor in the SAME D1 batch (compare-and-set on `cursor_items`),
// so a request that dies leaves the rows and the cursor agreeing. The batch itself is idempotent (an upsert and a
// delete-and-insert of the shows), so a replay after an unknown outcome is safe. The previous ledger is flipped to
// `retiring` once, when the job begins, and never again for the same job. The ledger stays unpublished until every
// observation is written and every retiring row is archived; the commit is the last batch.
const SEAL_BATCH_OVERHEAD=5;
const SEAL_SHOW_ROWS=16;
const SEAL_KEYS_PER_DELETE=80;
// AIR-420. A batch is one D1 round trip, and the round trip, not the SQL, is what a seal step pays for (on 10 November 2026 a
// batch of about 30 observations cost about 9 round trips of about 200 ms each while its SQL took milliseconds). So the rows of a
// batch are packed: several observations in one upsert statement (11 binds a row under D1's 100) bounded by the size of their
// payloads, and the keys of the show delete in slices of 80. The statement cap of a batch is unchanged.
const SEAL_ROWS_PER_UPSERT=Math.floor(BIND_CAP/OBSERVATION_ROW_BINDS);
const SEAL_UPSERT_BYTES=200000;
const SEAL_ITEMS_PER_BATCH=400;
// A batch of the production ledger is about 190 kB (10 November 2026); the cap keeps a ledger of much larger payloads near that.
const SEAL_BATCH_BYTES=400000;
const SEAL_ENCODER=new TextEncoder();
export async function sealSupported(env){
 try{return await readSchemaFact(database(env),'discovery_seal.table',async()=>!!await one(database(env),"SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='discovery_seal'"));}
 catch{return false;}
}
async function readSeal(env){
 return await one(database(env),'SELECT job_id, programme_run_id, source_key, source_etag, item_total, cursor_items, cursor_bytes, phase, updated_at FROM discovery_seal WHERE id=1');
}
export async function sealState(env){
 if(!await sealSupported(env))return {supported:false};
 const row=await readSeal(env);
 const gate=await readAuthority(env);
 if(!row)return {supported:true,phase:'idle',transfer:gate.transfer};
 return {supported:true,phase:row.phase,jobId:row.job_id??null,programmeRunId:row.programme_run_id??null,sourceKey:row.source_key??null,sourceEtag:row.source_etag??null,itemTotal:Number(row.item_total||0),cursorItems:Number(row.cursor_items||0),cursorBytes:Number(row.cursor_bytes||0),transfer:gate.transfer,updatedAt:row.updated_at??null};
}
// Begins a job, or reports that the same job is already running. A job for another source, or a `loading` transfer
// that has no job (the interrupted handoff of the old inline seal), starts over: the previous ledger and whatever an
// earlier attempt wrote are flipped to `retiring` in one batch, together with the job row.
export async function sealBegin(env,spec){
 const lease=spec.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 if(!await sealSupported(env))throw failed('discovery_unavailable');
 const run=typeof spec.programmeRunId==='string'&&spec.programmeRunId?spec.programmeRunId:null;
 if(!run||typeof spec.jobId!=='string'||!spec.jobId||typeof spec.sourceKey!=='string'||!Number.isInteger(spec.itemTotal)||spec.itemTotal<0)throw failed('discovery_conflict');
 const gate=await readAuthority(env);
 const db=database(env);
 const current=await readSeal(env);
 if(current&&current.job_id===spec.jobId&&(current.phase==='items'||current.phase==='archive')&&gate.transfer==='loading')return {resumed:true,...await sealState(env)};
 if(current&&current.job_id===spec.jobId&&current.phase==='done')return {resumed:true,...await sealState(env)};
 const now=nowMs(),updated=new Date(now).toISOString();
 const fenceStatements=gate.transfer==='loading'?(()=>{return loadingFence(gate.generation,lease);})():(()=>{assertOpen(gate);return [fence(gate,lease,' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1)'),[FENCE_SQL,[]]];})();
 if(gate.transfer==='loading'){
  const holder=await one(db,'SELECT lease_id FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>?',[lease.id,now]);
  if(!holder)throw failed('discovery_incomplete');
 }
 const jobOpening=await openingFence(env,gate);
 await commit(db,[
  ...fenceStatements,
  ['UPDATE discovery_lease SET expires_at=?, programme_run_id=COALESCE(programme_run_id,?) WHERE id=1 AND lease_id=? AND expires_at>?',[now+LEASE_TTL_MS,gate.programmeRunId,lease.id,now]],
  ...jobOpening.before,
  ['UPDATE discovery_transfer SET state=\'loading\', programme_run_id=?, batches=batches+1 WHERE id=1',[run]],
  ...jobOpening.after,
  ['UPDATE discovery_observation SET residence=\'retiring\' WHERE source_key=\'active\' AND residence=\'active\'',[]],
  ['UPDATE discovery_seal SET job_id=?, programme_run_id=?, source_key=?, source_etag=?, item_total=?, cursor_items=0, cursor_bytes=?, phase=\'items\', updated_at=? WHERE id=1',[spec.jobId,run,spec.sourceKey,spec.sourceEtag??null,spec.itemTotal,Number.isInteger(spec.startBytes)?spec.startBytes:0,updated]],
 ]);
 return {resumed:false,...await sealState(env)};
}
// One atomic batch: the fence, a lease renewal, the observation rows of as many of `items` as fit, and the cursor move.
// `items` are `{item,bytes}` where `bytes` is the length the item takes in the source document including its separator.
// Returns how many were written. A cursor that is not `expectedCursor` is a lost race and writes nothing.
//
// AIR-420. `spec.carried` is what the previous batch of the SAME step returned in `carried` ({generation, programmeRunId,
// cursorBytes}). With it the batch is sent without reading the authority and the job first: those reads only chose the values the
// batch itself checks, atomically, by compare-and-set (the generation with the lease and the loading transfer, then the job id,
// the phase and the cursor). A carried value that is stale therefore writes nothing, and the batch is then tried once more from
// fresh reads, which is exactly the path without `carried`; a real lost race or a changed job still fails there.
export async function sealWrite(env,spec){
 const lease=spec.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 const carried=spec.carried&&Number.isInteger(spec.carried.generation)&&typeof spec.carried.programmeRunId==='string'&&spec.carried.programmeRunId&&Number.isFinite(spec.carried.cursorBytes)?spec.carried:null;
 if(carried){
  try{return await sealWriteBatch(env,spec,lease,carried);}
  catch(error){if(error?.code!=='discovery_fence')throw error;}
 }
 const gate=await readAuthority(env);
 if(!gate.ready||gate.transfer!=='loading')throw failed('discovery_incomplete');
 const state=await readSeal(env);
 if(!state||state.job_id!==spec.jobId||state.phase!=='items'||Number(state.cursor_items)!==spec.expectedCursor)throw failed('discovery_fence');
 return await sealWriteBatch(env,spec,lease,{generation:gate.generation,programmeRunId:state.programme_run_id,cursorBytes:Number(state.cursor_bytes)});
}
async function sealWriteBatch(env,spec,lease,known){
 const run=known.programmeRunId;
 // The observations of a batch go out as multi-row upserts, their shows as one delete per 80 keys and multi-row inserts.
 const written=[],groups=[],showRows=[],keys=[];
 let bytes=0,group=null,payloadBytes=0;
 const cost=(upserts,count,rows)=>SEAL_BATCH_OVERHEAD+upserts+Math.ceil(count/SEAL_KEYS_PER_DELETE)+Math.ceil(rows/SEAL_SHOW_ROWS);
 for(const entry of spec.items){
  const built=observationUpsert(entry.item,run);
  // Bytes on the wire, not UTF-16 units: a Cyrillic title is two bytes a letter.
  const size=SEAL_ENCODER.encode(String(built.values[built.values.length-1])).byteLength;
  const joins=!!group&&group.rows.length<SEAL_ROWS_PER_UPSERT&&group.size+size<=SEAL_UPSERT_BYTES;
  const upserts=groups.length+(joins?0:1),rows=showRows.length+built.shows.length;
  if(written.length>0&&(written.length+1>SEAL_ITEMS_PER_BATCH||payloadBytes+size>SEAL_BATCH_BYTES||cost(upserts,written.length+1,rows)>STATEMENT_CAP))break;
  if(cost(1,1,built.shows.length)>STATEMENT_CAP)throw failed('discovery_bounded');
  if(joins){group.rows.push(built.values);group.size+=size;}
  else{group={rows:[built.values],size};groups.push(group);}
  showRows.push(...built.shows);keys.push(entry.item.key);bytes+=entry.bytes;payloadBytes+=size;written.push(entry);
 }
 if(!written.length)return {written:0,cursorItems:spec.expectedCursor,cursorBytes:known.cursorBytes,carried:known};
 const statements=groups.map(item=>[OBSERVATION_INSERT+item.rows.map(()=>OBSERVATION_ROW).join(',')+OBSERVATION_CONFLICT,item.rows.flat()]);
 for(let at=0;at<keys.length;at+=SEAL_KEYS_PER_DELETE){
  const slice=keys.slice(at,at+SEAL_KEYS_PER_DELETE);
  statements.push(['DELETE FROM discovery_observation_show WHERE source_key=\'active\' AND observation_key IN ('+slice.map(()=>'?').join(',')+')',slice]);
 }
 for(let at=0;at<showRows.length;at+=SEAL_SHOW_ROWS){
  const slice=showRows.slice(at,at+SEAL_SHOW_ROWS);
  statements.push(['INSERT INTO discovery_observation_show (source_key, observation_key, ordinal, channel_id, channel, start_ms, end_ms) VALUES '+slice.map(()=>'(\'active\',?,?,?,?,?,?)').join(','),slice.flatMap(row=>row)]);
 }
 const now=nowMs();
 await commit(database(env),[
  ...loadingFence(known.generation,lease),
  ['UPDATE discovery_lease SET expires_at=? WHERE id=1 AND lease_id=? AND expires_at>?',[now+LEASE_TTL_MS,lease.id,now]],
  ...statements,
  ['UPDATE discovery_seal SET cursor_items=cursor_items+?, cursor_bytes=cursor_bytes+?, updated_at=? WHERE id=1 AND job_id=? AND phase=\'items\' AND cursor_items=?',[written.length,bytes,new Date(now).toISOString(),spec.jobId,spec.expectedCursor]],
  [FENCE_SQL,[]],
 ]);
 const cursorBytes=known.cursorBytes+bytes;
 // The fence of this batch moved the generation by exactly one; the next batch of this step may start from that.
 return {written:written.length,cursorItems:spec.expectedCursor+written.length,cursorBytes,statements:statements.length+SEAL_BATCH_OVERHEAD,carried:{generation:known.generation+1,programmeRunId:run,cursorBytes}};
}
// Archives up to `limit` retiring observations (and their shows) in one batch, then commits the seal when none are
// left. The first call moves the job to `archive` only when every observation is written.
export async function sealArchive(env,spec){
 const lease=spec.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 const limit=Number.isInteger(spec.limit)&&spec.limit>0?Math.min(spec.limit,2000):500;
 const gate=await readAuthority(env);
 if(!gate.ready||gate.transfer!=='loading')throw failed('discovery_incomplete');
 const db=database(env);
 const state=await readSeal(env);
 if(!state||state.job_id!==spec.jobId)throw failed('discovery_fence');
 if(state.phase==='items'&&Number(state.cursor_items)!==Number(state.item_total))throw failed('discovery_incomplete');
 if(state.phase!=='items'&&state.phase!=='archive')throw failed('discovery_fence');
 const run=state.programme_run_id;
 const written=await one(db,'SELECT COUNT(*) AS n FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\' AND programme_run_id=?',[run]);
 if(Number(written?.n||0)!==Number(state.item_total))throw failed('discovery_incomplete');
 const left=await one(db,'SELECT COUNT(*) AS n FROM discovery_observation WHERE source_key=\'active\' AND residence=\'retiring\'');
 const now=nowMs(),stamp=new Date(now).toISOString();
 const renew=['UPDATE discovery_lease SET expires_at=? WHERE id=1 AND lease_id=? AND expires_at>?',[now+LEASE_TTL_MS,lease.id,now]];
 const phase=['UPDATE discovery_seal SET phase=\'archive\', updated_at=? WHERE id=1 AND job_id=? AND phase IN (\'items\',\'archive\')',[stamp,spec.jobId]];
 if(Number(left?.n||0)>0){
  await commit(db,[
   ...loadingFence(gate.generation,lease),renew,phase,[FENCE_SQL,[]],
   ['UPDATE discovery_observation_show SET source_key=\'archive:\'||(SELECT programme_run_id||\':\'||(SELECT generation FROM discovery_authority WHERE id=1)||\':\'||observation_key FROM discovery_observation o WHERE o.source_key=\'active\' AND o.residence=\'retiring\' AND o.observation_key=discovery_observation_show.observation_key) WHERE source_key=\'active\' AND observation_key IN (SELECT observation_key FROM discovery_observation WHERE source_key=\'active\' AND residence=\'retiring\' ORDER BY observation_key LIMIT ?)',[limit]],
   ['UPDATE discovery_observation SET residence=\'archive\', source_key=\'archive:\'||programme_run_id||\':\'||(SELECT generation FROM discovery_authority WHERE id=1)||\':\'||observation_key WHERE source_key=\'active\' AND residence=\'retiring\' AND observation_key IN (SELECT observation_key FROM discovery_observation WHERE source_key=\'active\' AND residence=\'retiring\' ORDER BY observation_key LIMIT ?)',[limit]],
  ]);
  const after=await one(db,'SELECT COUNT(*) AS n FROM discovery_observation WHERE source_key=\'active\' AND residence=\'retiring\'');
  return {committed:false,retiring:Number(after?.n||0)};
 }
 await commit(db,[
  ...loadingFence(gate.generation,lease),renew,phase,[FENCE_SQL,[]],
  ['UPDATE discovery_lease SET programme_run_id=? WHERE id=1 AND lease_id=?',[run,lease.id]],
  ['UPDATE discovery_authority SET programme_run_id=?, published_programme_run_id=? WHERE id=1',[run,run]],
  ['UPDATE discovery_transfer SET state=\'committed\', programme_run_id=?, batches=batches+1 WHERE id=1',[run]],
  ['UPDATE discovery_seal SET phase=\'done\', updated_at=? WHERE id=1 AND job_id=?',[stamp,spec.jobId]],
 ]);
 return {committed:true,retiring:0};
}

// Films that left the catalog become `superseded`, never deleted, in bounded batches behind the fence.
export async function supersedeAdmissions(env,ids,context={}){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 const list=[...new Set((ids||[]).map(String))];
 let done=0;
 for(let at=0;at<list.length;at+=80){
  const slice=list.slice(at,at+80);
  const gate=await readAuthority(env);
  assertOpen(gate);
  await commit(database(env),[
   fence(gate,lease,' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1)'),
   [FENCE_SQL,[]],
   ['UPDATE discovery_admission SET state=\'superseded\', generation=? WHERE state=\'current\' AND film_id IN ('+slice.map(()=>'?').join(',')+')',[gate.generation+1,...slice]],
  ]);
  done+=slice.length;
 }
 return {superseded:done};
}
function validateCatalog(films){
 if(!films||typeof films!=='object'||Array.isArray(films))throw failed('discovery_conflict');
 const seen=new Set();
 for(const film of Object.values(films)){
  if(!film||typeof film!=='object'||film.tmdbId==null)throw failed('discovery_conflict');
  const kind=mediaKind(film),id=String(film.tmdbId),expected=(kind==='tv'?'tmdb_tv:':'tmdb:')+id;
  if(film.canonicalIdentity!==expected)throw failed('discovery_conflict');
  const token=kind+':'+id;
  if(seen.has(token))throw failed('discovery_conflict');
  seen.add(token);
 }
}
// AIR-684 (ADR 0219 decision 3): the explicit provenance of a catalog transfer. ONLY the resolver run that publishes the catalog declares `context.admission = {origin: 'resolver', programmeRunId}`, and only when that run is
// the one the authority gate names; an import, a restore, an operator tool or any other caller passes nothing (or something else) and is non-authoritative: its origin stays NULL. The loading statement stamps the origin and
// the transfer identity (`programme_run_id`) in the same statement that sets `loading`; schema 50's triggers stage the movie admissions inserted meanwhile and settle them at the commit. Before schema 48 is applied the
// columns do not exist and the statement is the former one, so the code is safe to deploy first.
const transferOrigin=(context,gate)=>{
 const declared=context?.admission;
 return declared&&declared.origin==='resolver'&&typeof declared.programmeRunId==='string'&&declared.programmeRunId&&declared.programmeRunId===gate.programmeRunId?{origin:'resolver',programmeRunId:declared.programmeRunId}:null;
};
// AIR-684 (ADR 0219 decision 2): the causal wake. After an admission batch or a transfer commit, make idle runnable Catalog Enrichment work start without waiting for the reconcile cron. Best effort and AFTER the commit
// (never inside a batch, no network in a transaction): a lost wake is recovered by the reconcile, an old Worker version has no hook, and while the producer is dormant (not bundled, schema absent, control not active) it is a no-op.
async function wakeEnrichment(env){
 if(typeof CatalogEnrichmentRunner==='undefined')return;
 // One operation of many writes (the «Лимб» packet) asks once, after its last write (`env.deferredWake`).
 if(env.deferredWake){env.deferredWake.wanted=true;return;}
 try{if(await CatalogEnrichmentRunner.hasRunnable(env,{now:new Date().toISOString()}))await CatalogEnrichmentRunner.kick(env);}catch{/* the reconcile recovers a lost wake */}
}
async function transferHasOrigin(db){
 return readSchemaFact(db,'discovery_transfer.origin_batches',async()=>!!await one(db,"SELECT 1 AS ok FROM pragma_table_info('discovery_transfer') WHERE name='origin_batches'"));
}
// A resolver publication stamps `origin`, the identity and `origin_batches` (the batches value this statement writes: every right-hand side reads the row before the update); anything else is the former statement.
const loadingTransfer=origin=>origin
 ?['UPDATE discovery_transfer SET state=\'loading\', programme_run_id=?, origin=\'resolver\', origin_batches=batches+1, batches=batches+1 WHERE id=1',[origin.programmeRunId]]
 :['UPDATE discovery_transfer SET state=\'loading\', batches=batches+1 WHERE id=1',[]];
export async function replaceCatalog(env,films,context={}){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 validateCatalog(films);
 const entries=Object.entries(films);
 if(entries.length>READ_CAP)throw failed('discovery_bounded');
 const gate=await readAuthority(env);
 assertOpen(gate);
 const db=database(env);
 const origin=(await transferHasOrigin(db))?transferOrigin(context,gate):null;
 const current=gate;
 const catalogOpening=await openingFence(env,current);
 await commit(db,[
  fence(current,lease,' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1)'),
  [FENCE_SQL,[]],
  ...catalogOpening.before,
  loadingTransfer(origin),
  ...catalogOpening.after,
  ['UPDATE discovery_admission SET state=\'pending\' WHERE state=\'current\'',[]],
 ]);
 let pending=[];
 const flush=async()=>{
  if(!pending.length)return;
  const opened=await readAuthority(env);
  if(!opened.ready||opened.transfer!=='loading')throw failed('discovery_incomplete');
  await commit(db,[...loadingFence(opened.generation,lease),...pending]);
  pending=[];
 };
 try{
  for(const [filmId,film] of entries){
   const kind=mediaKind(film);
   if(pending.length+3>STATEMENT_CAP)await flush();
   pending.push(['INSERT INTO discovery_admission (film_id, tmdb_id, media_kind, canonical_identity, observation_key, programme_run_id, generation, state, payload_json) VALUES (?,?,?,?,?,?,?,\'current\',?) ON CONFLICT(film_id) DO UPDATE SET tmdb_id=excluded.tmdb_id, media_kind=excluded.media_kind, canonical_identity=excluded.canonical_identity, observation_key=excluded.observation_key, programme_run_id=excluded.programme_run_id, generation=excluded.generation, state=\'current\', payload_json=CASE WHEN json_extract(excluded.payload_json,\'$.poster\') LIKE \'https://%\' OR json_extract(discovery_admission.payload_json,\'$.poster\') IS NULL OR json_extract(discovery_admission.payload_json,\'$.poster\') NOT LIKE \'https://%\' THEN excluded.payload_json ELSE json_set(excluded.payload_json,\'$.poster\',json_extract(discovery_admission.payload_json,\'$.poster\')) END WHERE discovery_admission.tmdb_id=excluded.tmdb_id AND discovery_admission.media_kind=excluded.media_kind',[filmId,String(film.tmdbId),kind,film.canonicalIdentity,film.observationKey??null,current.programmeRunId,current.generation+1,JSON.stringify(film)]]);
  }
  await flush();
  const end=await readAuthority(env);
  await commit(db,[
   ...loadingFence(end.generation,lease),
   ['UPDATE discovery_admission SET state=\'superseded\' WHERE state=\'pending\'',[]],
   ['UPDATE discovery_transfer SET state=\'committed\', batches=batches+1 WHERE id=1',[]],
  ]);
 }catch(error){throw error.code?error:failed('discovery_unavailable',error);}
 const stuck=await one(db,'SELECT COUNT(*) AS n FROM discovery_admission WHERE state=\'pending\'');
 if(Number(stuck?.n||0)!==0)throw failed('discovery_conflict');
 await wakeEnrichment(env);
 return {handled:true};
}
// A chunk writes the decisions and the admissions it just made, not the whole map. Each key is one atomic batch behind
// the lease and generation fence, and it lands only if the stored decision is still the one the chunk read (`previous`,
// or none): a decision the owner changed in the meantime wins and the chunk skips that key. A batch that fails is
// diagnosed from the stored rows, so a write that landed and lost its response counts as written, not as a conflict.
// AIR-952: a settlement read that fails after a rejected commit (the next read after a resource failure, for example) would replace the commit's own exception with the read's. The first exception stays reachable,
// in memory only and not enumerable, as `firstError`; only the Workflow's failure log reads it (a fixed-vocabulary fingerprint, never its text). Settlement, fence, retry and recovery do not read it.
export function keepFirstFailure(secondary,first){
 try{
  if(secondary&&typeof secondary==='object'&&first&&secondary!==first&&secondary.cause!==first&&!Object.prototype.hasOwnProperty.call(secondary,'firstError'))Object.defineProperty(secondary,'firstError',{value:first,enumerable:false,configurable:true});
 }catch{}
 return secondary;
}
export const DECISION_DELTA_CAP=64;
// The Limb says up front when the ADR 0135 pause refuses an answer: one JSON value of single rows, carried by the caller's own statement and judged by the same
// `discoveryAdmission` the writers use. It decides nothing and writes nothing.
const pauseReadable=gate=>gate.priorityTable===true&&(gate.certColumn===true||gate.certColumn===false);
const liveSql=gate=>"json_object("+(pauseReadable(gate)?"'row',(SELECT json_object('state',state,'owedDayKey',owed_day_key,'overrideDayKey',override_day_key) FROM discovery_epg_priority WHERE id=1),'published',(SELECT json_object('publishedDayKey',e.madrid_run_key,'publishedProgrammeRunId',e.programme_run_id,'handoffProgrammeRunId',a.published_programme_run_id"+(gate.certColumn===true?",'finalizedRunId',e.finalized_run_id":'')+") FROM published_epg_authority e, discovery_authority a WHERE e.id=1 AND a.id=1)":'')+")";
function liveFacts(json,gate,now=nowMs()){
 const {row,published}=JSON.parse(json);
 const paused=pauseReadable(gate)&&discoveryAdmission({tablePresent:true,certRequired:gate.certColumn===true,action:'acquire',role:null,nowMs:now,row,...(published||{}),requestedProgrammeRunId:published?.handoffProgrammeRunId??null}).reason==='epg_priority';
 return {paused};
}
// For a read that has no statement of its own to carry the facts: one point read behind the gate the caller's request already takes.
export async function readLiveFacts(env,taken=null){
 const gate=taken||await readAuthority(env);
 if(!gate.ready)return null;
 return liveFacts((await one(database(env),'SELECT '+liveSql(gate)+' AS live_json')).live_json,gate);
}
// The stored decision of one active observation, for the owner's «Это фильм» (ADR 0301). One indexed read. The Limb card also asks,
// in the same statement, for the names of the channels that show it, the most airings first, from its own show rows by the primary key.
export const ACTIVE_CHANNELS_SQL="(SELECT json_group_array(channel) FROM (SELECT channel FROM discovery_observation_show WHERE source_key='active' AND observation_key=? AND channel<>'' GROUP BY channel ORDER BY COUNT(*) DESC, channel))";
export async function readActiveDecision(env,key,{channels=false,live=false}={}){
 const gate=await readAuthority(env);
 assertOpen(gate);
 const row=await one(database(env),"SELECT o.payload_json, d.payload_json AS decision_json, d.decision_hash"+(channels?", "+ACTIVE_CHANNELS_SQL+" AS channels_json":"")+(live?", "+liveSql(gate)+" AS live_json":"")+" FROM discovery_observation o LEFT JOIN discovery_decision d ON d.observation_key=o.observation_key WHERE o.source_key='active' AND o.residence='active' AND o.observation_key=?",channels?[key,key]:[key]);
 if(!row)return null;
 return {observation:JSON.parse(row.payload_json),decision:row.decision_json?decisionFromRow({payload_json:row.decision_json}):null,decisionHash:row.decision_hash??null,...(channels?{channels:JSON.parse(row.channels_json)}:{}),...(live?{live:liveFacts(row.live_json,gate)}:{})};
}
// The same stored observation and decision for a set of keys, one read. -> Map key -> {observation, decision, decisionHash}; an absent key has no entry.
export async function readActiveDecisions(env,keys){
 assertOpen(await readAuthority(env));
 const out=new Map();
 if(!keys.length)return out;
 const rows=await many(database(env),"SELECT o.observation_key, o.payload_json, d.payload_json AS decision_json, d.decision_hash FROM discovery_observation o LEFT JOIN discovery_decision d ON d.observation_key=o.observation_key WHERE o.source_key='active' AND o.residence='active' AND o.observation_key IN (SELECT value FROM json_each(?))",[JSON.stringify(keys)]);
 for(const row of rows)out.set(row.observation_key,{observation:JSON.parse(row.payload_json),decision:row.decision_json?decisionFromRow({payload_json:row.decision_json}):null,decisionHash:row.decision_hash??null});
 return out;
}
// The «Застряло» list of the Limb (ADR 0306): one primary-key window of the active observations with their decisions. The
// statement reads at most `limit` observation rows and one decision row for each, whatever the table holds (ADR 0273 bound).
export const STUCK_WINDOW_SQL="SELECT o.observation_key, o.residence, o.payload_json, d.payload_json AS decision_json FROM discovery_observation o LEFT JOIN discovery_decision d ON d.observation_key=o.observation_key WHERE o.source_key='active' AND o.observation_key>? ORDER BY o.observation_key LIMIT ?";
export async function readStuckWindow(env,{after='',limit}){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false};
 assertOpen(gate);
 const rows=await many(database(env),STUCK_WINDOW_SQL,[after,limit]);
 const items=[];
 for(const row of rows){
  if(row.residence!=='active'||!row.decision_json)continue;
  items.push({key:row.observation_key,observation:JSON.parse(row.payload_json),decision:JSON.parse(row.decision_json)});
 }
 return {handled:true,gate,items,scanned:rows.length,next:rows.length===limit?rows[rows.length-1].observation_key:null};
}
// «Мои ответы» of the Limb (ADR 0306): the owner's applied assigns that the current decision still carries, newest first. `discovery_intent` holds only owner
// actions, so its scan is bounded by the owner's own presses; each row then takes one decision by primary key and one observation by (residence, key).
export const OWNER_ANSWERS_SQL="SELECT i.idempotency_key AS request_id, i.observation_key, json_extract(i.issued_json,'$.confirmedAt') AS answered_at, json_extract(i.command_json,'$.tmdbId') AS tmdb_id, json_extract(i.receipt_json,'$.filmAdded') AS film_added, (SELECT o.payload_json FROM discovery_observation o WHERE o.residence IN ('active','archive','retiring','unreferenced') AND o.observation_key=i.observation_key ORDER BY o.residence LIMIT 1) AS observation_json FROM discovery_intent i CROSS JOIN discovery_decision d ON d.observation_key=i.observation_key WHERE i.kind='identity_assign' AND i.state='receipt' AND json_extract(d.payload_json,'$.ownerIdentity.requestId')=i.idempotency_key ORDER BY answered_at DESC LIMIT ?";
// The current title and year of catalogue Films by TMDB movie id, through `film_external_id(scheme, value)`.
export const OWNER_ANSWER_FILMS_SQL="SELECT x.value AS tmdb_id, f.original_title AS original_title, m.year AS year, (SELECT d.value FROM film_dimension d WHERE d.film_id=f.id AND d.dimension='localization' AND d.status IN ('provisional','reviewed') AND d.value IS NOT NULL AND d.value<>'' ORDER BY CASE d.status WHEN 'reviewed' THEN 0 ELSE 1 END LIMIT 1) AS title FROM film_external_id x JOIN film f ON f.id=x.film_id LEFT JOIN film_metadata m ON m.film_id=f.id WHERE x.scheme='tmdb' AND x.value IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)";
export async function readOwnerAnswers(env,{limit}){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false};
 assertOpen(gate);
 const db=database(env),rows=await many(db,OWNER_ANSWERS_SQL,[limit+1]);
 const films=new Map();
 const ids=[...new Set(rows.slice(0,limit).map(row=>String(row.tmdb_id)))];
 if(ids.length)for(const film of await many(db,OWNER_ANSWER_FILMS_SQL,[JSON.stringify(ids)]))films.set(String(film.tmdb_id),{title:film.title||film.original_title||null,year:film.year??null});
 return {handled:true,gate,films,rows:rows.slice(0,limit),truncated:rows.length>limit};
}
// `context.together` packs the changes into shared batches (ADR 0330); the resolver leaves it unset and every change is its own batch. Such a list never
// throws after its first batch: a change it could not settle is in `unknown`, so the written ones are still reported. `context.beforeWrite(keys)` is asked
// before every batch; a reason it returns (also in `halted`) ends the list with the remaining changes untouched.
export async function writeDecisionDelta(env,changes,context={}){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 const entries=Object.entries(changes&&typeof changes==='object'?changes:{});
 if(entries.length>DECISION_DELTA_CAP)throw failed('discovery_bounded');
 const db=database(env);
 let gate=await readAuthority(env);
 assertOpen(gate);
 const written=[],skipped=[];
 const fenceState=entries.length?await fenceStatus(env):null;
 const historyWriter=context.writer||'resolver_chunk';
 // -> the unit of one change under the current generation, or null when it records nothing.
 const unitOf=async([key,change])=>{
  const next=change?.next;
  if(!next||typeof next!=='object'||Array.isArray(next))throw failed('discovery_conflict');
  const previous=change.previous&&typeof change.previous==='object'?change.previous:null;
  const expected=previous?await decisionHash(previous):null;
  const hash=await decisionHash(next);
  if(hash===expected){skipped.push({key,reason:'unchanged'});return null;}
  const kind=mediaKind(next),evidence=next.evidenceKey??null;
  const cas=expected==null?'NOT EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=?)':'EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND decision_hash=?)';
  const live=' AND EXISTS (SELECT 1 FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\' AND observation_key=? AND (? IS NULL OR evidence_key IS NULL OR evidence_key=?)) AND '+cas;
  const generation=gate.generation+1,at=new Date().toISOString();
  const payload=JSON.stringify(next);
  const evidenceRows=await decisionEvidence(env,key,next,hash,at,previous,{check:typeof change.check==='boolean'?change.check:undefined,payload,fenceState,historyWriter});
  return {entry:[key,change],key,expected,hash,evidence,guardSql:live,guardParams:[key,evidence,evidence,key,...(expected==null?[]:[expected])],statements:[
   ...evidenceRows.before,
   ['INSERT INTO discovery_decision_history (observation_key, revision, generation, written_at, writer, payload_json) SELECT ?, COALESCE((SELECT MAX(revision)+1 FROM discovery_decision_history WHERE observation_key=?),1), ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND decision_hash=?)',[key,key,generation,at,historyWriter,payload,key,hash]],
   ...evidenceRows.after,
   ['INSERT INTO discovery_decision (observation_key, programme_run_id, generation, status, attempts, evidence_key, terminal_reason, retry_at, tmdb_id, media_kind, film_id, decision_hash, payload_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(observation_key) DO UPDATE SET programme_run_id=excluded.programme_run_id, generation=excluded.generation, status=excluded.status, attempts=excluded.attempts, evidence_key=excluded.evidence_key, terminal_reason=excluded.terminal_reason, retry_at=excluded.retry_at, tmdb_id=excluded.tmdb_id, media_kind=excluded.media_kind, film_id=excluded.film_id, decision_hash=excluded.decision_hash, payload_json=excluded.payload_json',[key,gate.programmeRunId,generation,next.status??null,Number.isInteger(next.attempts)?next.attempts:null,evidence,next.terminalReason??null,next.retryAt??null,next.tmdbId==null?null:String(next.tmdbId),next.tmdbId==null?null:kind,next.filmId??null,hash,JSON.stringify(next)]],
   [FENCE_SQL,[]],
   ...assignedRowsDelete(key,previous,next),
  ]};
 };
 // One change in its own batch; a failed one is settled from the stored rows.
 const writeOne=async unit=>{
  const {key,expected,hash,evidence}=unit;
  try{
   await commitUnits(db,gate,lease,[unit]);
   gate={...gate,generation:gate.generation+1};
   written.push(key);
  }catch(error){
   try{
    const after=await readAuthority(env);
    assertOpen(after);
    const stored=await one(db,'SELECT decision_hash FROM discovery_decision WHERE observation_key=?',[key]);
    if(stored?.decision_hash===hash){gate=after;written.push(key);return;}
    const observation=await one(db,'SELECT evidence_key FROM discovery_observation WHERE source_key=\'active\' AND residence=\'active\' AND observation_key=?',[key]);
    if(!observation){gate=after;skipped.push({key,reason:'observation_gone'});return;}
    if(evidence!=null&&observation.evidence_key!=null&&observation.evidence_key!==evidence){gate=after;skipped.push({key,reason:'evidence_changed'});return;}
    if((stored?.decision_hash??null)!==expected){gate=after;skipped.push({key,reason:'conflict'});return;}
    throw error.code?error:failed('discovery_unavailable',error);
   }catch(secondary){throw keepFirstFailure(secondary,error);}
  }
 };
 if(!context.together){
  for(const entry of entries){const unit=await unitOf(entry);if(unit)await writeOne(unit);}
  return {written,skipped};
 }
 const units=[];
 for(const entry of entries){const unit=await unitOf(entry);if(unit)units.push(unit);}
 const unknown=[],errors=new Map();let halted=null;
 for(const chunk of packUnits(units)){
  try{
   // Planned again for the generation the earlier batches left.
   const current=[];for(const unit of chunk){const planned=await unitOf(unit.entry);if(planned)current.push(planned);}
   if(halted=await askBeforeWrite(context.beforeWrite,current.map(unit=>unit.key)))break;
   if(current.length>1){
    try{await commitUnits(db,gate,lease,current);gate={...gate,generation:gate.generation+1};written.push(...current.map(unit=>unit.key));continue;}
    catch{gate=await readAuthority(env);assertOpen(gate);}
   }
   for(const unit of current){
    if(current.length>1&&(halted=await askBeforeWrite(context.beforeWrite,[unit.key])))break;
    try{const planned=current.length>1?await unitOf(unit.entry):unit;if(planned)await writeOne(planned);}
    catch(error){unknown.push(unit.key);errors.set(unit.key,error);try{gate=await readAuthority(env);assertOpen(gate);}catch{/* the next batch is refused by its own fence */}}
   }
   if(halted)break;
  }catch(error){
   for(const {key} of chunk)if(!written.includes(key)&&!unknown.includes(key)&&!skipped.some(item=>item.key===key)){unknown.push(key);errors.set(key,error);}
  }
 }
 return {written,skipped,unknown,errors,halted};
}
// The caller's condition before one write batch: null to write, else the reason not to. A failed check writes nothing.
async function askBeforeWrite(beforeWrite,keys){
 if(!beforeWrite)return null;
 try{return await beforeWrite(keys);}catch{return 'storage_unavailable';}
}
// ADR 0142 decisions 4 and 5. One assigned row per eligible slot of a verified observation, inserted into the existing `published_epg_show` by a statement that writes only if
// every guard still holds inside that statement: the published authority is `d1` / `open` and points at `P`; the stored decision of the observation is `verified`, a movie,
// has that TMDB id and the exact hash the writer read; the observation is an active, current observation of `P`; the Film has a record in `P` (a `programme` member, or the
// catalog id `tmdb_<id>` with a current admission); and no row of any Film holds the slot. The coordinates are copied from the observation's slot row. The batch runs under the
// Discovery lease and fence: it moves `discovery_authority.generation` and never the published generation, the document or the members.
export const SOURCE_REFS_PROBE_SQL="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_show' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%' AND sql LIKE '%canonical_film_id%')+(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_stage_row' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%') AS n";
// AIR-846 (review P1): `source_lid` is a typed Letterboxd id, never a membership fact. It is set only when the assigned Film's id is a member id of the Letterboxd grammar (the same rule as
// `memberSourceRefs` of `src/published-epg.js`: alphanumeric, so `tmdb_<n>` and any other id with a separator is never a LID); otherwise it stays NULL and only `source_tmdb` is recorded.
export const SOURCE_LID_GRAMMAR=/^[A-Za-z0-9]+$/;
const evidencedLid=(isMember,film)=>isMember&&SOURCE_LID_GRAMMAR.test(String(film))?String(film):null;
// AIR-848 / ADR 0248 decisions 3, 4, 5 and 12; AIR-861 retired the rollout setting and the legacy Film-record test. Two separate things, never one predicate:
//  1. ELIGIBILITY (decisions 3 and 4), decided when the verified decision's references are RESOLVED: a verified decision is assignable exactly when the shared resolver settles its references (the verified
//     TMDB id, and the member Letterboxd id when the Film is a programme member) to ONE canonical Film.
//  2. ATTACHMENT (decision 5), decided inside the statement: `canonical_film_id = CASE WHEN every capture of the plan still passes its full guard THEN survivor ELSE NULL`. The guard is NOT in the WHERE: an identity that
//     moved between the resolution and the write writes the row with NULL (the binder attaches it later), it never loses the slot and never aborts the batch.
// Both need the typed columns (migration 0069) and the binding module. Without either NOTHING is assigned (fail closed): a row without its source references is never written.
// The stored row keeps the LEGACY STORAGE KEY contract (`storageKey`: the member Letterboxd id, else `tmdb_<n>`); the decision's own `film_id` is only what the decision guard compares. The binding module is bundled AFTER
// this one, so it is reached late (`availabilityBindingApi()` in the Worker, `context.availabilityBinding` offline) and never at module evaluation.
// ADR 0142 decision 4 (unchanged): the slot coordinates are copied from the observation's slot row, the address and uniqueness guard it, and the batch never moves the published generation.
export const SLOT_INSERT_SQL="INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason, source_lid, source_tmdb, canonical_film_id) SELECT ?, ?, s.channel_id, s.start_ms, s.end_ms, s.channel, NULL, 'discovery', ?, ?, ?, CASE WHEN (SELECT ok FROM g)=1 THEN ? ELSE NULL END FROM discovery_observation o JOIN discovery_observation_show s ON s.source_key=o.source_key AND s.observation_key=o.observation_key WHERE o.source_key='active' AND o.residence='active' AND o.seen_in_latest=1 AND o.programme_run_id=? AND o.observation_key=? AND s.channel_id=? AND s.start_ms=? AND s.end_ms IS ? AND EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND programme_run_id=?) AND EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND status='verified' AND media_kind='movie' AND tmdb_id=? AND decision_hash=? AND film_id=?) AND NOT EXISTS (SELECT 1 FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id=? AND channel_id=? AND start_ms=?)";
const boundSqlMemo=new WeakMap();
export function boundSlotInsertSql(binding){
 let sql=boundSqlMemo.get(binding);
 if(sql)return sql;
 sql='WITH g(ok) AS MATERIALIZED (SELECT CASE WHEN '+binding.singlePlanValiditySql('?')+' THEN 1 ELSE 0 END) '+SLOT_INSERT_SQL;
 boundSqlMemo.set(binding,sql);
 return sql;
}
const bindingOf=context=>context?.availabilityBinding||(typeof availabilityBindingApi==='function'?availabilityBindingApi():null);
// The binding module, only when the typed columns are present; otherwise null and the caller writes nothing.
async function typedBinding(db,context){
 if((await readSchemaFact(db,'published_epg.source_refs',async()=>Number((await one(db,SOURCE_REFS_PROBE_SQL))?.n),n=>n===2))!==2)return null;
 return bindingOf(context)||null;
}
// The reference tuple of an assigned row: the Letterboxd id only for a programme member, the verified TMDB id always.
export const slotTuple=(isMember,film,tmdb)=>({lid:evidencedLid(isMember,film),tmdb:String(tmdb)});
// The legacy storage key of the row: the member's Letterboxd id, else `tmdb_<n>` (never the decision's film id when that is neither).
export const storageKeyOf=(isMember,film,tmdb)=>isMember?String(film):'tmdb_'+String(tmdb);
// The ACTUAL bound slot statement (SQL plus its real parameters) is measured by `slotStatementFits` before it is submitted.
async function resolveSlotTuples(env,binding,tuples){
 const out=new Map();
 if(!binding||!tuples.length)return out;
 try{
  const {attached}=await binding.resolveAttachments(env,tuples);
  for(const item of attached){
   const plan=binding.singlePlan(item);
   if(plan===null)continue;                                              // a plan that cannot fit alone: the tuple is not resolved, nothing oversize is ever sent
   out.set(JSON.stringify([item.lid??null,item.tmdb??null]),{survivor:item.survivor,plan});
  }
 }catch{/* an unreadable resolver is no resolution, never an abort */}
 return out;
}
const tupleId=tuple=>JSON.stringify([tuple.lid??null,tuple.tmdb??null]);
// A bound slot statement is submitted only when its actual encoded size is within the cap; otherwise the slot is deferred (not written, nothing aborts, every fence unchanged) and counted `statement_deferred`.
const slotStatementFits=(statement,binding)=>binding.statementBytes(statement)<=binding.ATTACH_STATEMENT_BYTES;
const SLOT_BATCH=STATEMENT_CAP-2;
// `key` is the observation key, `film` the STORAGE key of the row; `refs.decisionFilm` is the decision's film id for the decision guard.
// ADR 0333 decision 13: `answers` (the guard of the owner's corrections, or null while there is none) makes the insert refuse when a press is newer than the one the slots were checked against.
function slotInsert(run,film,key,tmdb,hash,slot,refs,answers){
 const params=[refs.bound.plan,run,film,key,refs.lid,tmdb,refs.bound.survivor,run,key,slot.channelId,slot.startMs,slot.endMs,run,key,tmdb,hash,refs.decisionFilm,run,slot.channelId,slot.startMs];
 return answers?[boundSlotInsertSql(refs.binding)+' AND NOT EXISTS (SELECT 1 FROM airing_press WHERE seq>?)',[...params,answers.newest]]:[boundSlotInsertSql(refs.binding),params];
}
// AIR-579. The rows an observation key holds in the published run, read at ITS OWN slot coordinates. The caller only ever looks up its own slots
// (`channel:start`), so selecting by `start_ms` over the existing `(programme_run_id, start_ms)` index returns every row it can use, while the former
// `programme_run_id` + `basis` + `match_reason` statement had no usable index and walked every row of the run (about 20 k) per call, twice per observation.
// The `basis` and `match_reason` predicates are kept, so the map holds exactly the rows of the former statement that lie at these start times.
// A list of keys (one bound JSON parameter) answers a map keyed by observation and coordinates.
export async function heldSlotRows(db,run,key,slots){
 const several=Array.isArray(key),starts=[...new Set(slots.map(slot=>slot.startMs))],held=new Map();
 for(let index=0;index<starts.length;index+=BIND_CAP-3){
  const chunk=starts.slice(index,index+BIND_CAP-3);
  for(const item of await many(db,"SELECT "+(several?'match_reason, ':'')+"channel_id, start_ms, film_id FROM published_epg_show WHERE programme_run_id=? AND basis='discovery' AND match_reason"+(several?' IN (SELECT value FROM json_each(?))':'=?')+" AND start_ms IN ("+marks(chunk.length)+")",[run,several?JSON.stringify(key):key,...chunk]))held.set((several?item.match_reason+'|':'')+item.channel_id+':'+item.start_ms,item.film_id);
 }
 return held;
}
export async function assignObservationSlots(env,spec,context={}){
 return (await assignSlotsMany(env,[spec],context))[0];
}
// The one attachment of verified observations to their showings, for a list (ADR 0330): set reads, then the same guarded insert per slot in fenced batches of
// `SLOT_BATCH`. The budget hooks (`shouldStop`, `beforeBatch`, `timedCommit`) are those of the first spec. -> one result per spec.
export async function assignSlotsMany(env,specs,context={}){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 const db=database(env);
 const jobs=specs.map(spec=>({spec,key:String(spec?.observationKey??''),result:{assigned:[],skipped:[],outcomes:{assigned:0,present:0,evidence_drift:0,slot_taken:0,film_absent:0,stale_run:0,decision_changed:0,observation_inactive:0,slot_absent:0,statement_deferred:0},reason:null},done:false}));
 const results=()=>jobs.map(job=>job.result);
 const stop=(job,reason,outcome=reason)=>{if(outcome)job.result.outcomes[outcome]++;job.result.reason=reason;job.done=true;};
 const open=()=>jobs.filter(job=>!job.done);
 if(!jobs.length)return results();
 let gate=await readAuthority(env);
 assertOpen(gate);
 const published=await one(db,"SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'");
 const run=published?.programme_run_id??null;
 for(const job of jobs)if(!run||(job.spec.programmeRunId&&job.spec.programmeRunId!==run))stop(job,'stale_run');
 if(!open().length)return results();
 const keyed=async sql=>new Map((await many(db,sql,[JSON.stringify(open().map(job=>job.key))])).map(row=>[row.observation_key,row]));
 const rows=await keyed('SELECT observation_key, payload_json, decision_hash, status, media_kind, tmdb_id, film_id FROM discovery_decision WHERE observation_key IN (SELECT value FROM json_each(?))');
 for(const job of open()){
  const row=rows.get(job.key);
  let decision=null;
  try{decision=row?JSON.parse(row.payload_json):null;}catch{decision=null;}
  if(!row||!decision||row.status!=='verified'||row.media_kind!=='movie'||!row.film_id||!row.tmdb_id){stop(job,'decision_changed');continue;}
  // AIR-697: a targeted caller binds the Film it selected the observation for; a decision that now names another Film assigns nothing.
  if(job.spec.expectedFilmId!==undefined&&String(row.film_id)!==String(job.spec.expectedFilmId)){stop(job,'decision_changed');continue;}
  Object.assign(job,{decision,hash:row.decision_hash,film:String(row.film_id),tmdb:String(row.tmdb_id)});
 }
 if(!open().length)return results();
 const observations=await keyed("SELECT observation_key, confirmed_tmdb_id, payload_json, programme_run_id, seen_in_latest FROM discovery_observation WHERE source_key='active' AND residence='active' AND observation_key IN (SELECT value FROM json_each(?))");
 for(const job of open()){
  job.observation=observations.get(job.key);
  if(!job.observation||job.observation.seen_in_latest!==1){stop(job,'observation_inactive');continue;}
  if(job.observation.programme_run_id!==run)stop(job,'stale_run');
 }
 if(!open().length)return results();
 const members=new Set((await many(db,"SELECT film_id FROM published_epg_member WHERE programme_run_id=? AND kind='programme' AND film_id IN (SELECT value FROM json_each(?))",[run,JSON.stringify([...new Set(open().map(job=>job.film))])])).map(row=>String(row.film_id)));
 const binding=await typedBinding(db,context);
 if(!binding){for(const job of open())stop(job,'source_refs_unavailable',null);return results();}
 const shows=await many(db,"SELECT observation_key, channel_id, start_ms, end_ms FROM discovery_observation_show WHERE source_key='active' AND observation_key IN (SELECT value FROM json_each(?)) ORDER BY observation_key, ordinal",[JSON.stringify(open().map(job=>job.key))]);
 for(const job of open())job.slots=shows.filter(item=>item.observation_key===job.key).map(item=>({channelId:item.channel_id,startMs:item.start_ms,endMs:item.end_ms}));
 const held=await heldSlotRows(db,run,open().map(job=>job.key),open().flatMap(job=>job.slots));
 // ADR 0333 decision 13: an airing with a live answer of the owner is occupied.
 const corrections=context.airingCorrection||(typeof AiringCorrection!=='undefined'?AiringCorrection:null);
 const answers=corrections?await corrections.discoveryGuard(db,open().map(job=>job.key)):null;
 for(const job of open()){
  let payload=null;try{payload=job.observation.payload_json?JSON.parse(job.observation.payload_json):null;}catch{payload=null;}
  const confirmation=payload&&Array.isArray(payload.confirmedSlots)?payload:{confirmedTmdbId:job.observation.confirmed_tmdb_id};
  // The typed Letterboxd id and the storage key come from the ACTUAL programme membership of the decision's film, and duplicate detection uses that same storage key.
  job.isMember=members.has(job.film);
  job.storage=storageKeyOf(job.isMember,job.film,job.tmdb);
  job.pending=[];
  for(const slot of job.slots){
   if(held.get(job.key+'|'+slot.channelId+':'+slot.startMs)===job.storage){job.result.outcomes.present++;continue;}
   if(!slotEligibility(job.decision,{start:slot.startMs,end:slot.endMs},slotScanConfirmation(confirmation,{channelId:slot.channelId,start:slot.startMs})).eligible){job.result.outcomes.evidence_drift++;job.result.skipped.push({channelId:slot.channelId,startMs:slot.startMs,reason:'evidence_drift',minutes:slotMinutes(slot.startMs,slot.endMs)});continue;}
   if(answers?.holds(job.key,slot)){job.result.outcomes.slot_taken++;job.result.skipped.push({channelId:slot.channelId,startMs:slot.startMs,reason:'slot_taken'});continue;}
   job.pending.push(slot);
  }
  if(!job.pending.length)job.done=true;
 }
 if(!open().length)return results();
 // ELIGIBILITY is the shared resolver's verdict alone.
 for(const job of open())job.tuple=slotTuple(job.isMember,job.film,job.tmdb);
 const resolved=await resolveSlotTuples(env,binding,[...new Map(open().map(job=>[tupleId(job.tuple),job.tuple])).values()]);
 // The ACTUAL statements (SQL plus real parameters) are built here and a slot whose statement does not fit the cap is deferred, not written.
 const built=[],writable=[];
 for(const job of open()){
  const bound=resolved.get(tupleId(job.tuple))||null;
  if(bound===null){job.result.outcomes.film_absent+=job.pending.length;for(const slot of job.pending)job.result.skipped.push({channelId:slot.channelId,startMs:slot.startMs,reason:'film_absent'});stop(job,'film_absent',null);continue;}
  const refs={lid:job.tuple.lid,bound,binding,decisionFilm:job.film};
  for(const slot of job.pending){
   const statement=slotInsert(run,job.storage,job.key,job.tmdb,job.hash,slot,refs,answers);
   if(!slotStatementFits(statement,binding)){job.result.outcomes.statement_deferred++;job.result.skipped.push({channelId:slot.channelId,startMs:slot.startMs,reason:'statement_deferred'});continue;}
   built.push(statement);writable.push({job,slot});
  }
 }
 const spec=specs[0];
 const budgetStop=typeof spec.shouldStop==='function'?spec.shouldStop:()=>false;
 const timed=typeof spec.timedCommit==='function'?spec.timedCommit:write=>write();
 const sent=[];
 const stopped=()=>{for(const job of open())job.result.reason='stopped';return results();};
 for(let index=0;index<built.length;index+=SLOT_BATCH){
  if(budgetStop())return stopped();
  if(typeof spec.beforeBatch==='function')await spec.beforeBatch();
  if(budgetStop())return stopped();
  await timed(()=>commit(db,[
   fence(gate,lease,PROGRAMME_GUARD),
   [FENCE_SQL,[]],
   ...built.slice(index,index+SLOT_BATCH),
  ]));
  gate={...gate,generation:gate.generation+1};
  sent.push(...writable.slice(index,index+SLOT_BATCH));
 }
 if(!sent.length)return results();
 const after=await heldSlotRows(db,run,[...new Set(sent.map(item=>item.job.key))],sent.map(item=>item.slot));
 for(const {job,slot} of sent){
  if(after.get(job.key+'|'+slot.channelId+':'+slot.startMs)===job.storage){job.result.outcomes.assigned++;job.result.assigned.push({channelId:slot.channelId,startMs:slot.startMs});continue;}
  const holder=await one(db,'SELECT film_id FROM published_epg_show WHERE programme_run_id=? AND channel_id=? AND start_ms=?',[run,slot.channelId,slot.startMs]);
  if(holder){job.result.outcomes.slot_taken++;job.result.skipped.push({channelId:slot.channelId,startMs:slot.startMs,reason:'slot_taken'});continue;}
  const live=await one(db,"SELECT end_ms FROM discovery_observation_show WHERE source_key='active' AND observation_key=? AND channel_id=? AND start_ms=?",[job.key,slot.channelId,slot.startMs]);
  const reason=(!live||live.end_ms!==slot.endMs)?'slot_absent':'decision_changed';
  job.result.outcomes[reason]++;job.result.skipped.push({channelId:slot.channelId,startMs:slot.startMs,reason});
 }
 return results();
}
// AIR-523. Batched replay of the assigned rows of a NEW programme generation. `assignObservationSlots` costs about ten sequential D1 round trips for one
// observation, so the replay that rode on the 38-key `touches` page restored a few dozen observations per chunk while a new run holds thousands of
// verified ones (17 Nov 2026: 8 531 verified, 3 assigned). This function selects only observations that still have a slot no row holds, reads the
// page's decisions, shows, members and admissions in a handful of queries, decides eligibility with the same pure rule, and writes the rows through the
// SAME guarded statement (`slotInsert`) in fenced batches of `SLOT_BATCH`. Every guard of decision 4 is still evaluated inside each statement; the
// JavaScript side is only a prefilter, so a stale read can cost a skipped row, never a wrong one. Slot coordinates are copied from the current run's
// observation rows, never from an earlier run. `after` is a key cursor that wraps; `complete` means the circle of keys was covered.
// AIR-535: the page is capped by BIND_CAP, because the slots and count queries bind every key plus the run.
// AIR-1005: the reads of a page that depend only on its keys (free slots, members, admissions, the count before the write) are ONE D1 batch, and the availability probe is read once per call. A page is then the
// select, that batch, the resolver's waves, one batch per 38 rows and the count after: 16 round trips on the production shape (96 observations, 182 rows) instead of 48.
// Three ways a pass ends before the lap does, named in `stopReason`: `time_slice` (`shouldStop`), `page_cap` (`maxPages`) and `persist_limit` (`firstPageStop`, the caller's hard deadline). The FIRST page of a call
// is bounded by `firstPageStop` alone, so a page slower than the slice is still written and the cursor moves; without it a slow D1 read the same page in every chunk and threw it away. `discarded` counts pages that were
// read, had rows to write and wrote none.
export const REPLAY_PAGE=BIND_CAP-4;
export const REPLAY_SELECT_SQL="SELECT o.observation_key, o.confirmed_tmdb_id, o.payload_json AS observation_json, d.payload_json AS decision_json, d.decision_hash, d.tmdb_id, d.film_id FROM discovery_observation o JOIN discovery_decision d ON d.observation_key=o.observation_key WHERE o.source_key='active' AND o.residence='active' AND o.seen_in_latest=1 AND o.programme_run_id=? AND d.status='verified' AND d.media_kind='movie' AND d.film_id IS NOT NULL AND d.tmdb_id IS NOT NULL AND o.observation_key>? AND EXISTS (SELECT 1 FROM discovery_observation_show s WHERE s.source_key='active' AND s.observation_key=o.observation_key AND NOT EXISTS (SELECT 1 FROM published_epg_show p INDEXED BY published_epg_show_by_generation WHERE p.programme_run_id=? AND p.channel_id=s.channel_id AND p.start_ms=s.start_ms)) ORDER BY o.observation_key LIMIT ?";
const marks=count=>Array.from({length:count},()=>'?').join(',');
export const replaySlotsSql=count=>"SELECT s.observation_key, s.channel_id, s.start_ms, s.end_ms FROM discovery_observation_show s WHERE s.source_key='active' AND s.observation_key IN ("+marks(count)+") AND NOT EXISTS (SELECT 1 FROM published_epg_show p INDEXED BY published_epg_show_by_generation WHERE p.programme_run_id=? AND p.channel_id=s.channel_id AND p.start_ms=s.start_ms) ORDER BY s.observation_key, s.ordinal";
// AIR-535. Bounded, generation-scoped coverage of the replay: `assigned` is every Discovery row the published run holds now (including rows written by earlier chunks and by the
// per-observation path), `verifiedSlots` is the number of slots of verified current observations, an UPPER BOUND of what `slotEligibility` can finally assign (drift, a Film with no
// record and a slot held by another Film stay inside it). One statement over the existing indexes, no row is returned; a reader gets a lower bound of coverage, never an estimate.
export const REPLAY_COVERAGE_SQL="SELECT (SELECT COUNT(*) FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id=? AND basis='discovery') AS assigned, (SELECT COUNT(*) FROM discovery_observation o JOIN discovery_decision d ON d.observation_key=o.observation_key JOIN discovery_observation_show s ON s.source_key='active' AND s.observation_key=o.observation_key WHERE o.source_key='active' AND o.residence='active' AND o.seen_in_latest=1 AND o.programme_run_id=? AND d.status='verified' AND d.media_kind='movie' AND d.film_id IS NOT NULL AND d.tmdb_id IS NOT NULL) AS verified_slots";
export async function replayCoverage(env,programmeRunId){
 if(!programmeRunId)return null;
 try{
  const row=await one(database(env),REPLAY_COVERAGE_SQL,[programmeRunId,programmeRunId]);
  return row?{assigned:Number(row.assigned)||0,verifiedSlots:Number(row.verified_slots)||0}:null;
 }catch{return null;}
}
export const replayHeldSql=count=>"SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id=? AND basis='discovery' AND match_reason IN ("+marks(count)+")";
// The pace of one replay or binder call: `next()` before a page, `stop()` inside one. The first page answers to the hard deadline `firstPageStop` only (the slice when the caller gives none), every later page to the
// slice `shouldStop` and to `maxPages`. The reason a pass stopped is kept in `result.stopReason`; a pass that ends its lap leaves it null.
function passPace(spec,result){
 const slice=typeof spec.shouldStop==='function'?spec.shouldStop:()=>false;
 const hard=typeof spec.firstPageStop==='function'?spec.firstPageStop:null;
 const maxPages=Number.isInteger(spec.maxPages)&&spec.maxPages>0?spec.maxPages:Infinity;
 const spent=first=>{const stopped=(first&&hard?hard:slice)();if(stopped)result.stopReason=first&&hard?'persist_limit':'time_slice';return stopped;};
 return {
  next(){if(result.pages>=maxPages){result.stopReason='page_cap';return false;}return !spent(result.pages===0);},
  stop:()=>spent(result.pages<=1),
 };
}
export async function replayUnassignedSlots(env,spec={},context={}){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 const db=database(env);
 const limit=Math.max(1,Math.min(REPLAY_PAGE,Number.isInteger(spec.limit)&&spec.limit>0?spec.limit:REPLAY_PAGE));
 const startAfter=typeof spec.after==='string'?spec.after:'';
 const timed=typeof spec.timedCommit==='function'?spec.timedCommit:write=>write();
 const beforeBatch=typeof spec.beforeBatch==='function'?spec.beforeBatch:null;
 const outcomes={assigned:0,present:0,evidence_drift:0,film_absent:0,guard_skipped:0,statement_deferred:0};
 const result={observations:0,pages:0,discarded:0,stopReason:null,after:startAfter,complete:false,stale:false,outcomes,drifts:[]};
 const pace=passPace(spec,result);
 let gate=await readAuthority(env);
 assertOpen(gate);
 const published=await one(db,"SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'");
 const run=published?.programme_run_id??null;
 if(!run||(spec.programmeRunId&&spec.programmeRunId!==run)){result.stale=true;result.complete=true;return result;}
 const binding=await typedBinding(db,context);
 // Fail closed: nothing is written, the cursor stays and the lap is neither complete nor marked.
 if(!binding){result.refused=true;return result;}
 let cursor=startAfter;
 while(pace.next()){
  if(typeof spec.beforePage==='function')await spec.beforePage({page:result.pages,after:cursor});
  const rows=await many(db,REPLAY_SELECT_SQL,[run,cursor,run,limit]);
  result.pages++;
  // A lap starts at the first key (the cursor is run-scoped and reset when a lap ends), so the end of the key space ends the lap. Wrapping back to the
  // first key would scan the observations that can never be assigned (evidence drift, a Film with no record) a second time in the same lap.
  if(!rows.length){cursor='';result.complete=true;break;}
  const keys=rows.map(row=>row.observation_key);
  const films=[...new Set(rows.map(row=>String(row.film_id)))];
  const heldRead=[replayHeldSql(keys.length),[run,...keys]];
  // Independent reads of the page's keys, one round trip. The Discovery lease holder is the only writer of `discovery` rows, so the count taken here is the count before this page's own writes.
  const [slotRows,memberRows,heldRows]=await manyTogether(db,[
   [replaySlotsSql(keys.length),[...keys,run]],
   ["SELECT film_id FROM published_epg_member WHERE programme_run_id=? AND kind='programme' AND film_id IN ("+marks(films.length)+")",[run,...films]],
   heldRead,
  ]);
  const freeSlots=new Map();
  for(const item of slotRows){const list=freeSlots.get(item.observation_key)||[];list.push({channelId:item.channel_id,startMs:item.start_ms,endMs:item.end_ms});freeSlots.set(item.observation_key,list);}
  const members=new Set(memberRows.map(item=>String(item.film_id)));
  // One resolution of the page's distinct reference tuples (shared statement budget); a tuple the resolver does not settle assigns nothing.
  const tuples=new Map();
  // ACTUAL programme membership gives the typed Letterboxd id and the storage key.
  for(const row of rows){const tuple=slotTuple(members.has(String(row.film_id)),String(row.film_id),row.tmdb_id);tuples.set(tupleId(tuple),tuple);}
  const resolvedTuples=await resolveSlotTuples(env,binding,[...tuples.values()]);
  // ADR 0333 decision 13: the replay is the other writer of assigned rows, so it asks the same guard as the attachment, once per page.
  const corrections=context.airingCorrection||(typeof AiringCorrection!=='undefined'?AiringCorrection:null);
  const answers=corrections?await corrections.discoveryGuard(db,keys):null;
  const statements=[];
  for(const row of rows){
   result.observations++;
   const film=String(row.film_id),tmdb=String(row.tmdb_id),key=row.observation_key;
   let decision=null;try{decision=JSON.parse(row.decision_json);}catch{decision=null;}
   if(!decision)continue;
   let payload=null;try{payload=row.observation_json?JSON.parse(row.observation_json):null;}catch{payload=null;}
   const confirmation=payload&&Array.isArray(payload.confirmedSlots)?payload:{confirmedTmdbId:row.confirmed_tmdb_id};
   const free=freeSlots.get(key)||[];
   for(const slot of free){
    if(!slotEligibility(decision,{start:slot.startMs,end:slot.endMs},slotScanConfirmation(confirmation,{channelId:slot.channelId,start:slot.startMs})).eligible){outcomes.evidence_drift++;if(result.drifts.length<500&&Number.isFinite(slotMinutes(slot.startMs,slot.endMs)))result.drifts.push({key,minutes:slotMinutes(slot.startMs,slot.endMs)});continue;}
    // Eligibility is the resolver's verdict alone; the row keeps the legacy storage key.
    const isMember=members.has(film),tuple=slotTuple(isMember,film,tmdb),resolved=resolvedTuples.get(tupleId(tuple))||null;
    if(resolved===null){outcomes.film_absent++;continue;}
    if(answers?.holds(key,slot)){outcomes.guard_skipped++;continue;}                    // the owner detached this airing: it is occupied
    const statement=slotInsert(run,storageKeyOf(isMember,film,tmdb),key,tmdb,row.decision_hash,slot,{lid:tuple.lid,bound:resolved,binding,decisionFilm:film},answers);
    if(!slotStatementFits(statement,binding)){outcomes.statement_deferred++;continue;}      // the ACTUAL statement does not fit the cap: deferred, not written
    statements.push(statement);
   }
  }
  // The reads above may have used the replay slice up: a page with rows to write that has no time left writes nothing and keeps the cursor where the page began (never the first page, see `passPace`).
  if(statements.length&&pace.stop()){result.discarded++;break;}
  // Rows the statements actually wrote are counted from the table, not from the statements sent: a guard inside a statement may skip it.
  const heldBefore=Number(heldRows[0]?.n||0);
  let stopped=false,sent=0;
  for(let index=0;index<statements.length;index+=SLOT_BATCH){
   if(pace.stop()){stopped=true;break;}
   if(beforeBatch)await beforeBatch();
   const group=statements.slice(index,index+SLOT_BATCH);
   await timed(()=>commit(db,[fence(gate,lease,' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1)'),[FENCE_SQL,[]],...group]));
   gate={...gate,generation:gate.generation+1};
   sent+=group.length;
  }
  if(sent){
   const written=Math.max(0,Number((await one(db,...heldRead))?.n||0)-heldBefore);
   outcomes.assigned+=Math.min(written,sent);outcomes.guard_skipped+=Math.max(0,sent-written);
  }
  if(stopped){if(!sent)result.discarded++;break;}
  cursor=keys[keys.length-1];
  if(rows.length<limit){cursor='';result.complete=true;break;}
 }
 result.after=cursor;
 return result;
}
// AIR-976 / ADR 0267 decision 2. The durable, write-once mark that the pinned run has completed its own first actual Discovery replay lap. Written by the Discovery cheap pass under its lease
// and fences, only for the run the published authority points at (`d1`, `open`) AND the run the lease and the Discovery authority are bound to, and only once: `discovery_replayed_at IS NULL` keeps the
// first value. A repeat, an off-pin call, an uncertified run (the ADR 0175 certificate, when its column exists) or an absent column is decided by READS and writes nothing at all, not even the generation
// fence; only the real transition runs the atomic fence batch. It never clears the mark and writes nothing else.
export const REPLAYED_MARK_PRESENT_SQL="SELECT (SELECT COUNT(*) FROM pragma_table_info('published_epg_generation') WHERE name='discovery_replayed_at') AS mark, (SELECT COUNT(*) FROM pragma_table_info('published_epg_authority') WHERE name='finalized_run_id') AS cert";
export const REPLAYED_STATE_SQL="SELECT g.discovery_replayed_at AS at, e.mode AS mode, e.cutover AS cutover, e.programme_run_id AS pinned, l.programme_run_id AS lease_run, a.programme_run_id AS authority_run FROM published_epg_generation g LEFT JOIN published_epg_authority e ON e.id=1 LEFT JOIN discovery_lease l ON l.id=1 LEFT JOIN discovery_authority a ON a.id=1 WHERE g.programme_run_id=?";
export const REPLAYED_MARK_SQL="UPDATE published_epg_generation SET discovery_replayed_at=? WHERE programme_run_id=? AND discovery_replayed_at IS NULL AND programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open')";
// The replay lap of a chunk ended for real: the end of the key space, not a resting slice, not a stale or refused pass.
export function replayLapEnded(result){return !!result&&result.complete===true&&result.skipped!==true&&result.stale!==true&&result.refused!==true;}
export async function markRunReplayed(env,spec={},context={}){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 const run=spec.programmeRunId;
 if(!run)return {marked:false,reason:'no_run'};
 const db=database(env);
 const probe=await one(db,REPLAYED_MARK_PRESENT_SQL);
 if(Number(probe?.mark)!==1)return {marked:false,reason:'column_absent'};
 const state=await one(db,REPLAYED_STATE_SQL,[run]);
 if(!state)return {marked:false,reason:'no_run'};
 if(state.mode!=='d1'||state.cutover!=='open'||state.pinned!==run)return {marked:false,reason:'not_pinned'};
 if(state.lease_run!==run||state.authority_run!==run)return {marked:false,reason:'lease_run'};
 if(Number(probe.cert)===1){
  const cert=await one(db,'SELECT finalized_run_id AS id FROM published_epg_authority WHERE id=1');
  if(cert?.id!==run)return {marked:false,reason:'not_certified'};
 }
 if(state.at)return {marked:false,reason:'already_marked',at:state.at};
 const gate=await readAuthority(env);
 assertOpen(gate);
 const stamp=typeof spec.at==='string'&&Number.isFinite(Date.parse(spec.at))?spec.at:new Date().toISOString();
 await commit(db,[fence(gate,lease,' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1) AND programme_run_id=?',[run]),[FENCE_SQL,[]],[REPLAYED_MARK_SQL,[stamp,run]]]);
 const stored=await one(db,'SELECT discovery_replayed_at AS at FROM published_epg_generation WHERE programme_run_id=?',[run]);
 return {marked:stored?.at===stamp,at:stored?.at??null,reason:stored?.at===stamp?null:'not_marked'};
}
// AIR-848 / ADR 0248 decisions 4, 5 and 12. The late attachment: rows the published run holds with typed references and NO canonical Film (`canonical_film_id IS NULL`) are attached when the shared resolver now settles
// their reference tuple. It runs in the existing cheap pass on the run the published authority points at, pages by keyset over the partial unbound indexes (a TMDB phase, then a Letterboxd-only phase) and writes
// ONLY `canonical_film_id = survivor WHERE canonical_film_id IS NULL`: never a reassignment, never an unbind (no NULL is ever written), never a slot, decision, title or Film. Each statement carries the plan of its tuple
// and writes only while every capture of it still passes the full guard and the authority still points at the run. Inert (`inert: true`, nothing written) unless the typed columns are present and the binding module is in scope. `after` is `tmdb:<value>` | `lid:<value>` | '' (start); `complete` means the lap ended.
export const BIND_PAGE=16;
export const BIND_TMDB_KEYS_SQL="SELECT source_tmdb AS ref FROM published_epg_show WHERE programme_run_id=? AND canonical_film_id IS NULL AND source_tmdb IS NOT NULL AND source_tmdb>? GROUP BY source_tmdb ORDER BY source_tmdb LIMIT ?";
export const BIND_LID_KEYS_SQL="SELECT source_lid AS ref FROM published_epg_show WHERE programme_run_id=? AND canonical_film_id IS NULL AND source_lid IS NOT NULL AND source_tmdb IS NULL AND source_lid>? GROUP BY source_lid ORDER BY source_lid LIMIT ?";
const bindTuplesSql=count=>"SELECT DISTINCT source_tmdb, source_lid FROM published_epg_show WHERE programme_run_id=? AND canonical_film_id IS NULL AND source_tmdb IS NOT NULL AND source_tmdb IN ("+marks(count)+")";
const bindRemainingSql=(column,count)=>"SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id=? AND canonical_film_id IS NULL AND "+column+" IS NOT NULL"+(column==='source_lid'?" AND source_tmdb IS NULL":'')+" AND "+column+" IN ("+marks(count)+")";
export async function bindUnattachedRows(env,spec={},context={}){
 const result={inert:true,pages:0,discarded:0,stopReason:null,tuples:0,attached:0,unattached:0,oversize:0,written:0,after:'',complete:false,stale:false};
 const db=database(env);
 const binding=await typedBinding(db,context);
 if(!binding)return result;
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 result.inert=false;
 const limit=Math.max(1,Math.min(BIND_PAGE,Number.isInteger(spec.limit)&&spec.limit>0?spec.limit:BIND_PAGE));
 const pace=passPace(spec,result);
 const timed=typeof spec.timedCommit==='function'?spec.timedCommit:write=>write();
 const beforeBatch=typeof spec.beforeBatch==='function'?spec.beforeBatch:null;
 let gate=await readAuthority(env);
 assertOpen(gate);
 const published=await one(db,"SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'");
 const run=published?.programme_run_id??null;
 if(!run||(spec.programmeRunId&&spec.programmeRunId!==run)){result.stale=true;result.complete=true;return result;}
 const cursor=typeof spec.after==='string'&&/^(tmdb|lid):/.test(spec.after)?spec.after:'';
 let phase=cursor.startsWith('lid:')?'lid':'tmdb',after=cursor?cursor.slice(cursor.indexOf(':')+1):'';
 result.after=cursor;
 while(pace.next()){
  if(typeof spec.beforePage==='function')await spec.beforePage({page:result.pages,after:phase+':'+after});
  const refs=(await many(db,phase==='tmdb'?BIND_TMDB_KEYS_SQL:BIND_LID_KEYS_SQL,[run,after,limit])).map(item=>String(item.ref));
  result.pages++;
  if(refs.length){
   const column=phase==='tmdb'?'source_tmdb':'source_lid';
   const remainingRead=[bindRemainingSql(column,refs.length),[run,...refs]];
   // The page's tuples and its count before the write are independent reads: one round trip.
   const [remainingRows,tupleRows]=await manyTogether(db,[remainingRead,...(phase==='tmdb'?[[bindTuplesSql(refs.length),[run,...refs]]]:[])]);
   const tuples=phase==='tmdb'
    ?tupleRows.map(item=>({lid:item.source_lid==null?null:String(item.source_lid),tmdb:String(item.source_tmdb)}))
    :refs.map(ref=>({lid:ref,tmdb:null}));
   const remainingBefore=Number(remainingRows[0]?.n||0);
   let resolution={attached:[],unattached:tuples};
   try{resolution=await binding.resolveAttachments(env,tuples);}catch{resolution={attached:[],unattached:tuples};}
   result.tuples+=tuples.length;result.attached+=resolution.attached.length;result.unattached+=resolution.unattached.length;
   // A tuple whose plan or actual statement cannot fit the byte cap alone yields no statement (the rows stay unattached); nothing oversize is ever submitted.
   const built=resolution.attached.map(item=>binding.binderStatement(run,item));
   result.oversize+=built.filter(statement=>statement===null).length;
   const statements=built.filter(statement=>statement!==null);
   if(statements.length&&pace.stop()){result.discarded++;break;}
   for(let index=0;index<statements.length;index+=SLOT_BATCH){
    if(pace.stop()){if(!index)result.discarded++;return{...result,after:phase+':'+after};}
    if(beforeBatch)await beforeBatch();
    const group=statements.slice(index,index+SLOT_BATCH);
    await timed(()=>commit(db,[fence(gate,lease,' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1)'),[FENCE_SQL,[]],...group]));
    gate={...gate,generation:gate.generation+1};
   }
   if(statements.length)result.written+=Math.max(0,remainingBefore-Number((await one(db,...remainingRead))?.n||0));
   after=refs[refs.length-1];
  }
  if(refs.length<limit){
   if(phase==='tmdb'){phase='lid';after='';result.after='lid:';continue;}
   result.after='';result.complete=true;return result;
  }
  result.after=phase+':'+after;
 }
 return result;
}
// Admissions the chunk made or touched, in batches. Each batch is behind the lease and generation fence; a film whose
// identity (media kind and TMDB id) already belongs to another film id is refused, never merged. A refusal leaves the
// rows that landed before it in place and names the film ids that did not.
//
// AIR-422. A batch is one D1 round trip. Its films go out as multi-row upserts (as many rows as the bind cap allows), each
// followed by a fence that requires every row of it to have been written, so a row whose identity belongs to another film id
// fails the whole batch exactly as the single-row fence did. The batch is bounded by the statement cap, by the bytes of one
// upsert and by the bytes of the batch; a film larger than either goes alone. The authority is read once: every batch moves
// the generation by exactly one, so the next batch starts from the generation the previous one reached (`carried`), and the
// fence itself re-checks, atomically with the write, everything the read checked (mode d1, cutover open, the generation, the
// live lease of this run and a transfer that is not loading). Any refusal drops the carried generation and reads the
// authority again. A batch that cannot be applied whole is first checked for having landed (a lost response), then halved.
const ADMISSION_ROW_BINDS=8;
export const ADMISSION_ROWS_PER_UPSERT=Math.floor(BIND_CAP/ADMISSION_ROW_BINDS);
export const ADMISSION_UPSERT_BYTES=200000;
export const ADMISSION_BATCH_BYTES=400000;
const ADMISSION_INSERT='INSERT INTO discovery_admission (film_id, tmdb_id, media_kind, canonical_identity, observation_key, programme_run_id, generation, state, payload_json) VALUES ';
const ADMISSION_ROW='(?,?,?,?,?,?,?,\'current\',?)';
const ADMISSION_CONFLICT=' ON CONFLICT(film_id) DO UPDATE SET tmdb_id=excluded.tmdb_id, media_kind=excluded.media_kind, canonical_identity=excluded.canonical_identity, observation_key=excluded.observation_key, programme_run_id=excluded.programme_run_id, generation=excluded.generation, state=\'current\', payload_json=CASE WHEN json_extract(excluded.payload_json,\'$.poster\') LIKE \'https://%\' OR json_extract(discovery_admission.payload_json,\'$.poster\') IS NULL OR json_extract(discovery_admission.payload_json,\'$.poster\') NOT LIKE \'https://%\' THEN excluded.payload_json ELSE json_set(excluded.payload_json,\'$.poster\',json_extract(discovery_admission.payload_json,\'$.poster\')) END WHERE discovery_admission.tmdb_id=excluded.tmdb_id AND discovery_admission.media_kind=excluded.media_kind';
const ADMISSION_COUNT_FENCE='UPDATE discovery_cas SET ok=(changes()=?) WHERE id=1';
const ADMISSION_FENCE_SQL=' AND programme_run_id IS (SELECT programme_run_id FROM discovery_lease WHERE id=1) AND EXISTS (SELECT 1 FROM discovery_transfer WHERE id=1 AND state<>\'loading\')';
const ADMISSION_ENCODER=new TextEncoder();
const carriedGate=value=>value&&Number.isInteger(value.generation)&&(typeof value.programmeRunId==='string'||value.programmeRunId===null)?{generation:value.generation,programmeRunId:value.programmeRunId}:null;
// The films of `entries` from `from` that fit one batch: [{rows:[[filmId,film,json]],size}], and the index after the last one taken.
function admissionGroups(entries,from){
 const groups=[];let group=null,bytes=0,at=from;
 const upsertsPerBatch=Math.max(1,Math.floor((STATEMENT_CAP-2)/2));
 for(;at<entries.length;at++){
  const [filmId,film,json,size]=entries[at];
  const joins=!!group&&group.rows.length<ADMISSION_ROWS_PER_UPSERT&&group.size+size<=ADMISSION_UPSERT_BYTES;
  if(at>from&&(bytes+size>ADMISSION_BATCH_BYTES||(!joins&&groups.length+1>upsertsPerBatch)))break;
  if(joins){group.rows.push([filmId,film,json]);group.size+=size;}
  else{group={rows:[[filmId,film,json]],size};groups.push(group);}
  bytes+=size;
 }
 return {groups,next:at};
}
// AIR-721 (prepared single-target repair, NOT reachable from any route, tool, Workflow or Task: no caller outside tests). The one D1 writer of a Discovery title PROOF onto an existing admission. It sets `titleSource` inside the current admission payload of ONE
// Film and nothing else, and it moves the row to a NEW generation (the invariant of every proof-changing writer, so the commit-time source fence of the localization unit sees the change). It sits behind the same lease and generation fence as every Discovery writer and
// touches the row only while it is still `current`, a movie, the same TMDB id and canonical identity, at exactly the generation the caller read, with the same stored title and no proof yet. Statuses: `written`, `present` (the same proof is stored: a lost reply or a
// repeat), `changed` (superseded, another identity, another generation or title, or a different proof). A second proof is never overwritten here.
const TITLE_PROOF_UPDATE_SQL="UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.titleSource',json(?)), generation=? WHERE film_id=? AND state='current' AND media_kind='movie' AND tmdb_id=? AND canonical_identity=? AND generation=? AND json_extract(payload_json,'$.title')=? AND json_extract(payload_json,'$.titleSource') IS NULL";
const sameProof=(left,right)=>canonicalJson(left)===canonicalJson(right);
async function titleProofStatus(db,row){
 const stored=await one(db,"SELECT generation, canonical_identity, media_kind, payload_json FROM discovery_admission WHERE state='current' AND film_id=? AND tmdb_id=?",[row.filmId,row.tmdbId]);
 if(!stored||stored.media_kind!=='movie'||stored.canonical_identity!=='tmdb:'+row.tmdbId)return {status:'changed'};
 let payload=null;try{payload=JSON.parse(stored.payload_json);}catch{return {status:'changed'};}
 if(payload?.titleSource!=null)return {status:sameProof(payload.titleSource,row.titleSource)&&payload.title===row.title?'present':'changed',generation:Number(stored.generation)};
 return {status:Number(stored.generation)===row.expectedGeneration&&payload?.title===row.title?'open':'changed',generation:Number(stored.generation)};
}
// AIR-721 (P1.5b): the shared pre-flight of the title-proof writer. The same gate and lease the writer's commit-time fence binds (`assertOpen` plus a live, unexpired holder), read BEFORE a caller spends a provider request.
// It is advisory (the fence of `applyTitleProof` stays the commit-time truth) and writes nothing.
export async function assertTitleProofLease(env,lease){
 if(!lease||typeof lease.id!=='string'||!lease.id)throw failed('discovery_lease');
 const gate=await readAuthority(env);
 assertOpen(gate);
 const live=await readLeaseValue(env,gate);
 if(!live||live.id!==lease.id||!(live.expiresAt>nowMs()))throw failed('discovery_lease');
 return {generation:gate.generation,programmeRunId:gate.programmeRunId??null};
}
export async function applyTitleProof(env,row,context={}){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 if(!row||typeof row.filmId!=='string'||!/^[1-9]\d{0,11}$/.test(String(row.tmdbId))||typeof row.title!=='string'||!row.title||!Number.isSafeInteger(row.expectedGeneration)||!row.titleSource||typeof row.titleSource!=='object'||row.titleSource.languageValue!==row.title)throw failed('discovery_conflict');
 const target={filmId:row.filmId,tmdbId:String(row.tmdbId),title:row.title,expectedGeneration:row.expectedGeneration,titleSource:row.titleSource};
 const gate=await readAuthority(env);
 assertOpen(gate);
 if(context.programmeRunId!==undefined&&(gate.programmeRunId??null)!==(context.programmeRunId??null))throw failed('discovery_fence');
 const db=database(env);
 const before=await titleProofStatus(db,target);
 if(before.status!=='open')return {status:before.status==='present'?'present':'changed',generation:before.generation??null,batches:0};
 const statements=[fence(gate,lease,ADMISSION_FENCE_SQL+' AND programme_run_id IS ?',[gate.programmeRunId]),[FENCE_SQL,[]],[TITLE_PROOF_UPDATE_SQL,[JSON.stringify(target.titleSource),gate.generation+1,target.filmId,target.tmdbId,'tmdb:'+target.tmdbId,target.expectedGeneration,target.title]]];
 await commit(db,statements);
 const after=await titleProofStatus(db,target);
 return {status:after.status==='present'?'written':'changed',generation:after.generation??null,batches:1};
}
// AIR-515: the conflict clause keeps a stored https poster when the incoming same-identity film has none, so a landed admission is not byte-equal to
// what was sent. It has landed when the stored payload is the incoming film with only that preserved poster added: any other difference is not a match.
function admissionLanded(film,json,storedJson){
 if(storedJson===json)return true;
 let stored;try{stored=JSON.parse(storedJson);}catch{return false;}
 const https=value=>typeof value==='string'&&value.startsWith('https://');
 if(!https(stored?.poster)||https(film?.poster))return false;
 return canonicalJson({...film,poster:stored.poster})===canonicalJson(stored);
}
export async function upsertAdmissions(env,films,context={}){
 const lease=context.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 const raw=Object.entries(films&&typeof films==='object'?films:{});
 if(raw.length>READ_CAP)throw failed('discovery_bounded');
 for(const [filmId,film] of raw)validateCatalog({[filmId]:film});
 const entries=raw.map(([filmId,film])=>{const json=JSON.stringify(film);return [filmId,film,json,ADMISSION_ENCODER.encode(json).byteLength];});
 const db=database(env);
 const written=[],refused=[];
 let carried=carriedGate(context.carried),batches=0,reads=0;
 const open=async()=>{
  if(carried)return carried;
  const gate=await readAuthority(env);reads++;
  assertOpen(gate);
  return {generation:gate.generation,programmeRunId:gate.programmeRunId};
 };
 const apply=async groups=>{
  const gate=await open();
  carried=null;
  const statements=[fence({generation:gate.generation},lease,ADMISSION_FENCE_SQL),[FENCE_SQL,[]]];
  for(const group of groups){
   statements.push([ADMISSION_INSERT+group.rows.map(()=>ADMISSION_ROW).join(',')+ADMISSION_CONFLICT,group.rows.flatMap(([filmId,film,json])=>[filmId,String(film.tmdbId),mediaKind(film),film.canonicalIdentity,film.observationKey??null,gate.programmeRunId,gate.generation+1,json])]);
   statements.push([ADMISSION_COUNT_FENCE,[group.rows.length]]);
  }
  batches++;
  await commit(db,statements);
  // The fence of this batch moved the generation by exactly one; the next batch may start from that.
  carried={generation:gate.generation+1,programmeRunId:gate.programmeRunId};
 };
 const rowsOf=groups=>groups.flatMap(group=>group.rows);
 // Whether every film of a refused batch is already stored as sent: the write landed and its response was lost.
 const landed=async rows=>{
  for(let at=0;at<rows.length;at+=BIND_CAP){
   const slice=rows.slice(at,at+BIND_CAP);
   const stored=new Map((await many(db,'SELECT film_id, payload_json FROM discovery_admission WHERE state=\'current\' AND film_id IN ('+slice.map(()=>'?').join(',')+')',slice.map(row=>row[0]))).map(row=>[row.film_id,row.payload_json]));
   if(!slice.every(row=>stored.has(row[0])&&admissionLanded(row[1],row[2],stored.get(row[0]))))return false;
  }
  return true;
 };
 // One film alone: a write that landed and lost its response is written; an identity owned by another film id is refused.
 const applyOne=async row=>{
  try{await apply([{rows:[row],size:0}]);written.push(row[0]);return;}
  catch(error){
   if(error.code!=='discovery_conflict'&&error.code!=='discovery_fence')throw error.code?error:failed('discovery_unavailable',error);
   const stored=await one(db,'SELECT payload_json FROM discovery_admission WHERE film_id=? AND state=\'current\'',[row[0]]);
   if(stored&&admissionLanded(row[1],row[2],stored.payload_json)){written.push(row[0]);return;}
   const owner=await one(db,'SELECT film_id FROM discovery_admission WHERE media_kind=? AND tmdb_id=?',[mediaKind(row[1]),String(row[1].tmdbId)]);
   if(owner&&owner.film_id!==row[0]){refused.push({filmId:row[0],reason:'identity_conflict'});return;}
   throw error;
  }
 };
 // A refused batch: landed whole, or halved until the film that cannot be written stands alone, so one refused identity
 // does not hide the rest and a real fence loss surfaces after a logarithmic number of attempts.
 const settle=async rows=>{
  if(rows.length===1)return applyOne(rows[0]);
  const half=Math.ceil(rows.length/2);
  for(const part of [rows.slice(0,half),rows.slice(half)]){
   if(part.length===1){await applyOne(part[0]);continue;}
   const groups=admissionGroups(part.map(row=>[row[0],row[1],row[2],ADMISSION_ENCODER.encode(row[2]).byteLength]),0);
   if(groups.next!==part.length){await settle(part.slice(0,groups.next));await settle(part.slice(groups.next));continue;}
   try{await apply(groups.groups);for(const row of part)written.push(row[0]);}
   catch(error){
    if(error.code!=='discovery_conflict'&&error.code!=='discovery_fence')throw error.code?error:failed('discovery_unavailable',error);
    if(part.length>1&&await landed(part)){for(const row of part)written.push(row[0]);continue;}
    await settle(part);
   }
  }
 };
 const deadline=Number.isFinite(context.deadline)?context.deadline:null;
 let index=0;
 while(index<entries.length){
  const {groups,next}=admissionGroups(entries,index);
  const rows=rowsOf(groups);
  try{await apply(groups);for(const row of rows)written.push(row[0]);}
  catch(error){
   if(error.code!=='discovery_conflict'&&error.code!=='discovery_fence')throw error.code?error:failed('discovery_unavailable',error);
   if(rows.length>1&&await landed(rows)){for(const row of rows)written.push(row[0]);}
   else await settle(rows);
  }
  index=next;
  // At least one batch per call, so a caller whose time is already spent still moves.
  if(deadline!==null&&Date.now()>=deadline)break;
 }
 // AIR-374 P3c: the canonical Film admission of the films this call just wrote, and (with nothing written) the bounded own-origin reconcile and sweep. The module is in the Worker scope only (offline imports of this file have none). Below the
 // marker `open` it is ONE cached marker read and nothing else; at `open` it is bounded, never throws and never changes this call's result. The time budget is the caller's `canonicalDeadline` (the Discovery chunk passes its persist limit minus
 // a write reserve; it is separate from `deadline`, which stops the admission batches themselves), else `deadline`, else none.
 if(typeof CanonicalDiscoveryAdmission!=='undefined'){
  const budget=Number.isFinite(context.canonicalDeadline)?context.canonicalDeadline:Number.isFinite(context.deadline)?context.deadline:null;
  try{await CanonicalDiscoveryAdmission.admitDiscoveryFilms(env,{films:Object.fromEntries(entries.map(row=>[row[0],row[1]])),written,deadline:budget,...(context.ownFilmsOnly?{sweepLimit:0,localizationLimit:0}:{})});}catch{/* discovery keeps its own outcome */}
 }
 if(written.length)await wakeEnrichment(env);
 return {written,refused,batches,reads,remaining:entries.length-index,carried};
}
// AIR-579. One structured log line per whole-catalog read that RESOLVED: the rows returned, the application elapsed time awaiting the query, and whether the caller's projection was used (`null` when the read was
// refused as over the cap, where the options are not looked at), and NOTHING else (never a film id, a title, a payload or a key). Workers Logs attach a line to the invocation that wrote it (a route, a cron
// tick, an MCP call, a Workflow step), so an aggregate of this event by `$metadata.trigger` attributes the whole-catalog reads of a window to their callers without a per-request counter.
// It is a best-effort sample of the executions, not a count of them: a failed D1 read, an interrupted invocation, a failing log sink or dropped telemetry leaves no line; `rows` is the rows RETURNED (not the
// D1 billed rows_read) and `ms` the application wall time (not the SQL engine time). It never throws into the read, never inspects the caller's options and changes no result.
function logCatalogRead(rows,started,projected){
 try{console.log(JSON.stringify({event:'discovery_catalog_read',rows,ms:Math.max(0,Date.now()-started),projected}));}catch{/* a log line is never part of the read */}
}
// AIR-937. The title-witness select is a separate statement from the indexed airing read. Same redaction: rows returned and elapsed time, never an id or a title.
function logCatalogWitness(rows,started){
 try{console.log(JSON.stringify({event:'discovery_catalog_witness',rows,ms:Math.max(0,Date.now()-started)}));}catch{/* a log line is never part of the read */}
}
// AIR-746. `options.fields` (with `options.project`) names the top-level fields a projecting reader needs. D1 then extracts only those from each stored payload (`json_type` says whether a field is
// present, absent or null; `json_extract` its value), so the 32 MB of payload text of the whole catalog (two-byte strings, parsed whole only to keep nine fields) never reaches the Worker: about 1 MB of rows
// instead, and about 65% of a steady chunk's allocation volume gone. The film built from those columns has exactly the own properties of the parsed payload for those fields, so `project` and the identity
// check see what they saw before. The names are code constants checked against an allowlist pattern, never caller data.
const CATALOG_FIELD_NAME=/^[A-Za-z][A-Za-z0-9]{0,31}$/;
function catalogFieldsOf(options){
 const fields=options?.fields;
 if(!Array.isArray(fields)||!fields.length||fields.length>16||!fields.every(name=>typeof name==='string'&&CATALOG_FIELD_NAME.test(name)))return null;
 const names=[...new Set([...fields,'canonicalIdentity','tmdbId'])];
 const requested=options?.wideFields;
 if(requested==null)return {names,wide:null,needle:null};
 // A wide list that is not a subset of the named fields keeps every named field. Dropping it would change the film.
 if(!Array.isArray(requested)||!requested.every(name=>typeof name==='string'&&names.includes(name)))return {names,wide:null,needle:null};
 const ids=options?.wideTmdbIds;
 if(!Array.isArray(ids))return {names,wide:null,needle:null};
 const clean=[];const seen=new Set();
 for(const id of ids){
  const text=String(id);
  if(!/^[1-9]\d{0,11}$/.test(text)||seen.has(text))continue;
  seen.add(text);clean.push(text);
  // Above this the candidate list is no longer a small programme set. Extract every named field so the answer stays the same.
  if(clean.length>8000)return {names,wide:null,needle:null};
 }
 return {names,wide:new Set(requested),needle:','+clean.join(',')+','};
}
// `json_valid` (one argument) accepts RFC 8259 text only, never the JSON5 that json_extract would also read; the CASE keeps json_type/json_extract from raising on a row it rejects, so one bad payload is a typed
// per-row failure below, never a statement error and never a reason to read the whole catalog. Supported invariant: stored payloads are JSON.stringify output (the only writer).
// `wide` columns are extracted only when `tmdb_id` sits in the comma-wrapped candidate list. One statement, so the catalog snapshot fence is unchanged. The needle is bound once per wide column.
function catalogFieldColumns(fields,wide,needle){
 const params=[];
 const sql=fields.map((name,index)=>{
  const gated=wide&&wide.has(name);
  const gate=gated?"json_valid(payload_json) AND instr(?, ',' || CAST(tmdb_id AS TEXT) || ',')>0":'json_valid(payload_json)';
  if(gated){params.push(needle,needle);}
  return `CASE WHEN ${gate} THEN json_type(payload_json,'$.${name}') END AS t${index}, CASE WHEN ${gate} THEN json_extract(payload_json,'$.${name}') END AS v${index}`;
 }).join(', ');
 return {sql:'json_valid(payload_json) AS ok, '+sql,params};
}
function filmFromFields(row,fields){
 if(row.ok!==1)throw new Error('payload is not strict JSON');
 const film={};
 for(const [index,name] of fields.entries()){
  const type=row['t'+index];
  if(type===null||type===undefined)continue;
  const value=row['v'+index];
  film[name]=type==='null'?null:type==='true'?true:type==='false'?false:type==='array'||type==='object'?JSON.parse(value):value;
 }
 return film;
}
// A caller-supplied TMDB id list (Finds: the published programme's airing ids). Validated like the wide gate. Above 8000, or when the property is absent, the statement stays the whole current catalog.
function catalogTmdbFilter(value){
 if(!Array.isArray(value))return null;
 const clean=[];const seen=new Set();
 for(const id of value){
  const text=String(id);
  if(!/^[1-9]\d{0,11}$/.test(text)||seen.has(text))continue;
  seen.add(text);clean.push(text);
  if(clean.length>8000)return null;
 }
 return clean;
}
// Both legal media kinds, each with the leading column of discovery_admission_identity constrained, so the airing half can SEARCH that index.
function catalogKindSql(exclude){
 const op=exclude?'NOT IN':'IN';
 return "(media_kind='movie' AND tmdb_id "+op+" (SELECT value FROM json_each(?))) OR (media_kind='tv' AND tmdb_id "+op+" (SELECT value FROM json_each(?)))";
}
function catalogWitnessColumns(fields){
 const keep=new Set(['id','title','original','aliases','year','canonicalIdentity','tmdbId']);
 const sql=fields.map((name,index)=>keep.has(name)
  ?`CASE WHEN json_valid(payload_json) THEN json_type(payload_json,'$.${name}') END AS t${index}, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.${name}') END AS v${index}`
  :`NULL AS t${index}, NULL AS v${index}`).join(', ');
 return 'json_valid(payload_json) AS ok, '+sql;
}
async function readCatalog(env,gate,options=null){
 void gate;
 const started=Date.now();
 // The SQL projection is chosen from plain data properties only (a descriptor read runs no accessor): an over-cap read still does not look at the options (a getter is not run), as before.
 const own=name=>{const descriptor=options&&typeof options==='object'?Object.getOwnPropertyDescriptor(options,name):null;return descriptor&&'value' in descriptor?descriptor.value:undefined;};
 const projectedFields=typeof own('project')==='function'?catalogFieldsOf({fields:own('fields'),wideFields:own('wideFields'),wideTmdbIds:own('wideTmdbIds')}):null;
 const fields=projectedFields?.names||null;
 const filter=catalogTmdbFilter(own('onlyTmdbIds'));
 const witness=fields&&filter&&filter.length>0&&own('titleWitness')===true;
 let rows=null;
 // A failed projected statement (availability, resource or response limit) is a typed failure, never a retry of the whole 32 MB catalog: that would rebuild the allocation this projection removes, during the failure.
 // The airing rows and the title witness are one UNION ALL, so an admission upsert cannot commit between them. The catalog fence stays the single-statement fence, including a ledger seal.
 if(fields){
  try{
   const columns=catalogFieldColumns(fields,projectedFields.wide,projectedFields.needle);
   if(!filter)rows=await many(database(env),'SELECT film_id, canonical_identity, tmdb_id, media_kind, '+columns.sql+' FROM discovery_admission WHERE state=\'current\' ORDER BY film_id',columns.params);
   else if(!witness)rows=await many(database(env),'SELECT film_id, canonical_identity, tmdb_id, media_kind, '+columns.sql+' FROM discovery_admission WHERE state=\'current\' AND ('+catalogKindSql(false)+') ORDER BY film_id',[...columns.params,JSON.stringify(filter),JSON.stringify(filter)]);
   else rows=await many(database(env),'SELECT film_id, canonical_identity, tmdb_id, media_kind, '+columns.sql+' FROM discovery_admission WHERE state=\'current\' AND ('+catalogKindSql(false)+') UNION ALL SELECT film_id, canonical_identity, tmdb_id, media_kind, '+catalogWitnessColumns(fields)+' FROM discovery_admission WHERE state=\'current\' AND ('+catalogKindSql(true)+') ORDER BY film_id',[...columns.params,JSON.stringify(filter),JSON.stringify(filter),JSON.stringify(filter),JSON.stringify(filter)]);
  }catch(error){throw failed('discovery_unavailable',error);}
 }
 const projected=rows!==null;
 if(!projected){
  if(!filter)rows=await many(database(env),'SELECT film_id, payload_json, canonical_identity, tmdb_id, media_kind FROM discovery_admission WHERE state=\'current\' ORDER BY film_id');
  else rows=await many(database(env),'SELECT film_id, payload_json, canonical_identity, tmdb_id, media_kind FROM discovery_admission WHERE state=\'current\' AND ('+catalogKindSql(false)+') ORDER BY film_id',[JSON.stringify(filter),JSON.stringify(filter)]);
 }
 if(rows.length>READ_CAP){logCatalogRead(rows.length,started,null);throw failed('discovery_bounded');}
 const catalog={},project=typeof options?.project==='function'?options.project:null;
 logCatalogRead(rows.length,started,project!==null);
 const wanted=filter?new Set(filter):null;
 let witnessRows=0;
 for(const row of rows){
  if(wanted&&!wanted.has(String(row.tmdb_id)))witnessRows++;
  let film;
  if(projected){try{film=filmFromFields(row,fields);}catch{throw failed('discovery_unavailable');}
   for(const key of Object.keys(row))if(key==='ok'||/^t\d+$/.test(key)||/^v\d+$/.test(key))row[key]=null;
  }
  else{
   try{film=JSON.parse(row.payload_json);}catch{throw failed('discovery_unavailable');}
   row.payload_json=null;
  }
  if(film.canonicalIdentity!==row.canonical_identity||String(film.tmdbId)!==row.tmdb_id)throw failed('discovery_unavailable');
  if(project){const value=project(film);if(value!==undefined)catalog[row.film_id]=value;}
  else catalog[row.film_id]=film;
 }
 if(witness)logCatalogWitness(witnessRows,started);
 return catalog;
}

export async function segmentContentSha(items){return digest(canonicalJson(items.map(item=>({key:item.key,payload:item}))));}
export async function importSegment(env,segment){
 if(!segment||typeof segment.sourceKey!=='string'||!segment.sourceKey.startsWith('archive:')||!Array.isArray(segment.items))throw failed('discovery_conflict');
 validateItems(segment.items);
 const sha=await segmentContentSha(segment.items);
 if(segment.contentSha256!==sha)throw failed('discovery_conflict');
 const gate=await readAuthority(env);
 const db=database(env);
 if(gate.transfer==='loading'){
  const live=await one(db,'SELECT lease_id FROM discovery_lease WHERE id=1 AND lease_id IS NOT NULL AND expires_at>?',[nowMs()]);
  if(live?.lease_id)throw failed('discovery_incomplete');
  const partial=await one(db,'SELECT source_key FROM discovery_segment WHERE residence=\'archive\' ORDER BY rowid DESC LIMIT 1');
  if(!partial||partial.source_key!==segment.sourceKey)throw failed('discovery_incomplete');
  await commit(db,[
   ['DELETE FROM discovery_observation_show WHERE source_key=?',[segment.sourceKey]],
   ['DELETE FROM discovery_observation WHERE source_key=?',[segment.sourceKey]],
   ['DELETE FROM discovery_segment WHERE source_key=?',[segment.sourceKey]],
  ]);
 }else assertOpen(gate);
 const seen=new Set();
 for(const item of segment.items){if(seen.has(item.key))throw failed('discovery_conflict');seen.add(item.key);}
 const run=segment.programmeRunId||gate.programmeRunId;
 if(!run)throw failed('discovery_fence');
 const chunks=[];
 const segmentOpening=await openingFence(env,gate);
 let current=[
  ['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND NOT EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND expires_at>?)'+priorityGuard(gate,admissionBounds(nowMs()),run,null)[0],[gate.generation,nowMs(),...priorityGuard(gate,admissionBounds(nowMs()),run,null)[1]]],
  [FENCE_SQL,[]],
  ...segmentOpening.before,
  ['UPDATE discovery_transfer SET state=\'loading\', batches=batches+1 WHERE id=1',[]],
  ...segmentOpening.after,
  ['INSERT INTO discovery_segment (source_key, programme_run_id, residence, r2_key, content_sha256, item_count) VALUES (?,?,\'archive\',?,?,?)',[segment.sourceKey,run,segment.r2Key??null,sha,segment.items.length]],
 ];
 const push=()=>{chunks.push(current);current=[];};
 for(const item of segment.items){
  const shows=showsOf(item);
  const payload={...item};delete payload.shows;
  const row=['INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, last_airing, confirmed_tmdb_id, payload_json) VALUES (?,?,\'archive\',?,?,?,?,?,?,?,?,?,?)',[segment.sourceKey,item.key,run,item.normalizedTitle??null,item.title??null,Number.isInteger(item.year)?item.year:null,evidenceKey(item),item.seenInLatestSnapshot===true?1:0,item.lastSeenAt??null,Number.isFinite(Number(item.lastAiring))?Number(item.lastAiring):null,item.confirmedTmdbId??null,JSON.stringify(payload)]];
  const rowStatements=[row];
  for(const show of shows)rowStatements.push(['INSERT INTO discovery_observation_show (source_key, observation_key, ordinal, channel_id, channel, start_ms, end_ms) VALUES (?,?,?,?,?,?,?)',[segment.sourceKey,item.key,show.ordinal,show.channelId,show.channel,show.start,show.end]]);
  for(const statement of rowStatements){
   const room=chunks.length===0?STATEMENT_CAP:STATEMENT_CAP-2;
   if(current.length+1>room)push();
   current.push(statement);
  }
 }
 if(current.length)chunks.push(current);
 let generation=gate.generation;
 for(let index=0;index<chunks.length;index++){
  if(index>0){
   const again=await readAuthority(env);
   chunks[index].unshift([FENCE_SQL,[]]);
   chunks[index].unshift(['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND NOT EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND expires_at>?)'+priorityGuard(again,admissionBounds(nowMs()),run,null)[0],[again.generation,nowMs(),...priorityGuard(again,admissionBounds(nowMs()),run,null)[1]]]);
   generation=again.generation;
  }
  await commit(db,chunks[index]);
 }
 const end=await readAuthority(env);
 await commit(db,[
  ['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND NOT EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND expires_at>?)'+priorityGuard(end,admissionBounds(nowMs()),run,null)[0],[end.generation,nowMs(),...priorityGuard(end,admissionBounds(nowMs()),run,null)[1]]],
  [FENCE_SQL,[]],
  ['UPDATE discovery_transfer SET state=\'committed\', batches=batches+1 WHERE id=1',[]],
 ]);
 return {imported:segment.items.length,sha};
}

async function ledgerSealLoading(env){
 const row=await one(database(env),'SELECT 1 AS ok FROM discovery_transfer t JOIN discovery_authority a ON a.id=1 WHERE t.id=1 AND t.state=\'loading\' AND (EXISTS (SELECT 1 FROM discovery_observation WHERE source_key=\'active\' AND residence=\'retiring\') OR t.programme_run_id IS NOT a.programme_run_id)');
 return !!row;
}
export async function acquireLease(env,context={}){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,lease:null};
 if(gate.transfer==='loading'){
  const live=await one(database(env),'SELECT lease_id FROM discovery_lease WHERE id=1 AND lease_id IS NOT NULL AND expires_at>?',[nowMs()]);
  if(live?.lease_id||!await ledgerSealLoading(env))throw failed('discovery_incomplete');
 }
 const id=crypto.randomUUID(),expiresAt=nowMs()+LEASE_TTL_MS;
 const db=database(env);
 // ADR 0135: only the Discovery side is paused. `role: 'epg'` (the publication, `sealStep` included) is exempt, and a caller that omits `role` is Discovery.
 const paused=gate.priorityTable&&context.role!=='epg';
 // ADR 0175: an unreadable certificate-column introspection is unreadable evidence for Discovery: fail closed, write nothing (the EPG role is exempt above).
 if(paused&&gate.certColumn!==true&&gate.certColumn!==false)throw failed('discovery_epg_priority_evidence');
 let decision=null,priority=['',[]],rowStatements=[],bounds=null;
 if(paused){
  const now=nowMs();
  bounds=admissionBounds(now);
  const facts=await readPriorityFacts(env,now,context,gate);
  decision=discoveryAdmission(facts);
  // An unreadable row, table or id is fail-closed and writes nothing. A foreign programme id is the existing hard conflict.
  if(decision.reason==='stale_generation')return {handled:true,lease:null,busy:{kind:'generation_mismatch',expiresAt:null}};
  if(!decision.admit&&decision.reason!=='epg_priority')throw failed('discovery_epg_priority_evidence');
  priority=priorityGuard(gate,bounds,context.programmeRunId,null);
  rowStatements=priorityRowStatements(pauseRowWrite(facts),bounds,gate);
  // The refused first read is not the end of it: the arm below must still run when the row is `clear`, so the batch always carries it.
  // The pure read is a snapshot. The clock can cross the arming instant before the write, so the batch always carries the arm too: its own WHERE (the same day decision on the database clock) writes only where the pause holds.
  if(!rowStatements.some(([sql])=>sql===psql(gate).ARM))rowStatements=[...rowStatements,...priorityRowStatements({state:'paused'},bounds,gate)];
 }
 // The programme fence. While the pause names itself, the previous id waits as `epg_priority` (ADR 0135 T34), so the mismatch answer is only the unpaused one.
 if(gate.programmeRunId&&context.programmeRunId&&gate.programmeRunId!==context.programmeRunId&&!(paused&&decision.reason==='epg_priority'))return {handled:true,lease:null,busy:{kind:'generation_mismatch',expiresAt:null}};
 const holder=gate.priorityTable?', holder_kind=?':'';
 await commit(db,[['UPDATE discovery_lease SET lease_id=?, expires_at=?, programme_run_id=?'+holder+' WHERE id=1 AND (lease_id IS NULL OR expires_at<=?)'+priority[0],[id,expiresAt,context.programmeRunId??gate.programmeRunId??null,...(gate.priorityTable?[context.role==='epg'?'epg':'discovery']:[]),nowMs(),...priority[1]]],...rowStatements]);
 const row=await one(db,'SELECT lease_id, expires_at, programme_run_id'+(gate.priorityTable?', holder_kind':'')+' FROM discovery_lease WHERE id=1');
 if(row?.lease_id!==id){
  // ADR 0135: when the pause is why the lease was not taken, it names itself, ahead of the holder.
  if(paused){
   // The pre-read is a snapshot, whatever it said: the pointer and the pin can move before the write, so the answer is always read again. `epg_priority` survives only while it is still true.
   let again;
   try{again=discoveryAdmission(await readPriorityFacts(env,nowMs(),context,gate));}catch{again=null;}
   // A hard conflict is never softened to contention: a request for a programme the pointer no longer names is the stale-generation fence (ADR 0135 decision 6), also under an
   // override, and unreadable evidence fails closed. Both are decided before `lease_held` / `lost_race`.
   if(again==null)throw failed('discovery_epg_priority_evidence');
   if(again.reason==='stale_generation')return {handled:true,lease:null,busy:{kind:'generation_mismatch',expiresAt:null}};
   if(!again.admit&&again.reason!=='epg_priority')throw failed('discovery_epg_priority_evidence');
   if(again.reason==='epg_priority')return {handled:true,lease:null,busy:await priorityBusy(env,gate,again,nowMs())};
  }
  // AIR-362: say why, and until when, so a caller can wait for the holder instead of guessing. A lease row that is already
  // expired or released (the holder finished between the failed update and this read) is `lost_race`, with no expiry.
  const expiresAt=Number(row?.expires_at);
  const live=!!row?.lease_id&&Number.isFinite(expiresAt)&&expiresAt>nowMs();
  return {handled:true,lease:null,busy:{kind:live?'lease_held':'lost_race',expiresAt:live?expiresAt:null,holderKind:live?(row?.holder_kind??null):null}};
 }
 return {handled:true,lease:{id,expiresAt:Number(row.expires_at)}};
}
// ADR 0317: an owner answer that found the lease held asks the running Discovery chunk to release it. The request is one well-known `discovery_intent` row, so both sides
// read it by primary key; its `:` keeps it out of the client idempotency keys. It lapses by itself, so an abandoned request holds nothing.
const OWNER_LEASE_REQUEST_KEY='owner-lease-request:v1';
export const OWNER_LEASE_REQUEST_MS=60000;
export async function requestOwnerLease(env,ttlMs=OWNER_LEASE_REQUEST_MS){
 await commit(database(env),[["INSERT INTO discovery_intent (idempotency_key, kind, state, observation_key, expires_at) VALUES (?,'reconsider','approved','',?) ON CONFLICT(idempotency_key) DO UPDATE SET expires_at=excluded.expires_at",[OWNER_LEASE_REQUEST_KEY,ttlMs>0?nowMs()+ttlMs:0]]]);
}
// The deadline of a fresh request, else 0.
export async function readOwnerLeaseRequest(env){
 const row=await one(database(env),'SELECT expires_at FROM discovery_intent WHERE idempotency_key=?',[OWNER_LEASE_REQUEST_KEY]);
 const until=Number(row?.expires_at),now=nowMs();
 return until>now&&until<=now+OWNER_LEASE_REQUEST_MS?until:0;
}
export async function renewLease(env,lease,context={}){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,ok:false};
 if(!lease?.id)return {handled:true,ok:false};
 const programme=context.programmeRunId??null;
 if(programme&&gate.programmeRunId&&programme!==gate.programmeRunId)return {handled:true,ok:false};
 const expiresAt=nowMs()+LEASE_TTL_MS;
 await commit(database(env),[['UPDATE discovery_lease SET expires_at=? WHERE id=1 AND lease_id=? AND expires_at>? AND programme_run_id IS ?',[expiresAt,lease.id,nowMs(),gate.programmeRunId]]]);
 const row=await one(database(env),'SELECT expires_at FROM discovery_lease WHERE id=1 AND lease_id=?',[lease.id]);
 const ok=Number(row?.expires_at)===expiresAt;
 if(ok)lease.expiresAt=expiresAt;
 return {handled:true,ok};
}
export async function releaseLease(env,lease){
 const gate=await readAuthority(env);
 if(!gate.ready||!lease?.id)return {handled:!!gate.ready};
 await commit(database(env),[['UPDATE discovery_lease SET expires_at=0 WHERE id=1 AND lease_id=?',[lease.id]]]);
 if(env?.discoveryLease?.id===lease.id)env.discoveryLease=null;
 return {handled:true};
}
// The lease as stored. With the EPG-priority table (migration 0022) the row also names its holder kind (`epg` for the publication), so a reader can tell the
// publication's lease from a Discovery writer; without it the holder is not known and the field is absent.
async function readLeaseValue(env,gate=null){
 const holder=gate?.priorityTable===true;
 const row=await one(database(env),'SELECT lease_id, expires_at'+(holder?', holder_kind':'')+' FROM discovery_lease WHERE id=1');
 if(!row?.lease_id)return null;
 return {id:row.lease_id,expiresAt:Number(row.expires_at),...(holder&&typeof row.holder_kind==='string'?{holderKind:row.holder_kind}:{})};
}
export async function readLease(env){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,lease:null};
 return {handled:true,lease:await readLeaseValue(env,gate)};
}

export async function readContinuation(env){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,record:null,etag:null};
 const row=await one(database(env),'SELECT revision, payload_json FROM discovery_continuation WHERE id=1');
 let record=null;
 if(row?.payload_json){try{record=JSON.parse(row.payload_json);}catch{throw failed('discovery_unavailable');}}
 return {handled:true,record,etag:'d1:'+Number(row?.revision||0)};
}
// ADR 0232 decision 5 / AIR-970. One batch admits a captured handoff: both selected revisions, the published programme triple,
// an eligible terminal owner, no live lease, the existing priority guard, and capture with demand.
// A continuation that is interrupted or waiting out a backoff is not eligible, so a complete owner cannot erase it.
// The item queue of the same hop must have a real remainder. A leftover remainingChunks budget is not that remainder.
const REARM_DB_NOW="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const REARM_ITEM_REMAINDER="EXISTS (SELECT 1 FROM discovery_status WHERE id=1 AND json_extract(payload_json,'$.programmeRunId')=? AND json_extract(payload_json,'$.hopId')=json_extract(discovery_continuation.payload_json,'$.hopId') AND json_extract(payload_json,'$.error') IS NULL AND (json_extract(payload_json,'$.remaining')>0 OR json_extract(payload_json,'$.cheapRemaining')>0 OR json_extract(payload_json,'$.deferred')>0 OR json_extract(payload_json,'$.waitingRetry')>0))";
const REARM_CONTINUATION_SQL="id=1 AND revision=? AND programme_run_id=? AND json_extract(payload_json,'$.programmeRunId')=? AND COALESCE(json_extract(payload_json,'$.stage'),'') NOT IN ('interrupted','error') AND COALESCE(json_extract(payload_json,'$.reason'),'') NOT IN ('backoff','interrupted','error') AND json_extract(payload_json,'$.retryAt') IS NULL AND ((json_extract((SELECT payload_json FROM discovery_workflow WHERE id=1),'$.reason')='complete' AND json_extract(payload_json,'$.stage')='complete' AND json_extract(payload_json,'$.reason') IS NULL AND json_extract(payload_json,'$.remainingChunks')=0 AND "+REARM_ITEM_REMAINDER+") OR (json_extract((SELECT payload_json FROM discovery_workflow WHERE id=1),'$.reason')='backlog_empty' AND json_extract(payload_json,'$.stage')='paused' AND json_extract(payload_json,'$.reason')='chunk_budget' AND json_extract(payload_json,'$.remainingChunks')=0 AND json_type(payload_json,'$.hopId')='text' AND length(json_extract(payload_json,'$.hopId'))>0 AND "+REARM_ITEM_REMAINDER+"))";
const REARM_WORKFLOW_SQL="id=1 AND revision=? AND programme_run_id=? AND json_extract(payload_json,'$.programmeRunId')=? AND json_extract(payload_json,'$.phase')='stopped' AND json_extract(payload_json,'$.reason') IN ('complete','backlog_empty')";
const REARM_DEMAND_SQL=" AND programme_run_id=? AND published_programme_run_id=? AND EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND programme_run_id=?) AND EXISTS (SELECT 1 FROM discovery_transfer WHERE id=1 AND state IN ('idle','committed')) AND NOT EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id IS NOT NULL AND expires_at>"+REARM_DB_NOW+") AND EXISTS (SELECT 1 FROM watchlist_discovery_wake WHERE id=1 AND mode='capture' AND generation=?) AND EXISTS (SELECT 1 FROM watchlist_discovery_watermark w JOIN watchlist_current c ON c.id=1 WHERE w.id=1 AND w.version<=c.version) AND (EXISTS (SELECT 1 FROM watchlist_current c JOIN watchlist_discovery_watermark w ON w.id=1 WHERE c.id=1 AND c.version>w.version) OR EXISTS (SELECT 1 FROM watchlist_effect WHERE effect='discovery_handoff' AND status<>'done') OR EXISTS (SELECT 1 FROM watchlist_discovery_ack WHERE state='pending' AND due_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now')))";
export async function rearmWatchlistDiscovery(env,{programmeRunId,continuationEtag,workflowEtag,continuationRecord,workflowRecord,captureGeneration,now}={}){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,saved:false};
 const continuationRevision=continuationEtag==null?NaN:String(continuationEtag).startsWith('d1:')?Number(String(continuationEtag).slice(3)):NaN;
 const workflowRevision=workflowEtag==null?NaN:String(workflowEtag).startsWith('d1:workflow:')?Number(String(workflowEtag).slice('d1:workflow:'.length)):NaN;
 if(!programmeRunId||!Number.isInteger(continuationRevision)||!Number.isInteger(workflowRevision)||!Number.isInteger(captureGeneration)||!continuationRecord||!workflowRecord)return {handled:true,saved:false};
 const at=Number.isFinite(now)?now:nowMs();
 const bounds=admissionBounds(at);
 const gatePriority=priorityGuard(gate,bounds,programmeRunId,null);
 try{
  await commit(database(env),[
   [`UPDATE discovery_continuation SET programme_run_id=?, payload_json=?, revision=revision+1 WHERE ${REARM_CONTINUATION_SQL}`,[programmeRunId,JSON.stringify(continuationRecord),continuationRevision,programmeRunId,programmeRunId,programmeRunId,programmeRunId]],
   [`UPDATE discovery_workflow SET instance_id=?, programme_run_id=?, series=?, payload_json=?, revision=revision+1 WHERE ${REARM_WORKFLOW_SQL} AND changes()=1`,[workflowRecord.instanceId??null,programmeRunId,Number.isInteger(workflowRecord.series)?workflowRecord.series:null,JSON.stringify(workflowRecord),workflowRevision,programmeRunId,programmeRunId]],
   ['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND changes()=1'+REARM_DEMAND_SQL+gatePriority[0],[gate.generation,programmeRunId,programmeRunId,programmeRunId,captureGeneration,...gatePriority[1]]],
   [FENCE_SQL,[]],
  ]);
 }catch(error){
  if(error.code==='discovery_fence'){await throwIfPriorityPaused(env,gate,error,{programmeRunId});return {handled:true,saved:false};}
  throw error;
 }
 return {handled:true,saved:true};
}
const ADMITTED_WORKFLOW_SQL="id=1 AND revision=? AND programme_run_id=? AND instance_id=? AND series=? AND json_extract(payload_json,'$.phase') IN ('starting','uncertain') AND json_extract(payload_json,'$.ownerKind')='watchlist' AND json_extract(payload_json,'$.instanceId')=? AND json_extract(payload_json,'$.programmeRunId')=? AND COALESCE(json_extract(payload_json,'$.recovery.quarantined'),0)=0 AND (json_extract(payload_json,'$.recovery.dueAt') IS NULL OR json_extract(payload_json,'$.recovery.dueAt')<=strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
const ADMITTED_FENCE_SQL="id=1 AND mode='d1' AND cutover='open' AND generation=? AND changes()=1 AND programme_run_id=? AND published_programme_run_id=? AND EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND programme_run_id=?) AND EXISTS (SELECT 1 FROM discovery_transfer WHERE id=1 AND state IN ('idle','committed')) AND NOT EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id IS NOT NULL AND expires_at>"+REARM_DB_NOW+") AND EXISTS (SELECT 1 FROM watchlist_discovery_wake WHERE id=1 AND mode='capture' AND generation=?) AND EXISTS (SELECT 1 FROM discovery_continuation WHERE id=1 AND revision=? AND programme_run_id=? AND json_extract(payload_json,'$.reason')='watchlist_admission' AND json_extract(payload_json,'$.programmeRunId')=?)";
export async function confirmWatchlistAdmission(env,{programmeRunId,instanceId,series,captureGeneration,workflowRevision,continuationRevision,workflowRecord,now}={}){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,saved:false};
 if(!programmeRunId||typeof instanceId!=='string'||!instanceId||!Number.isInteger(series)||!Number.isInteger(captureGeneration)||!Number.isInteger(workflowRevision)||!Number.isInteger(continuationRevision)||!workflowRecord)return {handled:true,saved:false};
 const at=Number.isFinite(now)?now:nowMs();
 const gatePriority=priorityGuard(gate,admissionBounds(at),programmeRunId,null);
 try{
  await commit(database(env),[
   [`UPDATE discovery_workflow SET instance_id=?, programme_run_id=?, series=?, payload_json=?, revision=revision+1 WHERE ${ADMITTED_WORKFLOW_SQL}`,[instanceId,programmeRunId,series,JSON.stringify(workflowRecord),workflowRevision,programmeRunId,instanceId,series,instanceId,programmeRunId]],
   ['UPDATE discovery_authority SET generation=generation+1 WHERE '+ADMITTED_FENCE_SQL+gatePriority[0],[gate.generation,programmeRunId,programmeRunId,programmeRunId,captureGeneration,continuationRevision,programmeRunId,programmeRunId,...gatePriority[1]]],
   [FENCE_SQL,[]],
  ]);
 }catch(error){
  if(error.code==='discovery_fence'){await throwIfPriorityPaused(env,gate,error,{programmeRunId});return {handled:true,saved:false};}
  throw error;
 }
 return {handled:true,saved:true};
}
export async function writeContinuation(env,record,etag,options={}){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,saved:false};
 const recoveryPins=options?.recoveryPins===undefined?null:recoveryPinSql(options.recoveryPins);
 const expected=etag==null?null:etag.startsWith('d1:')?Number(etag.slice(3)):NaN;
 if(etag!=null&&!Number.isInteger(expected))return {handled:true,saved:false};
 if(options?.recoveryPins!==undefined&&(!recoveryPins||recoveryPins[2]!==gate.generation||!pinnedRevisionMatches(options.recoveryPins,expected,'continuationRevision')))return {handled:true,saved:false,pinConflict:true};
 const text=JSON.stringify(record??null);
 const revisionSql=expected==null?'id=1':'id=1 AND revision=?';
 const params=expected==null?[record?.programmeRunId??null,text]:[record?.programmeRunId??null,text,expected];
 // ADR 0135: the writer that holds the live lease (an in-flight chunk) finishes; a lease-free writer is refused while the pause is open.
 const gatePriority=priorityGuard(gate,admissionBounds(nowMs()),record?.programmeRunId??null,leaseOf(env));
 try{
  await commit(database(env),[
   [`UPDATE discovery_continuation SET programme_run_id=?, payload_json=?, revision=revision+1 WHERE ${revisionSql}`,params],
   ['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND changes()=1'+(recoveryPins?recoveryPins[0]:'')+gatePriority[0],[gate.generation,...(recoveryPins?recoveryPins[1]:[]),...gatePriority[1]]],
   [FENCE_SQL,[]],
  ]);
 }catch(error){if(error.code==='discovery_fence'){await throwIfPriorityPaused(env,gate,error,{programmeRunId:record?.programmeRunId??null});return {handled:true,saved:false,...(recoveryPins?{pinConflict:true}:{})};}throw error;}
 return {handled:true,saved:true};
}
export async function readWorkflow(env){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,record:null,etag:null};
 const row=await one(database(env),'SELECT revision, payload_json FROM discovery_workflow WHERE id=1');
 let record=null;
 if(row?.payload_json){try{record=JSON.parse(row.payload_json);}catch{throw failed('discovery_unavailable');}}
 return {handled:true,record,etag:'d1:workflow:'+Number(row?.revision||0)};
}
// AIR-430. The small operational records in one consistent snapshot: the authority row, the transfer state, the status and continuation
// payloads, the workflow record and the lease. One `batch` of single-row SELECTs, so no two records can come from
// different generations and no generation compare is needed (which is why a Discovery commit cannot make this read fail with `discovery_fence`,
// as it does a whole-ledger scan). Bounded: at most 6 statements whatever the size of the ledger, the decisions or the catalog. Read-only; it
// never touches an observation, a show, a decision, an admission or a segment. A held cutover is reported as `held`, not thrown; a record that
// cannot be parsed is `null` and listed in `unreadable`. `handled: false` means the R2 objects are the authority.
export async function readOperationalSnapshot(env){
 const opened=await readAuthority(env);
 if(!opened.ready)return {handled:false};
 const publicGate=gate=>({state:gate.transfer==='loading'?'loading':'ready',mode:gate.mode,cutover:gate.cutover,transfer:gate.transfer,generation:gate.generation,programmeRunId:gate.programmeRunId,publishedProgrammeRunId:gate.publishedProgrammeRunId});
 const db=database(env),wanted=[
  ['authority','SELECT mode, cutover, programme_run_id AS programmeRunId, generation, published_programme_run_id AS publishedProgrammeRunId FROM discovery_authority WHERE id=1'],
  ['transfer','SELECT state FROM discovery_transfer WHERE id=1'],
  ['status','SELECT payload_json FROM discovery_status WHERE id=1'],
  ['continuation','SELECT revision, payload_json FROM discovery_continuation WHERE id=1'],
  ['workflow','SELECT revision, payload_json FROM discovery_workflow WHERE id=1'],
  ['lease','SELECT lease_id, expires_at'+(opened.priorityTable?', holder_kind':'')+' FROM discovery_lease WHERE id=1'],
 ];
 let results;
 try{
  if(binding(db)&&typeof db.batch==='function')results=(await db.batch(wanted.map(([,sql])=>db.prepare(sql).bind()))).map(item=>item.results||[]);
  else{results=[];for(const [,sql] of wanted)results.push(await many(db,sql));}
 }catch(error){throw failed('discovery_unavailable',error);}
 const rows=Object.fromEntries(wanted.map(([name],index)=>[name,results[index]?.[0]??null])),unreadable=[];
 const parse=(name,row)=>{if(!row?.payload_json)return null;try{return JSON.parse(row.payload_json);}catch{unreadable.push(name);return null;}};
 const gate=rows.authority&&rows.transfer?{...opened,mode:rows.authority.mode,cutover:rows.authority.cutover,generation:Number(rows.authority.generation),programmeRunId:rows.authority.programmeRunId??null,publishedProgrammeRunId:rows.authority.publishedProgrammeRunId??null,transfer:rows.transfer.state}:opened;
 // The mode can change between the gate read and the batch; the snapshot's own row decides, and a no-longer-open authority is not served as D1 records.
 if(gate.mode!=='d1'||gate.cutover!=='open')throw failed('discovery_unavailable');
 return {handled:true,authority:publicGate(gate),statements:wanted.length,unreadable,records:{
  status:parse('status',rows.status),continuation:parse('continuation',rows.continuation),workflow:parse('workflow',rows.workflow),
  lease:rows.lease?.lease_id?{id:rows.lease.lease_id,expiresAt:Number(rows.lease.expires_at),...(typeof rows.lease.holder_kind==='string'?{holderKind:rows.lease.holder_kind}:{})}:null,
 }};
}
// AIR-881 (ADR 0251). The coherent recovery-proof snapshot: one `batch` of primary-key lookups (D1 runs a batch in one transaction), run only
// after the legacy proof refused with `status_generation`. The two publication rows are selected INSIDE the batch by subqueries on the status
// row and on the published pointer, so neither id is chosen by the caller from an earlier read. Read-only. `handled: false` means R2 is the
// authority and the shape is not available; a record that cannot be parsed is `null` and listed in `unreadable`.
export async function readRecoveryProofSnapshot(env){
 const opened=await readAuthority(env);
 if(!opened.ready)return {handled:false};
 const db=database(env),wanted=[
  ['authority','SELECT mode, cutover, programme_run_id AS programmeRunId, generation, published_programme_run_id AS publishedProgrammeRunId FROM discovery_authority WHERE id=1'],
  ['transfer','SELECT state FROM discovery_transfer WHERE id=1'],
  ['status','SELECT programme_run_id AS programmeRunId, generation, payload_json FROM discovery_status WHERE id=1'],
  ['checkpoint','SELECT programme_run_id AS programmeRunId, generation, hop_id AS hopId, payload_json FROM discovery_checkpoint WHERE id=1'],
  ['continuation','SELECT revision, programme_run_id AS programmeRunId, payload_json FROM discovery_continuation WHERE id=1'],
  ['workflow','SELECT revision, instance_id AS instanceId, programme_run_id AS programmeRunId, series, payload_json FROM discovery_workflow WHERE id=1'],
  ['lease','SELECT lease_id, expires_at FROM discovery_lease WHERE id=1'],
  ['pointer','SELECT mode, cutover, programme_run_id AS programmeRunId, generation FROM published_epg_authority WHERE id=1'],
  ['prior','SELECT programme_run_id AS programmeRunId, phase, published_at AS publishedAt, created_at AS createdAt FROM published_epg_generation WHERE programme_run_id=(SELECT programme_run_id FROM discovery_status WHERE id=1)'],
  ['current','SELECT programme_run_id AS programmeRunId, phase, published_at AS publishedAt, created_at AS createdAt FROM published_epg_generation WHERE programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1)'],
 ];
 let results;
 try{
  // ADR 0251 decision 2: only a coherent batch is a snapshot; sequential SELECTs are not an equivalent and are never used here.
  if(!(binding(db)&&typeof db.batch==='function'))throw failed('discovery_unavailable');
  results=(await db.batch(wanted.map(([,sql])=>db.prepare(sql).bind()))).map(item=>item.results||[]);
 }catch(error){throw failed('discovery_unavailable',error);}
 const rows=Object.fromEntries(wanted.map(([name],index)=>[name,results[index]?.[0]??null])),unreadable=[];
 const parse=(name,row)=>{if(!row?.payload_json)return null;try{return JSON.parse(row.payload_json);}catch{unreadable.push(name);return null;}};
 if(!rows.authority||!rows.transfer||rows.authority.mode!=='d1'||rows.authority.cutover!=='open')throw failed('discovery_unavailable');
 // A missing or malformed lease singleton is not a free lease: `leaseValid` lets the evidence fail closed.
 const leaseValid=!!rows.lease&&Number.isFinite(Number(rows.lease.expires_at))&&(rows.lease.lease_id==null||typeof rows.lease.lease_id==='string');
 const lease=rows.lease?.lease_id?{id:rows.lease.lease_id,expiresAt:Number(rows.lease.expires_at)}:null;
 return {handled:true,statements:wanted.length,unreadable,
  authority:{generation:Number(rows.authority.generation),programmeRunId:rows.authority.programmeRunId??null,publishedProgrammeRunId:rows.authority.publishedProgrammeRunId??null,transfer:rows.transfer.state},
  status:rows.status?{programmeRunId:rows.status.programmeRunId??null,generation:Number(rows.status.generation),record:parse('status',rows.status)}:null,
  checkpoint:rows.checkpoint?{programmeRunId:rows.checkpoint.programmeRunId??null,generation:Number(rows.checkpoint.generation),hopId:rows.checkpoint.hopId??null,record:parse('checkpoint',rows.checkpoint),text:rows.checkpoint.payload_json??null}:null,
  statusText:rows.status?.payload_json??null,
  continuation:rows.continuation?{revision:Number(rows.continuation.revision),programmeRunId:rows.continuation.programmeRunId??null,record:parse('continuation',rows.continuation)}:null,
  workflow:rows.workflow?{revision:Number(rows.workflow.revision),instanceId:rows.workflow.instanceId??null,programmeRunId:rows.workflow.programmeRunId??null,series:rows.workflow.series==null?null:Number(rows.workflow.series),record:parse('workflow',rows.workflow)}:null,
  lease,leaseValid,
  pointer:rows.pointer?{mode:rows.pointer.mode,cutover:rows.pointer.cutover,programmeRunId:rows.pointer.programmeRunId??null,generation:Number(rows.pointer.generation)}:null,
  prior:rows.prior??null,current:rows.current??null};
}
// ADR 0251 decision 4. The pins of a `prior_generation_settled` write, appended to the authority statement that already carries the discovery
// generation compare (so they commit or fail with the record write): the published pointer's run AND generation, the lease condition (no live lease,
// or exactly the lease the caller holds), and the owner's Workflow identity (instance, series, no hold, not quarantined). Any other write passes no
// pins and is byte for byte what it was. Returns [sql, params] and the generation the batch must compare.
function recoveryPinSql(pins){
 // The evaluated record revisions are part of the pin set; `etagMatchesPin` (below) requires the write's own compare-and-swap to be over exactly them.
 if(!pins||typeof pins!=='object')return ['',[],null];
 const pointer=pins.pointer;
 if(!Number.isInteger(pins.generation)||typeof pointer?.programmeRunId!=='string'||!pointer.programmeRunId||!Number.isInteger(pointer.generation))return null;
 let sql=" AND EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND programme_run_id=? AND generation=?)",params=[pointer.programmeRunId,pointer.generation];
 if(typeof pins.leaseId==='string'&&pins.leaseId){sql+=" AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>"+REARM_DB_NOW+")";params.push(pins.leaseId);}
 else if(pins.noLiveLease===true)sql+=" AND NOT EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id IS NOT NULL AND expires_at>"+REARM_DB_NOW+")";
 else return null;
 if(pins.owner){
  if(typeof pins.owner.instanceId!=='string'||!pins.owner.instanceId||!Number.isInteger(pins.owner.series))return null;
  sql+=" AND EXISTS (SELECT 1 FROM discovery_workflow WHERE id=1 AND instance_id=? AND series=? AND COALESCE(json_extract(payload_json,'$.recovery.hold'),0)=0 AND COALESCE(json_extract(payload_json,'$.recovery.quarantined'),0)=0)";
  params.push(pins.owner.instanceId,pins.owner.series);
 }
 return [sql,params,pins.generation];
}
// The caller's compare-and-swap etag must be over exactly the revision the evidence was evaluated on; a pin set that names a revision the write is not
// compare-and-swapping on is a conflict, never carried unused.
function pinnedRevisionMatches(pins,expected,field){return pins&&Number.isInteger(pins[field])&&expected===pins[field];}

// AIR-524 (ADR 0164). `options.expectedProgrammeRunId` is the controlled rollover's generation pin: the same statement that moves the authority
// generation (and so commits the executor-record compare-and-swap) also requires that the Discovery programme, the Discovery published pin and
// the published EPG pointer all still name that run. A publication between the operator's preflight and its swap fails the whole batch, writes
// nothing and answers `stale: true`. Routine record writes pass no option and are byte-for-byte what they were.
const WORKFLOW_GENERATION_PIN_SQL=" AND programme_run_id=? AND published_programme_run_id=? AND EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND programme_run_id=?)";
// Shared pre-flight of every executor-record write: the authority gate, the expected revision, the bound parameters and the in-statement guards (pause, pins). One place, so the plain write
// and the witness plan of AIR-790 can never disagree about what a legitimate write is. Returns `{early}` (the answer, nothing to commit) or the parts.
async function workflowWriteParts(env,record,etag,options){
 const gate=await readAuthority(env);
 if(!gate.ready)return {early:{handled:false,saved:false}};
 const recoveryPins=options?.recoveryPins===undefined?null:recoveryPinSql(options.recoveryPins);
 const expected=etag==null?null:String(etag).startsWith('d1:workflow:')?Number(String(etag).slice('d1:workflow:'.length)):NaN;
 if(etag!=null&&!Number.isInteger(expected))return {early:{handled:true,saved:false}};
 if(options?.recoveryPins!==undefined&&(!recoveryPins||recoveryPins[2]!==gate.generation||!pinnedRevisionMatches(options.recoveryPins,expected,'workflowRevision')))return {early:{handled:true,saved:false,pinConflict:true}};
 const text=JSON.stringify(record??null);
 const where=expected==null?'id=1':'id=1 AND revision=?';
 const params=expected==null?[record?.instanceId??null,record?.programmeRunId??null,Number.isInteger(record?.series)?record.series:null,text]:[record?.instanceId??null,record?.programmeRunId??null,Number.isInteger(record?.series)?record.series:null,text,expected];
 // ADR 0135: the writer that holds the live lease (an in-flight chunk) finishes; a lease-free writer is refused while the pause is open.
 const gatePriority=priorityGuard(gate,admissionBounds(nowMs()),record?.programmeRunId??null,leaseOf(env));
 const pin=typeof options?.expectedProgrammeRunId==='string'&&options.expectedProgrammeRunId?options.expectedProgrammeRunId:null;
 if(options?.expectedProgrammeRunId!==undefined&&!pin)return {early:{handled:true,saved:false,stale:true}};
 return {gate,recoveryPins,expected,where,params,gatePriority,pin};
}
// The answer of a refused write, shared by the plain write and the witness diagnosis: the EPG pause is a TYPED refusal (thrown), a pinned write names a moved generation as `stale`,
// anything else is an ordinary lost compare-and-swap.
async function workflowRefusal(env,parts,record,error){
 const {gate,pin,recoveryPins}=parts;
 await throwIfPriorityPaused(env,gate,error,{programmeRunId:record?.programmeRunId??null});
 if(recoveryPins)return {handled:true,saved:false,pinConflict:true};
 if(pin){
  // The answer says why the pinned write failed: a moved generation is `stale`, anything else stays an ordinary lost compare-and-swap.
  let now=null;try{now=await one(database(env),'SELECT a.programme_run_id AS programmeRunId, a.published_programme_run_id AS publishedProgrammeRunId, e.programme_run_id AS epgProgrammeRunId FROM discovery_authority a, published_epg_authority e WHERE a.id=1 AND e.id=1');}catch{}
  if(!now||now.programmeRunId!==pin||now.publishedProgrammeRunId!==pin||now.epgProgrammeRunId!==pin)return {handled:true,saved:false,stale:true};
 }
 return {handled:true,saved:false};
}
export async function writeWorkflow(env,record,etag,options={}){
 const parts=await workflowWriteParts(env,record,etag,options);
 if(parts.early)return parts.early;
 const {gate,recoveryPins,where,params,gatePriority,pin}=parts;
 try{
  await commit(database(env),[
   [`UPDATE discovery_workflow SET instance_id=?, programme_run_id=?, series=?, payload_json=?, revision=revision+1 WHERE ${where}`,params],
   ['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND changes()=1'+(pin?WORKFLOW_GENERATION_PIN_SQL:'')+(recoveryPins?recoveryPins[0]:'')+gatePriority[0],[gate.generation,...(pin?[pin,pin,pin]:[]),...(recoveryPins?recoveryPins[1]:[]),...gatePriority[1]]],
   [FENCE_SQL,[]],
  ]);
 }catch(error){
  if(error.code==='discovery_fence')return workflowRefusal(env,parts,record,error);
  throw error;
 }
 return {handled:true,saved:true};
}
// AIR-790 (ADR 0240 decision 5, class (b), same database). The executor-record write as WITNESS statements of the shared Events publisher: `publishEvent(env,event,{witness})` appends them to ITS batch and asserts
// each one's change count at commit, so the Event (first visibility, a replay, `report_failed -> final`, a stale outcome) and the record that stops carrying its outbox entry commit or roll back together.
// The same guards as `writeWorkflow` (the revision compare-and-swap, the generation compare, the pause, the pins), with ONE difference forced by the sink: the publisher's assertion
// INSERT resets `changes()`, so the `changes()=1` chain and the `discovery_cas` statement are replaced by the explicit revision condition and the publisher's own per-statement postcondition.
// A write without an etag or with a malformed one is not planned. Never executes anything. `diagnose(error)` turns a refused batch into the same TYPED refusals as the plain write
// (it THROWS `discovery_epg_priority`) or answers `{stale|pinConflict|saved:false}`.
export async function planWorkflowWitness(env,record,etag,options={}){
 if(etag==null)return {handled:true,saved:false};
 const parts=await workflowWriteParts(env,record,etag,options);
 if(parts.early)return parts.early;
 const {gate,recoveryPins,where,params,gatePriority,pin,expected}=parts;
 const db=database(env);
 if(!binding(db))return {handled:true,saved:false};
 const statements=[
  [`UPDATE discovery_workflow SET instance_id=?, programme_run_id=?, series=?, payload_json=?, revision=revision+1 WHERE ${where}`,params],
  ['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND EXISTS (SELECT 1 FROM discovery_workflow WHERE id=1 AND revision=?)'+(pin?WORKFLOW_GENERATION_PIN_SQL:'')+(recoveryPins?recoveryPins[0]:'')+gatePriority[0],[gate.generation,expected+1,...(pin?[pin,pin,pin]:[]),...(recoveryPins?recoveryPins[1]:[]),...gatePriority[1]]],
 ];
 return {handled:true,saved:false,planned:true,witness:statements.map(([sql,binds])=>({statement:db.prepare(sql).bind(...binds),changes:1})),diagnose:error=>workflowRefusal(env,parts,record,error)};
}

export async function readObservationIndex(env,options={}){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,index:null};
 if(gate.transfer==='loading')throw failed('discovery_incomplete');
 if(!gate.programmeRunId)return {handled:true,index:{programmeRunId:null,manifest:null,manifestEtag:null,records:[],state:'unavailable',reasons:['no_published_generation'],generation:null,indexScope:options.scope||'current_unresolved_with_decision',resolutionEtag:null}};
 if(options.expectedGeneration!=null&&options.expectedGeneration!==gate.generation)return {handled:true,index:{programmeRunId:gate.programmeRunId,manifest:null,manifestEtag:'d1:'+gate.generation,records:[],state:'stale',reasons:['generation_moved'],generation:{phase:'published',programmeRunId:gate.programmeRunId,identityAuthority:'d1'},indexScope:options.scope||'current_unresolved_with_decision',resolutionEtag:'d1:'+gate.generation}};
 const verified=options.scope==='current_verified';
 // `keys`: the same keyed read for a named set of observations.
 const named=Array.isArray(options.keys)?options.keys:null;
 const keyed=!!named||typeof options.key==='string'&&options.key.length>0;
 const limit=Number.isInteger(options.limit)?options.limit:INDEX_CAP;
 const rows=keyed
  ?await many(database(env),`SELECT o.observation_key, o.payload_json, o.evidence_key, d.payload_json AS decision_json, d.decision_hash, d.status, d.terminal_reason FROM discovery_observation o JOIN discovery_decision d ON d.observation_key=o.observation_key WHERE o.source_key='active' AND o.residence='active' AND o.observation_key ${named?'IN (SELECT value FROM json_each(?))':'=?'} AND d.status IS NOT NULL AND d.status<>'excluded_nonfilm' AND ${verified?'d.status=\'verified\'':'d.status<>\'verified\''}`,[named?JSON.stringify(named):options.key])
  :await many(database(env),`SELECT o.observation_key, o.payload_json, o.evidence_key, d.payload_json AS decision_json, d.decision_hash, d.status, d.terminal_reason FROM discovery_observation o JOIN discovery_decision d ON d.observation_key=o.observation_key WHERE o.source_key='active' AND o.residence='active' AND d.status IS NOT NULL AND d.status<>'excluded_nonfilm' AND ${verified?'d.status=\'verified\'':'d.status<>\'verified\''} ORDER BY CASE WHEN d.terminal_reason IS NOT NULL THEN 0 ELSE 1 END, o.observation_key LIMIT ?`,[limit+1]);
 const capped=!keyed&&rows.length>limit;
 const wanted=keyed?rows:rows.slice(0,limit);
 // The shows of the wanted observations are read by ONE statement that takes the keys as one JSON parameter (D1 binds at most 100 parameters): the owner Limb reads up to INDEX_CAP
 // records, and a statement each 80 keys was 38 of the statements of one identity work load (AIR-1030, ADR 0273 section 7).
 const showsByKey=new Map();
 if(wanted.length){
  const found=await many(database(env),"SELECT observation_key, channel_id, channel, start_ms, end_ms FROM discovery_observation_show WHERE source_key='active' AND observation_key IN (SELECT value FROM json_each(?)) ORDER BY observation_key, ordinal",[JSON.stringify(wanted.map(row=>row.observation_key))]);
  for(const show of found){
   const list=showsByKey.get(show.observation_key);
   if(list)list.push(show);else showsByKey.set(show.observation_key,[show]);
  }
 }
 const records=[];
 for(const row of wanted){
  let payload,decision;try{payload=JSON.parse(row.payload_json);decision=JSON.parse(row.decision_json);}catch{return {handled:true,index:indexShell(gate,'malformed')};}
  if(await decisionHash(decision)!==row.decision_hash)return {handled:true,index:indexShell(gate,'malformed')};
  const shows=showsByKey.get(row.observation_key)||[];
  records.push({...payload,key:row.observation_key,shows:shows.map(show=>({channelId:show.channel_id,channel:show.channel,start:show.start_ms,end:show.end_ms})),decision,decisionHash:row.decision_hash,programmeRunId:gate.programmeRunId});
 }
 const again=await readAuthority(env);
 if(again.generation!==gate.generation)return {handled:true,index:{...indexShell(gate,'stale'),reasons:['generation_moved']}};
 return {handled:true,index:{programmeRunId:gate.programmeRunId,manifest:{programmeRunId:gate.programmeRunId,writtenAt:new Date().toISOString(),writer:{kind:'d1'},coverage:{complete:!capped,scope:verified?'current_verified':'current_unresolved_with_decision'},counts:null},manifestEtag:'d1:'+gate.generation,records,state:'fresh',reasons:[],generation:{phase:'published',programmeRunId:gate.programmeRunId,identityAuthority:'d1'},indexScope:verified?'current_verified':'current_unresolved_with_decision',resolutionEtag:'d1:'+gate.generation}};
}
function indexShell(gate,state){return {programmeRunId:gate.programmeRunId,manifest:null,manifestEtag:'d1:'+gate.generation,records:[],state,reasons:[state],generation:{phase:'published',programmeRunId:gate.programmeRunId,identityAuthority:'d1'},indexScope:'current_unresolved_with_decision',resolutionEtag:'d1:'+gate.generation};}

const INTENT_INSERT_SQL="INSERT INTO discovery_intent (idempotency_key, kind, state, observation_key, before_json, receipt_json, issued_json, command_json, expected_hash, expires_at, generation) VALUES (?,?,'approved',?,NULL,NULL,?,?,?,?,?)";
function intentInsert(spec,generation){
 if(!spec?.idempotencyKey||!spec.observationKey)throw failed('discovery_conflict');
 const issued=spec.issued&&typeof spec.issued==='object'?JSON.stringify(spec.issued):null;
 const command=spec.command&&typeof spec.command==='object'?JSON.stringify(spec.command):null;
 return [INTENT_INSERT_SQL,[spec.idempotencyKey,spec.kind,spec.observationKey,issued,command,typeof spec.expectedHash==='string'?spec.expectedHash:null,Number.isFinite(spec.expiresAt)?spec.expiresAt:null,generation]];
}
function intentFromRow(row){
 let issued=null,command=null,receipt=null,before=null;
 try{issued=row.issued_json?JSON.parse(row.issued_json):null;command=row.command_json?JSON.parse(row.command_json):null;receipt=row.receipt_json?JSON.parse(row.receipt_json):null;before=row.before_json?JSON.parse(row.before_json):null;}catch{throw failed('discovery_unavailable');}
 return {idempotencyKey:row.idempotency_key,kind:row.kind,state:row.state,observationKey:row.observation_key,before,receipt,issued,command,expectedHash:row.expected_hash??null,expiresAt:row.expires_at==null?null:Number(row.expires_at),generation:row.generation==null?null:Number(row.generation)};
}
export async function putIntent(env,spec){
 return (await putIntentEach(env,[spec]))[0];
}
// Independent approved intents in shared batches (ADR 0330); a refused batch is resent one by one. -> [{saved}] in the order given.
export async function putIntentEach(env,specs){
 const gate=await readAuthority(env);
 assertOpen(gate);
 const db=database(env),out=[];
 for(let at=0;at<specs.length;at+=STATEMENT_CAP){
  const chunk=specs.slice(at,at+STATEMENT_CAP),statements=chunk.map(spec=>intentInsert(spec,gate.generation));
  if(chunk.length>1){
   try{await commit(db,statements);out.push(...chunk.map(()=>({saved:true})));continue;}catch{/* one by one */}
  }
  for(const [index,statement] of statements.entries()){
   try{await commit(db,[statement]);out.push({saved:true});}
   catch(error){
    if(error.code!=='discovery_conflict')throw error;
    // A shared batch whose reply was lost left the row itself: the same issued confirmation.
    const own=chunk.length>1&&(await one(db,'SELECT issued_json FROM discovery_intent WHERE idempotency_key=?',[chunk[index].idempotencyKey]))?.issued_json===statement[1][3];
    out.push({saved:own});
   }
  }
 }
 return out;
}
export async function readIntent(env,idempotencyKey){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,intent:null};
 const row=await one(database(env),'SELECT idempotency_key, kind, state, observation_key, before_json, receipt_json, issued_json, command_json, expected_hash, expires_at, generation FROM discovery_intent WHERE idempotency_key=?',[idempotencyKey]);
 return {handled:true,intent:row?intentFromRow(row):null};
}
// AIR-1200 (ADR 0313 decision 6): adds `filmAdded` to the command of a still approved intent. A compare-and-swap on the stored command; false when it did not land.
export async function amendIntentCommand(env,idempotencyKey,previous,next){
 const gate=await readAuthority(env);
 assertOpen(gate);
 const db=database(env),value=JSON.stringify(next);
 await commit(db,[['UPDATE discovery_intent SET command_json=? WHERE idempotency_key=? AND state=\'approved\' AND command_json=?',[value,idempotencyKey,JSON.stringify(previous)]]]);
 const row=await one(db,'SELECT state, command_json FROM discovery_intent WHERE idempotency_key=?',[idempotencyKey]);
 return row?.state==='approved'&&row.command_json===value;
}
// ADR 0313 decision 8: the observations whose current decision is an owner assign of this movie. `discovery_decision` has no index on the movie id.
export async function readOwnerAssignKeys(env,tmdbId){
 assertOpen(await readAuthority(env));
 const rows=await many(database(env),'SELECT observation_key, payload_json FROM discovery_decision WHERE tmdb_id=?',[String(tmdbId)]);
 return rows.filter(row=>{const owner=JSON.parse(row.payload_json)?.ownerIdentity;return owner?.effect==='assign'&&String(owner.tmdbId)===String(tmdbId);}).map(row=>row.observation_key);
}
// The marks «Не фильм» that the history proves were written over the named decision version, also when they were taken back since. A mark and its history
// row are one batch, so a key that is not returned was never marked from that version. -> Set of keys.
export async function readOwnerMarkProofs(env,list){
 const proven=new Set();
 if(!list.length)return proven;
 const rows=await many(database(env),"SELECT observation_key, payload_json FROM discovery_decision_history WHERE observation_key IN (SELECT value FROM json_each(?)) AND writer='discovery_reconsider'",[JSON.stringify(list.map(item=>item.key))]);
 const expected=new Map(list.map(item=>[item.key,item.expectedDecisionHash]));
 for(const row of rows){
  const previous=JSON.parse(row.payload_json)?.ownerNotFilm?.previous;
  if(previous&&await decisionHash(previous)===expected.get(row.observation_key))proven.add(row.observation_key);
 }
 return proven;
}
const IDENTITY_HISTORY_CAP=200;
// ADR 0178: the stored rows a revoke is proven from. Read only: one intent by primary key, the history of ONE observation
// (bounded) and its current decision. No scan, no TMDB, no write.
export async function readIdentityActionEvidence(env,requestId,key){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false};
 const stored=await readIntent(env,requestId);
 if(!stored.intent)return {handled:true,intent:null};
 if(stored.intent.observationKey!==key)return {handled:true,intent:stored.intent,wrongObservation:true};
 const rows=await many(database(env),'SELECT revision, writer, written_at, payload_json FROM discovery_decision_history WHERE observation_key=? ORDER BY revision LIMIT ?',[key,IDENTITY_HISTORY_CAP+1]);
 if(rows.length>IDENTITY_HISTORY_CAP)return {handled:true,intent:stored.intent,bounded:true};
 const row=await one(database(env),'SELECT decision_hash, payload_json FROM discovery_decision WHERE observation_key=?',[key]);
 let history=[],current=null;
 try{
  history=rows.map(item=>({revision:Number(item.revision),writer:item.writer,at:item.written_at,payload:JSON.parse(item.payload_json)}));
  current=row?JSON.parse(row.payload_json):null;
 }catch{return {handled:true,intent:stored.intent,malformed:true};}
 if(row&&await decisionHash(current)!==row.decision_hash)return {handled:true,intent:stored.intent,malformed:true};
 return {handled:true,intent:stored.intent,history,current,decisionHash:row?.decision_hash??null,generation:gate.generation,programmeRunId:gate.programmeRunId};
}
// ADR 0178: whether the intent table accepts the `identity_revoke` kind (schema 27 applied). A read of the stored table
// definition only: it tells a missing migration apart from an unrelated D1 fault, which the caller must not mistake for it.
export async function revokeSchemaReady(env){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,ready:false};
 const row=await one(database(env),"SELECT sql FROM sqlite_master WHERE type='table' AND name='discovery_intent'");
 return {handled:true,ready:typeof row?.sql==='string'&&row.sql.includes("'identity_revoke'")};
}
// ---------------------------------------------------------------------------------------------------------------------
// ADR 0181 (AIR-131): group assign of selected observations. Every function here is a bounded D1 read or the one atomic issuance
// batch. None calls TMDB, reads R2, starts a chunk or writes on a read path. The caps are passed in by the caller (the pure
// domain module owns them) so this module needs no import.
// ---------------------------------------------------------------------------------------------------------------------
export async function readGateSnapshot(env){
 const gate=await readAuthority(env);
 if(!gate.ready)return {ready:false};
 return {ready:true,programmeRunId:gate.programmeRunId,generation:gate.generation};
}
// The catalogue Film of the anchor: one primary-key read of its admission, never the whole catalogue.
export async function readGroupFilm(env,tmdbId){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false};
 const id=typeof tmdbId==='string'?tmdbId:String(tmdbId??'');
 if(!/^[1-9]\d{0,11}$/.test(id))return {handled:true,film:null,reason:'invalid'};
 const row=await one(database(env),'SELECT film_id, tmdb_id, media_kind, state, payload_json FROM discovery_admission WHERE film_id=?',['tmdb_'+id]);
 if(!row)return {handled:true,film:null,reason:'missing'};
 if(row.media_kind!=='movie'||String(row.tmdb_id)!==id)return {handled:true,film:null,reason:'not_movie'};
 let film=null;
 try{film=row.payload_json?JSON.parse(row.payload_json):null;}catch{return {handled:true,film:null,reason:'malformed'};}
 if(!film||typeof film!=='object'||Array.isArray(film))return {handled:true,film:null,reason:'malformed'};
 return {handled:true,film,reason:row.state==='current'?null:'not_current'};
}
// One primary-key prefix range per anchor, ordered, with `limit` rows each. A range on (source_key, observation_key) is an index
// SEARCH; a title or confirmed-id predicate is not and is never used here.
export async function readGroupCandidates(env,ranges,limit){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false};
 const db=database(env);
 const perAnchor=[];
 for(const range of ranges){
  const rows=await many(db,"SELECT observation_key FROM discovery_observation WHERE source_key='active' AND residence='active' AND seen_in_latest=1 AND observation_key>=? AND observation_key<? ORDER BY observation_key LIMIT ?",[range.from,range.to,limit]);
  perAnchor.push({anchor:range.anchor,rows:rows.map(row=>({key:row.observation_key}))});
 }
 // Closing readback: the authority must still be the one the reads started under, or the result is torn and refused.
 const closing=await readAuthority(env);
 const torn=!closing.ready||closing.programmeRunId!==gate.programmeRunId||closing.generation!==gate.generation;
 return {handled:true,torn,perAnchor,gate:{programmeRunId:gate.programmeRunId,generation:gate.generation}};
}
// The per-key D1 proof, read fresh: the observation row, its decision with the stored hash checked against the payload, the shows.
// Constant queries for the whole key list (at most `cap` keys, below the bind limit).
export async function readGroupProofs(env,keys,cap,showCap=20){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false};
 const list=[...new Set(Array.isArray(keys)?keys.filter(key=>typeof key==='string'&&key):[])];
 if(list.length>cap)throw failed('discovery_conflict');
 const proofs={};
 if(list.length){
  const db=database(env),marks=list.map(()=>'?').join(',');
  const [observations,decisions,shows]=await Promise.all([
   many(db,"SELECT observation_key, programme_run_id, evidence_key, confirmed_tmdb_id, seen_in_latest, payload_json FROM discovery_observation WHERE source_key='active' AND residence='active' AND observation_key IN ("+marks+")",list),
   many(db,'SELECT observation_key, decision_hash, payload_json FROM discovery_decision WHERE observation_key IN ('+marks+')',list),
   // At most showCap+1 rows per key (a window over the primary key): the extra row only proves the proof is incomplete.
   many(db,"SELECT observation_key, ordinal, channel_id, channel, start_ms, end_ms FROM (SELECT observation_key, ordinal, channel_id, channel, start_ms, end_ms, ROW_NUMBER() OVER (PARTITION BY observation_key ORDER BY ordinal) AS rn FROM discovery_observation_show WHERE source_key='active' AND observation_key IN ("+marks+")) WHERE rn<=? ORDER BY observation_key, ordinal",[...list,showCap+1]),
  ]);
  for(const key of list)proofs[key]={key,observation:null,decision:null,decisionHash:null,hashOk:false,shows:[],showsComplete:true};
  for(const row of observations){
   let item=null;try{item=JSON.parse(row.payload_json);}catch{item=null;}
   proofs[row.observation_key].observation=item&&typeof item==='object'&&!Array.isArray(item)?{...item,key:row.observation_key,evidenceKey:row.evidence_key??null,confirmedTmdbId:row.confirmed_tmdb_id??item.confirmedTmdbId??null,belongsToPublishedRun:row.programme_run_id===gate.programmeRunId&&Number(row.seen_in_latest)===1}:null;
  }
  for(const row of decisions){
   let payload=null;try{payload=JSON.parse(row.payload_json);}catch{payload=null;}
   const proof=proofs[row.observation_key];
   proof.decision=payload&&typeof payload==='object'&&!Array.isArray(payload)?payload:null;
   proof.decisionHash=row.decision_hash;
   proof.hashOk=proof.decision!==null&&await decisionHash(proof.decision)===row.decision_hash;
  }
  for(const row of shows){
   const proof=proofs[row.observation_key];
   if(!proof)continue;
   if(proof.shows.length<showCap)proof.shows.push({channelId:row.channel_id,channel:row.channel,start:row.start_ms,end:row.end_ms});
   else proof.showsComplete=false;
  }
 }
 const closing=await readAuthority(env);
 const torn=!closing.ready||closing.programmeRunId!==gate.programmeRunId||closing.generation!==gate.generation;
 return {handled:true,torn,proofs,gate:{programmeRunId:gate.programmeRunId,generation:gate.generation}};
}
export async function readWriterActive(env){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false};
 const row=await one(database(env),'SELECT lease_id, expires_at FROM discovery_lease WHERE id=1');
 return {handled:true,active:Boolean(row?.lease_id)&&Number(row.expires_at)>nowMs()};
}
// All children of one group in ONE D1 batch (one transaction): all N rows or none. A key already used is `saved:false`, nothing written.
export async function putIntents(env,specs,cap){
 const gate=await readAuthority(env);
 assertOpen(gate);
 if(!Array.isArray(specs)||!specs.length||specs.length>cap||specs.length>STATEMENT_CAP)throw failed('discovery_conflict');
 const statements=specs.map(spec=>intentInsert(spec,gate.generation));
 try{await commit(database(env),statements);}
 catch(error){if(error.code==='discovery_conflict')return {saved:false};throw error;}
 return {saved:true};
}
// The children of a group by their derived keys, in the order asked. A key with no row is simply absent from the answer.
export async function readIntents(env,keys){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false,intents:[]};
 const list=[...new Set(Array.isArray(keys)?keys:[])];
 if(!list.length)return {handled:true,intents:[]};
 const rows=await many(database(env),'SELECT idempotency_key, kind, state, observation_key, before_json, receipt_json, issued_json, command_json, expected_hash, expires_at, generation FROM discovery_intent WHERE idempotency_key IN (SELECT value FROM json_each(?))',[JSON.stringify(list)]);
 const byKey=new Map(rows.map(row=>[row.idempotency_key,intentFromRow(row)]));
 return {handled:true,intents:list.map(key=>byKey.get(key)).filter(Boolean)};
}
// The approved -> running transition of one or several intents (each with the stored decision it replaces), under the lease. One intent is the single fence
// statement; several move the generation once and assert each transition by its own row count.
const RUNNING_SQL='UPDATE discovery_intent SET state=\'running\', before_json=? WHERE idempotency_key=? AND state=\'approved\'';
async function markIntentsRunning(env,items,lease){
 const gate=await readAuthority(env);
 assertOpen(gate);
 const update=item=>[RUNNING_SQL,[JSON.stringify(item.before??null),item.idempotencyKey]];
 await commit(database(env),items.length===1?[
  update(items[0]),
  ['UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND changes()=1 AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>?)',[gate.generation,lease.id,nowMs()]],
  [FENCE_SQL,[]],
 ]:[fence(gate,lease),[FENCE_SQL,[]],...items.flatMap(item=>[update(item),[FENCE_SQL,[]]])]);
}
// An intent `running` without a receipt wrote nothing: its decision and its receipt are one batch. Its holder may still be about to send that batch, so the
// caller holds the Discovery lease: the batch of any earlier holder is then refused by its own lease fence. Back to `approved`, it can be executed again.
export async function releaseRunningIntents(env,ids,lease){
 const gate=await readAuthority(env);
 assertOpen(gate);
 await commit(database(env),[fence(gate,lease),[FENCE_SQL,[]],['UPDATE discovery_intent SET state=\'approved\', before_json=NULL WHERE state=\'running\' AND receipt_json IS NULL AND idempotency_key IN (SELECT value FROM json_each(?))',[JSON.stringify(ids)]]]);
}
export async function markIntentRunning(env,spec){
 assertOpen(await readAuthority(env));
 const lease=spec.lease||leaseOf(env);
 if(!lease)throw failed('discovery_lease');
 await markIntentsRunning(env,[spec],lease);
 return {running:true};
}
// AIR-1187 (ADR 0142 amendment): an owner assign attaches the observation's showings at once, through the same guarded slot writer the chunk uses, under the caller's
// lease. The decision is already committed: a refusal or a failure here changes nothing about it and the next chunk's replay repairs the rows.
const carriesAssign=(decision,requestId)=>decision?.status==='verified'&&decision.ownerIdentity?.effect==='assign'&&decision.ownerIdentity.requestId===requestId;
function logUnattached(requestId,reason){console.log(JSON.stringify({event:'discovery_owner_attach_none',requestId,reason}));}
export async function attachOwnerAssign(env,key,decision,requestId,lease){
 await attachOwnerAssigns(env,[{key,decision,requestId}],lease);
}
// The same for a list: one shared attachment; when it fails each observation is attached alone, so one failure does not lose the others.
export async function attachOwnerAssigns(env,list,lease){
 const items=list.filter(item=>carriesAssign(item.decision,item.requestId));
 if(!items.length)return;
 let results;
 try{results=await assignSlotsMany(env,items.map(item=>({observationKey:item.key,expectedFilmId:item.decision.filmId})),{lease});}
 catch(error){
  if(items.length===1){logUnattached(items[0].requestId,error?.code||'failed');return;}
  for(const item of items)await attachOwnerAssigns(env,[item],lease);
  return;
 }
 for(const [index,result] of results.entries())if(!result.outcomes.assigned&&!result.outcomes.present)logUnattached(items[index].requestId,result.reason||Object.keys(result.outcomes).find(name=>result.outcomes[name])||'no_slot');
}
// A repeated confirmation (receipt or replay path): the decision to attach for, or null when it no longer carries this request or no slot of the observation is
// without a row. One keyed read, so a finished replay takes no lease and writes nothing.
const UNATTACHED_SQL="SELECT d.observation_key, d.payload_json FROM discovery_decision d JOIN discovery_observation o ON o.source_key='active' AND o.observation_key=d.observation_key JOIN published_epg_authority a ON a.id=1 AND a.mode='d1' AND a.cutover='open' AND a.programme_run_id=o.programme_run_id WHERE d.observation_key IN (SELECT value FROM json_each(?)) AND o.residence='active' AND o.seen_in_latest=1 AND EXISTS (SELECT 1 FROM discovery_observation_show s WHERE s.source_key='active' AND s.observation_key=o.observation_key AND NOT EXISTS (SELECT 1 FROM published_epg_show p INDEXED BY published_epg_show_by_generation WHERE p.programme_run_id=a.programme_run_id AND p.channel_id=s.channel_id AND p.start_ms=s.start_ms))";
export async function unattachedOwnerAssign(env,key,requestId){
 return (await unattachedOwnerAssigns(env,[{key,requestId}]))[0]?.decision??null;
}
// -> the {key, requestId, decision} of the list that still have a showing to attach.
export async function unattachedOwnerAssigns(env,list){
 if(!list.length)return [];
 try{
  const rows=new Map((await many(database(env),UNATTACHED_SQL,[JSON.stringify(list.map(item=>item.key))])).map(row=>[row.observation_key,JSON.parse(row.payload_json)]));
  return list.map(item=>({...item,decision:rows.get(item.key)??null})).filter(item=>carriesAssign(item.decision,item.requestId));
 }catch{return [];}
}
export async function ownerDecision(env,spec){
 const [result]=await ownerDecisionMany(env,[spec]);
 if(result.error)throw result.error;
 return result;
}
// The one owner decision writer (ADR 0330), for a list of independent intents. Each item is atomic and judged alone; the reads are set reads and the writes are
// packed into fenced batches. -> one {outcome, receipt?} per spec, or {error} for one whose evidence could not be prepared.
export async function ownerDecisionMany(env,specs,{beforeWrite}={}){
 const gate=await readAuthority(env);
 assertOpen(gate);
 const results=specs.map(()=>null);
 if(!specs.length)return results;
 const db=database(env);
 const stored=async ids=>{
  const read=await readIntents(env,ids);
  if(!read.handled)throw failed('discovery_not_authoritative');
  return new Map(read.intents.map(intent=>[intent.idempotencyKey,intent]));
 };
 const intents=await stored(specs.map(spec=>spec.idempotencyKey));
 const originalIds=[...intents.values()].map(intent=>intent.receipt?null:intent.command?.supersedes?.requestId).filter(id=>typeof id==='string');
 const originals=originalIds.length?await stored(originalIds):new Map();
 let pending=[];const replayed=[];
 for(const [index,spec] of specs.entries()){
  const intent=intents.get(spec.idempotencyKey);
  const settle=outcome=>{results[index]=outcome;};
  if(!intent){settle({outcome:'missing'});continue;}
  if(intent.receipt){
   settle({outcome:'replay',receipt:intent.receipt});
   replayed.push({key:intent.observationKey,requestId:spec.idempotencyKey,lease:spec.lease||leaseOf(env)});
   continue;
  }
  if(intent.state==='running'){settle({outcome:'unknown'});continue;}
  if(intent.expiresAt!=null){if(intent.expiresAt<=nowMs()){settle({outcome:'expired'});continue;}}
  else if(spec.expiresAt!=null&&spec.expiresAt<=nowMs()){settle({outcome:'expired'});continue;}
  const key=intent.observationKey;
  if(spec.key&&spec.key!==key){settle({outcome:'conflict'});continue;}
  if(intent.expectedHash&&spec.expectedHash&&spec.expectedHash!==intent.expectedHash){settle({outcome:'conflict'});continue;}
  const expectedHash=intent.expectedHash||spec.expectedHash;
  let superseded=null,refused=false;
  if(intent.command&&spec.next){
   const command=intent.command;
   if(command.effect==='assign'&&(String(spec.next.tmdbId)!==String(command.tmdbId)||spec.next.status!=='verified'))refused=true;
   if(command.effect==='reject'){
    const ids=Array.isArray(spec.next.rejectedTmdbIds)?spec.next.rejectedTmdbIds.map(String):[];
    if(!ids.includes(String(command.tmdbId)))refused=true;
   }
   // ADR 0178: a revoke has its own typed branch and is never passed through the assign/reject checks above.
   if(command.effect==='revoke'&&(intent.kind!=='identity_revoke'||!revokeWriteMatches(command,spec.next)))refused=true;
   // A supersede is bound to the original same-observation action and to the exact current hash, or it is refused.
   if(!refused&&command.supersedes){
    const sup=command.supersedes,original=originals.get(sup?.requestId);
    if(intent.kind==='identity_revoke'||!sup||typeof sup.requestId!=='string'||typeof sup.decisionHash!=='string'||sup.decisionHash!==expectedHash
     ||!original||original.observationKey!==key||original.state!=='receipt'||!original.receipt||!['identity_assign','identity_reject'].includes(original.kind))refused=true;
    else superseded=original;
   }
  }
  if(refused||intent.kind==='identity_revoke'&&intent.command?.effect!=='revoke'){settle({outcome:'conflict'});continue;}
  pending.push({index,spec:{...spec,key,expectedHash},intent,superseded,key});
 }
 if(pending.length){
  const rows=new Map((await many(db,'SELECT observation_key, decision_hash, payload_json FROM discovery_decision WHERE observation_key IN (SELECT value FROM json_each(?))',[JSON.stringify(pending.map(item=>item.key))])).map(row=>[row.observation_key,row]));
  const next=[];
  for(const item of pending){
   const row=rows.get(item.key);
   let previous=null;try{previous=row?JSON.parse(row.payload_json):null;}catch{results[item.index]={outcome:'malformed'};continue;}
   if(!row||await decisionHash(previous)!==row.decision_hash||row.decision_hash!==item.spec.expectedHash){results[item.index]={outcome:'conflict'};continue;}
   // ADR 0178, section 3: a supersede replaces the LIVE effective assertion. The original must still be carried by the decision this write is about to replace (same CAS hash, same fence).
   if(item.superseded&&!originalStillEffective(item.superseded,previous)){results[item.index]={outcome:'conflict'};continue;}
   const lease=item.spec.lease||leaseOf(env);
   if(!lease){results[item.index]={outcome:'lease'};continue;}
   next.push({...item,previous,lease});
  }
  pending=next;
 }
 const written=[];
 const settleWritten=(unit,receipt)=>{results[unit.index]={outcome:'written',receipt};written.push({key:unit.key,decision:unit.spec.next,requestId:unit.spec.idempotencyKey,lease:unit.lease});};
 const unknown=unit=>{results[unit.index]={outcome:'unknown'};};
 if(pending.length){
  const carried=await carriedRows(db);
  // ADR 0215 decision 6 (E2c): the evidence statements of an owner step are prepared BEFORE the intent turns `running`, so a failure here leaves the intent approved.
  const plan=async items=>{
   const revisions=new Map((await many(db,'SELECT observation_key, MAX(revision) AS revision FROM discovery_decision_history WHERE observation_key IN (SELECT value FROM json_each(?)) GROUP BY observation_key',[JSON.stringify(items.map(item=>item.key))])).map(row=>[row.observation_key,Number(row.revision)]));
   const units=[];
   for(const item of items){
    let evidence;
    try{evidence=await ownerEvidence(env,{intent:item.intent,superseded:item.superseded,key:item.key,next:item.spec.next,historyWriter:item.spec.writer||'owner',expectedHash:item.spec.expectedHash,revision:(revisions.get(item.key)??0)+1});}
    catch(error){results[item.index]={error:failed('discovery_unavailable',error)};continue;}
    if(evidence.refused){results[item.index]={outcome:'conflict'};continue;}
    const nextHash=await decisionHash(item.spec.next);
    const unit={...item,evidence,nextHash,receipt:item.spec.receipt||{state:'applied',decisionHash:nextHash}};
    // The statement count does not depend on the generation, which is bound when the batch is sent.
    unit.statements=ownerStatements(unit,carried,{generation:0,programmeRunId:null}).statements;
    units.push(unit);
   }
   return units;
  };
  const commitChunk=async(chunk,running=false)=>{
   const lease=chunk[0].lease,failedChunk=()=>chunk.length===1?unknown(chunk[0]):alone(chunk);
   const halted=await askBeforeWrite(beforeWrite,chunk.map(unit=>unit.key));
   // Nothing of this batch is sent. An intent an earlier attempt left `running` stays so until it is released.
   if(halted){for(const unit of chunk)results[unit.index]={outcome:'halted',reason:halted};return;}
   try{if(!running)await markIntentsRunning(env,chunk.map(unit=>({idempotencyKey:unit.spec.idempotencyKey,before:unit.previous})),lease);}
   catch{return failedChunk();}
   try{
    const fresh=await readAuthority(env);
    await commitUnits(db,fresh,lease,chunk.map(unit=>ownerStatements(unit,carried,fresh)));
   }catch{return failedChunk();}
   for(const unit of chunk)settleWritten(unit,JSON.parse(JSON.stringify(unit.receipt)));
  };
  // A refused shared batch: each item is settled from its stored intent (a lost reply left a receipt) or written alone, with its evidence planned again.
  const alone=async chunk=>{
   for(const unit of chunk){
    try{
     const intent=(await readIntent(env,unit.spec.idempotencyKey)).intent;
     if(intent?.receipt){settleWritten(unit,intent.receipt);continue;}
     const [again]=await plan([unit]);
     if(again)await commitChunk([again],intent?.state==='running');
    }catch{unknown(unit);}
   }
  };
  for(const chunk of packUnits(await plan(pending)))await commitChunk(chunk);
 }
 // The attachment follows the committed decisions; the items of one lease share one attachment.
 const attach=[...written,...await unattachedOwnerAssigns(env,replayed.filter(item=>item.lease))];
 for(const lease of new Set(attach.map(item=>item.lease)))await attachOwnerAssigns(env,attach.filter(item=>item.lease===lease),lease);
 return results;
}
function ownerStatements(unit,carried,gate){
 const {spec,previous,evidence,nextHash,receipt}=unit,next=spec.next,kind=mediaKind(next);
 return {
  guardSql:' AND EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND decision_hash=?) AND EXISTS (SELECT 1 FROM discovery_intent WHERE idempotency_key=? AND state=\'running\')',
  guardParams:[spec.key,spec.expectedHash,spec.idempotencyKey],
  statements:[
   ...evidence.before,
   ['INSERT INTO discovery_decision_history (observation_key, revision, generation, written_at, writer, payload_json) SELECT ?, COALESCE((SELECT MAX(revision)+1 FROM discovery_decision_history WHERE observation_key=?),1), ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND decision_hash=?)',[spec.key,spec.key,gate.generation,new Date().toISOString(),spec.writer||'owner',JSON.stringify(next),spec.key,spec.expectedHash]],
   ['UPDATE discovery_decision SET programme_run_id=?, generation=?, status=?, attempts=?, evidence_key=?, terminal_reason=?, retry_at=?, tmdb_id=?, media_kind=?, film_id=?, decision_hash=?, payload_json=? WHERE observation_key=? AND decision_hash=?',[gate.programmeRunId,gate.generation+1,next.status??null,Number.isInteger(next.attempts)?next.attempts:null,next.evidenceKey??null,next.terminalReason??null,next.retryAt??null,next.tmdbId==null?null:String(next.tmdbId),next.tmdbId==null?null:kind,next.filmId??null,nextHash,JSON.stringify(next),spec.key,spec.expectedHash]],
   [FENCE_SQL,[]],
   ...evidence.after,
   ...assignedRowsDelete(spec.key,previous,next),
   ...carried(spec.key,next),
   ['UPDATE discovery_intent SET state=\'receipt\', receipt_json=?, generation=? WHERE idempotency_key=? AND state=\'running\'',[JSON.stringify(receipt),gate.generation+1,spec.idempotencyKey]],
   [FENCE_SQL,[]],
  ],
 };
}
async function policyExcludePlan(env,filmId){
 const gate=await readAuthority(env);
 if(!gate.ready)return {handled:false};
 const id=typeof filmId==='string'?filmId:'';
 if(!POLICY_FILM_ID.test(id))return {handled:true,available:false,reason:'invalid',gate};
 const tmdbId=id.slice(5);
 const row=await one(database(env),'SELECT film_id, tmdb_id, media_kind, state, payload_json FROM discovery_admission WHERE film_id=?',[id]);
 if(!row)return {handled:true,available:false,reason:'missing',filmId:id,gate};
 if(row.media_kind!=='movie'||String(row.tmdb_id)!==tmdbId)return {handled:true,available:false,reason:'not_movie_admission',filmId:id,gate};
 let film=null;try{film=row.payload_json?JSON.parse(row.payload_json):null;}catch{return {handled:true,available:false,reason:'malformed',filmId:id,gate};}
 const policy=film?catalogPolicyKind(film,null):null;
 const decisions=await many(database(env),POLICY_DECISIONS_SQL,[tmdbId]);
 const linked=[];
 for(const decision of decisions){
  const other=decision.film_id&&decision.film_id!==id?decision.film_id:null;
  if(!other)continue;
  const admission=await one(database(env),"SELECT film_id, tmdb_id, state FROM discovery_admission WHERE film_id=?",[other]);
  if(admission&&admission.state==='current'&&String(admission.tmdb_id)!==tmdbId)linked.push(other);
 }
 const statements=policyExcludeStatementCount(decisions.length);
 let reason='eligible';
 if(row.state!=='current')reason='already_applied';
 else if(policy!=='documentary'&&policy!=='concert'&&policy!=='ambiguous')reason='not_policy_excluded';
 else if(linked.length)reason='linked_admission';
 else if(statements>STATEMENT_CAP||decisions.length>POLICY_EXCLUDE_CAP)reason='bounded';
 return {
  handled:true,available:reason==='eligible',reason,gate,film,row,policy,tmdbId,filmId:id,
  decisions,linked,statements,cap:POLICY_EXCLUDE_CAP,
  observations:decisions.map(decision=>({key:decision.observation_key,status:decision.status,filmId:decision.film_id,decisionHash:decision.decision_hash})),
 };
}
export async function readPolicyExcludePreview(env,filmId){
 const plan=await policyExcludePlan(env,filmId);
 if(!plan.handled)return {handled:false};
 return {
  handled:true,available:plan.available,reason:plan.reason,filmId:plan.filmId,tmdbId:plan.tmdbId,state:plan.row?.state??null,
  policy:plan.policy??null,generation:plan.gate?.generation??null,programmeRunId:plan.gate?.programmeRunId??null,
  title:typeof plan.film?.title==='string'?plan.film.title:null,year:plan.film?.year??null,genres:Array.isArray(plan.film?.genres)?plan.film.genres:[],
  observations:plan.observations||[],linkedAdmissions:plan.linked||[],statementCount:plan.statements??null,cap:plan.cap??POLICY_EXCLUDE_CAP,
 };
}
export async function ownerPolicyExclude(env,spec={}){
 const gate=await readAuthority(env);
 assertOpen(gate);
 const lease=spec.lease||leaseOf(env);
 if(!lease)return {outcome:'lease'};
 const plan=await policyExcludePlan(env,spec.filmId);
 if(!plan.handled)return {outcome:'missing'};
 if(plan.reason==='missing')return {outcome:'missing'};
 if(plan.reason==='invalid')return {outcome:'invalid'};
 if(plan.reason==='malformed')return {outcome:'malformed'};
 if(plan.reason==='already_applied')return {outcome:'already_applied',filmId:plan.filmId,policy:plan.policy||null};
 if(!plan.available)return {outcome:plan.reason==='bounded'?'bounded':'not_eligible',reason:plan.reason};
 if(spec.policy&&spec.policy!==plan.policy)return {outcome:'conflict'};
 const filmId=plan.filmId,tmdbId=plan.tmdbId,decisions=plan.decisions;
 const prepared=[];
 for(const decision of decisions){
  let previous;try{previous=JSON.parse(decision.payload_json);}catch{return {outcome:'malformed'};}
  const next=rejectedPolicyDecision(previous,tmdbId);
  prepared.push({key:decision.observation_key,previous,next,expectedHash:decision.decision_hash,nextHash:await decisionHash(next)});
 }
 const at=new Date().toISOString();
 const statements=[fence(gate,lease),[FENCE_SQL,[]]];
 for(const item of prepared){
  statements.push(['INSERT INTO discovery_decision_history (observation_key, revision, generation, written_at, writer, payload_json) SELECT ?, COALESCE((SELECT MAX(revision)+1 FROM discovery_decision_history WHERE observation_key=?),1), ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND decision_hash=?)',[item.key,item.key,gate.generation,at,spec.writer||'catalog_policy_exclude',JSON.stringify(item.next),item.key,item.expectedHash]]);
  statements.push(['UPDATE discovery_decision SET programme_run_id=?, generation=?, status=?, attempts=?, evidence_key=?, terminal_reason=?, retry_at=?, tmdb_id=?, media_kind=?, film_id=?, decision_hash=?, payload_json=? WHERE observation_key=? AND decision_hash=?',[gate.programmeRunId,gate.generation+1,item.next.status??null,Number.isInteger(item.next.attempts)?item.next.attempts:null,item.next.evidenceKey??null,item.next.terminalReason??null,item.next.retryAt??null,item.next.tmdbId==null?null:String(item.next.tmdbId),item.next.tmdbId==null?null:mediaKind(item.next),item.next.filmId??null,item.nextHash,JSON.stringify(item.next),item.key,item.expectedHash]]);
  statements.push(...assignedRowsDelete(item.key,item.previous,item.next));
 }
 statements.push(['UPDATE discovery_admission SET state=\'superseded\', generation=? WHERE film_id=? AND state=\'current\'',[gate.generation+1,filmId]]);
 statements.push([FENCE_SQL,[]]);
 if(statements.length>STATEMENT_CAP)return {outcome:'bounded'};
 try{await commit(database(env),statements);}
 catch{return {outcome:'unknown'};}
 const after=await one(database(env),'SELECT state FROM discovery_admission WHERE film_id=?',[filmId]);
 if(after?.state!=='superseded')return {outcome:'unknown'};
 return {outcome:'written',filmId,policy:plan.policy,observations:prepared.map(item=>item.key),receipt:spec.receipt||{state:'applied',capability:'catalog_policy_exclude',filmId,policy:plan.policy,observations:prepared.map(item=>item.key)}};
}
// The `discovery_owner` evidence of one owner step (src/discovery-owner-evidence.js): the history revision the batch will write, the planned rows and the statements to splice
// into the batch. `refused` is an eligible step that cannot yield a valid row while the writer is active: it is refused before anything is written. When the writer is `off`
// or absent the statements insert nothing and the step commits exactly as before.
async function ownerEvidence(env,{intent,superseded,key,next,historyWriter,expectedHash,revision}){
 if(!Number.isSafeInteger(revision)||revision<1)throw failed('discovery_unavailable');
 const plan=await planOwnerEvidence({intent,superseded,key,next,revision});
 if(plan.eligible&&plan.plans===null&&(await readWriter(env,OWNER_WRITER)).state!=='off')return {refused:true,before:[],after:[]};
 const statements=await ownerFenceStatements(env,{plan,key,requestId:intent.idempotencyKey,at:new Date().toISOString(),revision,historyWriter,payload:JSON.stringify(next),
  historyWhen:{sql:'EXISTS (SELECT 1 FROM discovery_decision WHERE observation_key=? AND decision_hash=?)',params:[key,expectedHash]}});
 return {refused:false,...statements};
}
// AIR-1059 / AIR-1061 / ADR 0034 amendment: the current-manifest pointer of the Discovery archive is the head on the marker row (migration 0097,
// docs/reference/data/discovery-archive-head.md). There is no other pointer: every failed read is a failure. `absent` is answered only by the explicit
// local stand-in without a Discovery domain (no database or no table); the writer refuses it like any other state than `d1`.
const ARCHIVE_HEAD_SQL='SELECT archive_head_state AS state, archive_manifest_id AS manifestId, archive_manifest_sha256 AS sha256, archive_revision AS revision, mode, cutover FROM discovery_authority WHERE id=1';
export async function readArchiveHead(env){
 const db=database(env),standin=env?.DISCOVERY_DB_OPTIONAL==='standin';
 if(!db){if(standin)return {state:'absent'};throw failed('discovery_unavailable');}
 let row;
 try{row=await one(db,ARCHIVE_HEAD_SQL);}
 catch(error){
  const message=String(error?.message||error);
  if(standin&&NO_SUCH_TABLE.test(message))return {state:'absent'};
  throw failed('discovery_unavailable',error);
 }
 if(!row||!['r2','held','d1'].includes(row.state))throw failed('discovery_unavailable');
 return {state:row.state,manifestId:row.manifestId??null,sha256:row.sha256??null,revision:Number(row.revision),mode:row.mode,cutover:row.cutover};
}
const ARCHIVE_OPEN="id=1 AND mode='d1' AND cutover='open'";
// One conditional statement and `discovery_cas` in one batch. A refused and a lost answer look alike to the caller, so only the row says which happened;
// the discovery generation is not bumped (it would fence unrelated decision writes and snapshot reads).
async function moveArchiveHead(env,sql,params,applied){
 try{await commit(database(env),[[sql,params],[FENCE_SQL,[]]]);}
 catch(error){
  let head=null;try{head=await readArchiveHead(env);}catch{}
  if(head&&applied(head))return {recovered:true};
  throw failed(error?.code==='discovery_fence'?'archive_head_fence':'archive_head_unknown',error);
 }
 return {recovered:false};
}
// The one writer of the head after the cutover: the revision, the writer's live lease and the published generation and run are part of the statement.
export async function advanceArchiveHead(env,{expectedRevision,manifestId,manifestSha,leaseId,publishedGeneration,programmeRunId}){
 return moveArchiveHead(env,'UPDATE discovery_authority SET archive_manifest_id=?, archive_manifest_sha256=?, archive_revision=archive_revision+1 WHERE '+ARCHIVE_OPEN+" AND archive_head_state='d1' AND archive_revision=?"
   +' AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>?)'
   +" AND EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=? AND programme_run_id IS ?)",
  [manifestId,manifestSha,expectedRevision,leaseId,nowMs(),publishedGeneration,programmeRunId],
  head=>head.state==='d1'&&head.manifestId===manifestId&&head.sha256===manifestSha&&head.revision===expectedRevision+1);
}
