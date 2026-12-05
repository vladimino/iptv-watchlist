// AIR-823 / ADR 0241 (Accepted), slice S3: the typed evidence family and its reader (the ADR 0215 decision 8 amendment). DORMANT: nothing in a Worker route, job, cron, producer or Admin action imports this module, it is not bundled,
// it writes nothing at import, makes no external call and adds no table, queue, scheduler, flag, SQL file or materialized state.
//
// WHAT IT MODELS (decisions 2, 4 and 6 of ADR 0241):
// - `verified`: a trusted claim plus its evidence. Read from the EXISTING ledger rows `same_work(letterboxd_lid, tmdb_movie)`, judged by the very functions the S2 commit asserts with (`readClaimLedgerEligibleProof`, `readClaimLedgerVeto`):
//   one reduction, no second evaluator. Absence of a veto, a reconstructed or null-root row, a restricts row and a withdrawn proof are never positive proof.
// - typed refusal: what upstream answered, as evidence (answer class, observation time, proof-rule version, coverage version, digest of the observed answer) about the deterministic proposition (scheme, source id). A refusal is never
//   permission to mint and never proof of absence. Only explicit documented policy classes are persistable refusals; temporary classes (timeout, 429, 403, challenge, 5xx, pending import, unreadable, a generic 404) stay `unresolved` at the source receipt.
// - `unresolved` and `conflict`: source / pending states. Neither is ever moved onto a Film and neither mints one. A conflict class MAY be retained as evidence.
// - `proven_absent`: part of the model and FAIL-CLOSED. `ENABLED_ABSENCE_RULES` is empty: no rule is enabled by this record, so a stored absence assertion is `unknown` (`absence_rule_not_enabled`) and `authorizesAbsenceMint` is false for every input.
// - validity of a future absence rule is COMPUTED from the proof and the present conditions (`refusalValidity`): rule version, upstream coverage / import policy, movie/TV reclassification, owner request, a later verified relation, a scoped
//   withdrawal. Nothing is materialized.
//
// WHERE A REFUSAL LIVES (the minimal schema contract, docs/reference/data/d1-schema.md): the existing ledger `film_identity_evidence`. A refusal is the Film-less row `exists(tmdb_movie n)`, polarity `restricts`, source scope
// `letterboxd_resolution`, route `tmdb_first_admission`, method `reverse_lookup`, `source_root` = the digest of the observed answer, plus three NULLABLE columns (`answer_class`, `rule_version`, `coverage_version`) the current
// schema does not have. This slice ships NO migration: until a separate inert migration card delivers that contract, the reader answers `unavailable` for the refusal family (`typed_family_schema_absent` or `..._inconsistent`) and never
// pretends there is no refusal. The verified part needs no schema change and is complete on the real schema.
//
// WHAT IT NEVER DOES: no write (SELECTs only; no GET-side repair), no upstream call, no LID-only family, no hypothetical negative rule, no change of the evidence key of an existing row (the typed rows use their own `v:2` preimage).
import {failed,many,one} from './film-person-authority.js';
import {digestOf} from './canonical-receipts.js';
import {ledgerReduction,readClaimLedgerEligibleProof,readClaimLedgerVeto} from './claim-ledger-veto.js';

export const TYPED_EVIDENCE_SCHEMA_FAMILY='film_identity_evidence_typed_family';
export const RESOLUTION_SCOPE='letterboxd_resolution';
export const RESOLUTION_ROUTE='tmdb_first_admission';
export const RESOLUTION_METHOD='reverse_lookup';
export const TYPED_COLUMNS=Object.freeze(['answer_class','rule_version','coverage_version']);

// The states a reader answers. `verified`, `refused` and `conflict` carry evidence; `missing` means NO row of the proposition; `unknown` means rows exist and none decides (or coverage is unknown); `invalid` is a stored row that
// breaks the model; `unavailable` is a storage or schema problem. None of the last four is ever a proof of anything.
export const READ_STATES=Object.freeze(['verified','refused','conflict','missing','unknown','invalid','unavailable']);
export const SCHEMES=Object.freeze(['tmdb_movie']);

// Answer classes. `REFUSAL_CLASSES` are the documented policy refusals (ADR 0241 decision 4): typed evidence, state stays unresolved. `CONFLICT_CLASSES` are ambiguity or disagreement (decision 4, `conflict`). `UNSETTLED_CLASSES` are temporary or
// unclassified answers: never persisted as evidence of a refusal or of absence, they are the receipt's retry state.
export const REFUSAL_CLASSES=Object.freeze(['policy_video','policy_adult','policy_tv','import_refused']);
export const CONFLICT_CLASSES=Object.freeze(['ambiguous_candidates','id_disagreement','type_mismatch']);
export const UNSETTLED_CLASSES=Object.freeze(['timeout','rate_limited','forbidden','challenge','server_error','network_error','import_pending','unreadable','not_found','unclassified']);
export const ANSWER_CLASSES=Object.freeze([...REFUSAL_CLASSES,...CONFLICT_CLASSES,...UNSETTLED_CLASSES]);
// No proof-rule version is enabled for absence (ADR 0241 decision 6). Enabling one needs its own approval under INV-2 and a change of THIS constant by that change.
export const ENABLED_ABSENCE_RULES=Object.freeze([]);
export const KNOWN_REFUSAL_RULES=Object.freeze(['refusal-1']);

const HEX64=/^[0-9a-f]{64}$/;
const TMDB=/^[1-9]\d{0,11}$/;
const VERSION=/^[a-z0-9][a-z0-9._-]{0,63}$/;
const INSTANT=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const bad=field=>failed('typed_evidence_invalid',new Error(field));

// Pure. What a class of answer means for admission: its state, and whether it may be persisted as typed evidence. An unknown class is refused, never defaulted.
export function classifyAnswer(answerClass){
 if(REFUSAL_CLASSES.includes(answerClass))return Object.freeze({state:'refused',persist:true});
 if(CONFLICT_CLASSES.includes(answerClass))return Object.freeze({state:'conflict',persist:true});
 if(UNSETTLED_CLASSES.includes(answerClass))return Object.freeze({state:'unresolved',persist:false});
 throw bad('answer_class');
}

// Pure. The no-op the model guarantees: no input, evidence or class authorizes a mint through ABSENCE. Admission mints only through the S2 commit with both identities verified.
export function authorizesAbsenceMint(){return false;}
export function absenceRuleEnabled(ruleVersion){return ENABLED_ABSENCE_RULES.includes(ruleVersion);}

const proposition=(scheme,sourceId)=>{
 if(!SCHEMES.includes(scheme))throw bad('scheme');
 if(typeof sourceId!=='string'||!TMDB.test(sourceId))throw bad('source_id');
 return Object.freeze({scheme,sourceId});
};

// Pure. Plans the typed row of one observed answer, with its deterministic key (the preimage `v:2` covers every field of the proposition, polarity, route, method, root, scope, withdrawal, supersession and the three typed fields, so replay of the
// same observation is the same key and a different answer class, rule or coverage is a different row). It plans only persistable classes: a temporary answer throws and stays at the source.
// `polarity` is `restricts` for a refusal or a retained conflict, `refutes` for the owner's scoped withdrawal of one earlier row, `asserts` only for an absence assertion (no writer exists; the reader treats it as disabled).
export async function planTypedEvidence({scheme='tmdb_movie',sourceId,answerClass,observedAt,ruleVersion,coverageVersion,answerDigest,polarity='restricts',scopeEvidenceKey=null,supersedesKey=null,method=RESOLUTION_METHOD,route=RESOLUTION_ROUTE,sourceRef=null}={}){
 const p=proposition(scheme,sourceId);
 if(!classifyAnswer(answerClass).persist)throw bad('answer_class');
 if(typeof observedAt!=='string'||!INSTANT.test(observedAt))throw bad('observed_at');
 for(const [field,value] of [['rule_version',ruleVersion],['coverage_version',coverageVersion]])if(typeof value!=='string'||!VERSION.test(value))throw bad(field);
 if(typeof answerDigest!=='string'||!HEX64.test(answerDigest))throw bad('answer_digest');
 if(!['restricts','refutes','asserts'].includes(polarity))throw bad('polarity');
 for(const key of [scopeEvidenceKey,supersedesKey])if(key!==null&&!HEX64.test(key))throw bad('evidence_key');
 if(polarity==='refutes'&&(scopeEvidenceKey===null||method!=='owner_statement'))throw bad('withdrawal');
 const row=Object.freeze({subjectKind:p.scheme,subjectValue:p.sourceId,relation:'exists',objectKind:null,objectValue:null,polarity,route,method,sourceRoot:answerDigest,sourceRef,sourceScope:RESOLUTION_SCOPE,scopeEvidenceKey,supersedesKey,
  observedAt,origin:'live',answerClass,ruleVersion,coverageVersion});
 const evidenceKey=await digestOf({v:2,subject:[row.subjectKind,row.subjectValue],relation:row.relation,polarity,route,method,root:answerDigest,scope:RESOLUTION_SCOPE,scopeEvidenceKey,supersedesKey,answerClass,ruleVersion,coverageVersion});
 return Object.freeze({row,evidenceKey});
}

// The INSERT of a planned typed row (no Film, no receipt: the fence is the writer's own batch, S4). An existing key is a no-op, as for every ledger writer. Not called by anything in this slice.
export function typedEvidenceStatement(plan,{requestId,at}={}){
 if(!plan||!plan.row||!HEX64.test(plan.evidenceKey||''))throw bad('plan');
 if(typeof requestId!=='string'||requestId.length<1||requestId.length>200)throw bad('request_id');
 if(typeof at!=='string'||!INSTANT.test(at))throw bad('at');
 const r=plan.row;
 return {sql:'INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,answer_class,rule_version,coverage_version) VALUES (?,NULL,?,?,?,NULL,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (evidence_key) DO NOTHING',
  params:[plan.evidenceKey,r.subjectKind,r.subjectValue,r.relation,r.polarity,r.route,r.method,r.sourceRoot,r.sourceRef,r.sourceScope,r.scopeEvidenceKey,r.supersedesKey,r.observedAt,r.origin,requestId,at,r.answerClass,r.ruleVersion,r.coverageVersion]};
}

// Pure. Whether a stored refusal (or absence assertion) still holds NOW, computed from the row and the present conditions; nothing here is stored. `conditions` is what the caller observed:
// {knownRules?, coverageVersion?, tmdbType?, ownerRequest?, verifiedRelation?}. A missing coverage version is `unknown_coverage`, not valid and not invalid. Answers {status:'valid'|'invalid'|'unknown', reasons:[...]}.
export function refusalValidity(row,conditions={}){
 const reasons=[];
 const unknown=[];
 const absence=row.polarity==='asserts';
 if(absence){if(!absenceRuleEnabled(row.ruleVersion))reasons.push('absence_rule_not_enabled');}
 else if(!(conditions.knownRules||KNOWN_REFUSAL_RULES).includes(row.ruleVersion))reasons.push('rule_changed');
 if(conditions.coverageVersion===undefined||conditions.coverageVersion===null)unknown.push('unknown_coverage');
 else if(conditions.coverageVersion!==row.coverageVersion)reasons.push('coverage_changed');
 if(conditions.tmdbType!==undefined&&conditions.tmdbType!=='movie')reasons.push('reclassified');
 if(conditions.ownerRequest===true)reasons.push('owner_request');
 if(conditions.verifiedRelation===true)reasons.push('verified_relation');
 if(reasons.length)return Object.freeze({status:'invalid',reasons:Object.freeze(reasons)});
 if(unknown.length)return Object.freeze({status:'unknown',reasons:Object.freeze(unknown)});
 return Object.freeze({status:'valid',reasons:Object.freeze([])});
}

const COLUMN_PROBE="SELECT name FROM pragma_table_info('film_identity_evidence') WHERE name IN ('answer_class','rule_version','coverage_version')";
const TRIGGER_PROBE="SELECT name FROM sqlite_master WHERE type='trigger' AND ((name='film_identity_evidence_insert_shape' AND sql LIKE '%"+RESOLUTION_METHOD+"%' AND sql LIKE '%"+RESOLUTION_ROUTE+"%') OR (name='film_identity_evidence_film_bound' AND sql LIKE '%"+RESOLUTION_ROUTE+"%'))";
// Read only. `ready` when the whole contract is present, `absent` when none of it is, `inconsistent` for a part (columns without the shape triggers or the reverse). A missing ledger is `absent`.
export async function typedFamilySchema(db){
 const columns=(await many(db,COLUMN_PROBE)).length;
 const triggers=(await many(db,TRIGGER_PROBE)).length;
 if(columns===TYPED_COLUMNS.length&&triggers===2)return 'ready';
 if(columns===0&&triggers===0)return 'absent';
 return 'inconsistent';
}

const LIVE_ROWS="SELECT e.evidence_key,e.polarity,e.route,e.method,e.source_root,e.source_scope,e.observed_at,e.origin,e.film_id,e.scope_evidence_key,e.answer_class,e.rule_version,e.coverage_version FROM live JOIN film_identity_evidence e ON e.evidence_key=live.evidence_key ORDER BY e.seq DESC";
const CYCLE=" SELECT (SELECT keys FROM settled) IS NULL OR EXISTS (SELECT 1 FROM base, settled WHERE instr(settled.keys,'/'||base.evidence_key||'/')=0 AND NOT EXISTS (SELECT 1 FROM film_identity_evidence w WHERE w.scope_evidence_key=base.evidence_key AND instr(settled.keys,'/'||w.evidence_key||'/')>0)) AS unresolved";
const FAMILY="subject_kind='tmdb_movie' AND subject_value=? AND relation='exists' AND object_kind IS NULL AND source_scope='"+RESOLUTION_SCOPE+"'";
const REFUSAL_REDUCTION=ledgerReduction(FAMILY);
const ANY_FAMILY_ROW="SELECT COUNT(*) AS n FROM film_identity_evidence WHERE "+FAMILY;
const LID_ROWS="SELECT DISTINCT subject_value AS lid FROM film_identity_evidence WHERE object_kind='tmdb_movie' AND object_value=? AND subject_kind='letterboxd_lid' AND relation='same_work' ORDER BY subject_value LIMIT 21";
const PAIR_ROWS="SELECT COUNT(*) AS n,COALESCE(SUM(origin='reconstruction' OR source_root IS NULL),0) AS historical FROM film_identity_evidence WHERE subject_kind='letterboxd_lid' AND subject_value=? AND object_kind='tmdb_movie' AND object_value=? AND relation='same_work'";

// A stored row is valid only when it carries every typed field the model needs; anything else is `invalid` and fails closed.
function malformed(row){
 if(row.film_id!==null)return 'film_bound';
 if(row.route!==RESOLUTION_ROUTE||row.method!==RESOLUTION_METHOD&&!(row.polarity==='refutes'&&row.method==='owner_statement'))return 'route_or_method';
 if(row.polarity==='refutes')return null;
 if(row.origin!=='live')return 'origin';
 if(typeof row.source_root!=='string'||!HEX64.test(row.source_root))return 'answer_digest';
 if(typeof row.observed_at!=='string'||!INSTANT.test(row.observed_at))return 'observed_at';
 for(const field of ['rule_version','coverage_version'])if(typeof row[field]!=='string'||!VERSION.test(row[field]))return field;
 if(row.polarity==='asserts')return row.answer_class===null||typeof row.answer_class==='string'?null:'answer_class';
 if(row.polarity!=='restricts')return 'polarity';
 if(!ANSWER_CLASSES.includes(row.answer_class)||!classifyAnswer(row.answer_class).persist)return 'answer_class';
 return null;
}

async function verifiedPart(db,tmdb){
 const lids=(await many(db,LID_ROWS,[tmdb])).map(row=>row.lid);
 if(lids.length>20)return {state:'unavailable',reason:'too_many_lids'};
 if(lids.some(lid=>typeof lid!=='string'||!LID.test(lid)))return {state:'invalid',reason:'lid'};
 const verified=[];
 const conflicts=[];
 let rows=0;
 let historical=0;
 for(const lid of lids){
  const count=await one(db,PAIR_ROWS,[lid,tmdb]);
  rows+=Number(count?.n||0);
  historical+=Number(count?.historical||0);
  const veto=await readClaimLedgerVeto(db,{lid,tmdb});
  if(veto&&veto.verdict==='conflict'){conflicts.push({lid,reason:veto.reason});continue;}
  if(veto)continue;
  if(await readClaimLedgerEligibleProof(db,{lid,tmdb}))verified.push(lid);
 }
 return {verified,conflicts,rows,historical};
}

// READ ONLY, indexed, bounded, no upstream call. The typed answer of the proposition `tmdb_movie:<tmdb>` -> Letterboxd, from stored facts alone:
// - verified: exactly one Letterboxd id with an eligible in-force proof and no refusing veto (the S2 functions; parity is tested). Two verified ids, or a verified contradiction, is `conflict`;
// - else the typed refusal family, behind a schema probe: a refusal / retained conflict row in force, its validity computed from `conditions`; an absence assertion is `unknown` (rule disabled);
// - no row at all is `missing` (NOT absence); rows that decide nothing (historical, restricted, an unresolved withdrawal chain, unknown coverage) are `unknown`; a malformed stored row is `invalid`; a failed read or a missing/inconsistent schema is `unavailable`.
// `authorizesAbsenceMint` is false for every answer. The outcome never says a Film exists or should be created.
export async function readTypedEvidence(db,{scheme='tmdb_movie',sourceId,conditions={}}={}){
 const p=proposition(scheme,sourceId);
 const out=(state,extra={})=>Object.freeze({state,scheme:p.scheme,sourceId:p.sourceId,authorizesAbsenceMint:false,...extra});
 try{
  const part=await verifiedPart(db,p.sourceId);
  if(part.state)return out(part.state,{reason:part.reason});
  if(part.conflicts.length)return out('conflict',{reason:'ledger_veto',lids:part.conflicts.map(c=>c.lid),vetoes:part.conflicts.map(c=>c.reason)});
  if(part.verified.length>1)return out('conflict',{reason:'multiple_lids',lids:part.verified});
  if(part.verified.length===1)return out('verified',{lid:part.verified[0]});
  const schema=await typedFamilySchema(db);
  if(schema!=='ready')return out('unavailable',{reason:schema==='absent'?'typed_family_schema_absent':'typed_family_schema_inconsistent'});
  const total=Number((await one(db,ANY_FAMILY_ROW,[p.sourceId]))?.n||0);
  if(total===0)return out(part.rows?'unknown':'missing',part.rows?{reason:part.historical===part.rows?'historical_not_promoted':'pair_not_proven'}:{});
  const cyc=await one(db,REFUSAL_REDUCTION+CYCLE,[p.sourceId]);
  if(!cyc||Number(cyc.unresolved)===1)return out('unknown',{reason:'identity_evidence_unresolved'});
  const live=await many(db,REFUSAL_REDUCTION+LIVE_ROWS,[p.sourceId]);
  for(const row of live){const why=malformed(row);if(why)return out('invalid',{reason:why,evidenceKey:row.evidence_key});}
  const rows=live.filter(row=>row.polarity!=='refutes');
  if(!rows.length)return out('unknown',{reason:'all_withdrawn'});
  const row=rows[0];
  const detail={evidenceKey:row.evidence_key,answerClass:row.answer_class,observedAt:row.observed_at,ruleVersion:row.rule_version,coverageVersion:row.coverage_version,proofDigest:row.source_root};
  const validity=refusalValidity({polarity:row.polarity,ruleVersion:row.rule_version,coverageVersion:row.coverage_version},{...conditions,verifiedRelation:false});
  if(row.polarity==='asserts')return out('unknown',{reason:'absence_rule_not_enabled',validity,refusal:Object.freeze(detail)});
  if(validity.status==='invalid')return out('unknown',{reason:'refusal_invalidated',validity,refusal:Object.freeze(detail)});
  if(validity.status==='unknown')return out('unknown',{reason:'unknown_coverage',validity,refusal:Object.freeze(detail)});
  return out(classifyAnswer(row.answer_class).state==='conflict'?'conflict':'refused',{reason:row.answer_class,validity,refusal:Object.freeze(detail)});
 }catch(error){
  if(error&&error.code==='film_person_unavailable')return out('unavailable',{reason:'film_person_unavailable'});
  return out('unavailable',{reason:'read_failed'});
 }
}
