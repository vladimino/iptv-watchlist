// AIR-823 / ADR 0241 (Accepted), slice S3 (DORMANT): the typed evidence family and its read-only reader.
// Nothing imports this module from a Worker route, job, cron, producer or Admin action; it is not bundled, writes nothing, makes no external call, adds no table,
// flag, queue, schema or SQL file, and reserves no migration number. It does NOT name the ledger table (ADR 0213 decision 8): every ledger read goes through
// `claim-ledger-veto.js` (the AIR-624 shared in-force reduction, the one place that settles withdrawal chains) and `identity-evidence.js` (schema status).
//
// THE FAMILY (ADR 0241 decisions 2 and 6):
// - `verified`: an ELIGIBLE in-force positive proof of the pair (live assert with a known root by page_check or owner_statement, after every scoped withdrawal) and no
//   refusal from the same reduction. This is the only state that can ever authorize a mint, and only together with S2's owner-set rules.
// - `refusal`: typed evidence of what upstream answered (answer class, observation time, proof-rule version, digest, deterministic proposition). It is never proof of
//   absence and never permission to mint. Its constructor, key and validity contract are modelled here; the CURRENT ledger schema (v41) has no closed value for it, so
//   it cannot be persisted yet and the reader reports it as `unavailable` (see "Schema scope" in docs/reference/data/d1-schema.md). Nothing is written.
// - `unresolved` and `conflict`: source/pending states and typed refusals; never persisted on a Film, never create or move a Film.
// - `proven_absent`: a type of the INV-2 model WITHOUT an enabled rule. `PROVEN_ABSENT_RULES` is empty, `authorizesMint` is false for it, and a row of that shape is
//   never read as proof.
// READ ANSWERS are typed, never a bare boolean: `verified`, `unresolved`, `conflict`, `unknown` (no eligible proof: no row, only a reconstructed or null-root row, or a
//   withdrawn proof), `invalid` (a malformed key) and `unavailable` (the ledger or a family it needs is absent or damaged). A missing or damaged schema fails closed.
import {database,failed} from './film-person-authority.js';
import {digestOf} from './canonical-receipts.js';
import {identityEvidenceStatus} from './identity-evidence.js';
import {readClaimLedgerEligibleProof,readClaimLedgerVeto} from './claim-ledger-veto.js';

export const EVIDENCE_STATES=Object.freeze(['verified','proven_absent','unresolved','conflict']);
export const READ_STATES=Object.freeze(['verified','unresolved','conflict','unknown','invalid','unavailable']);
// Answer classes of an upstream response (ADR 0241 decision 4 table). Only `refused` is an explicit, documented policy refusal; every other class is a temporary or
// unclassified answer. None of them is proof of absence.
export const ANSWER_CLASSES=Object.freeze(['refused','not_found','rate_limited','forbidden','challenge','timeout','server_error','transport','import_pending','unreadable','mismatch','ambiguous']);
// The proof rules that may produce `proven_absent`. EMPTY by ADR 0241 decision 6: enabling one needs a concrete affirmative proof, independently justified and approved
// under INV-2. Nothing in this module consults any other source for it.
export const PROVEN_ABSENT_RULES=Object.freeze([]);
// Reasons that invalidate an absence rule once one is enabled (decision 6). Modelled now so S4/S5 receive one contract; no rule uses them yet.
export const VALIDITY_REASONS=Object.freeze(['rule_version_changed','upstream_coverage_changed','import_policy_changed','tmdb_reclassified','owner_request','later_verified_relation','scoped_withdrawal']);
export const PROPOSITION_SCHEMES=Object.freeze(['tmdb_movie','letterboxd_lid']);

const HEX64=/^[0-9a-f]{64}$/;
const VALUE={tmdb_movie:/^[1-9]\d{0,11}$/,letterboxd_lid:/^[A-Za-z0-9_-]{1,80}$/};
const RULE=/^[\x21-\x7e]{1,80}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const invalid=reason=>{const error=failed('identity_evidence_state_invalid');error.reason=reason;return error;};

// Pure. The deterministic proposition of a scheme and a source id: one key per (scheme, id), never "not checked" (ADR 0215 decision 8).
export function propositionOf({scheme,id}={}){
 if(!PROPOSITION_SCHEMES.includes(scheme))throw invalid('scheme');
 const text=typeof id==='number'&&Number.isInteger(id)?String(id):id;
 if(typeof text!=='string'||!VALUE[scheme].test(text))throw invalid('id');
 return Object.freeze({scheme,id:text,key:'proposition:'+scheme+':'+text});
}

// Pure. A typed refusal: what upstream answered for ONE proposition. `ruleVersion` names the proof rule that classified the answer, `digest` the answer's content digest.
// It is evidence, not a verdict: `authorizesMint` and `isProofOfAbsence` are false for it by construction.
export function refusalOf(input){
 if(!plain(input))throw invalid('not_an_object');
 const proposition=propositionOf(input.proposition||{});
 if(!ANSWER_CLASSES.includes(input.answerClass))throw invalid('answer_class');
 if(typeof input.observedAt!=='string'||!ISO.test(input.observedAt)||!Number.isFinite(Date.parse(input.observedAt)))throw invalid('observed_at');
 if(typeof input.ruleVersion!=='string'||!RULE.test(input.ruleVersion))throw invalid('rule_version');
 if(typeof input.digest!=='string'||!HEX64.test(input.digest))throw invalid('digest');
 return Object.freeze({state:'refusal',proposition,answerClass:input.answerClass,observedAt:new Date(input.observedAt).toISOString(),ruleVersion:input.ruleVersion,digest:input.digest});
}
// Pure (async only for SHA-256). The deterministic key of a refusal: the same answer to the same proposition under the same rule is one key; the observation time is not part of it.
export async function refusalKeyOf(refusal){
 const r=refusalOf(refusal);
 return digestOf({v:1,kind:'refusal',proposition:r.proposition.key,answerClass:r.answerClass,ruleVersion:r.ruleVersion,digest:r.digest});
}

// Pure. A typed `proven_absent` value. It can be MODELLED and nothing else: a rule that is not in `PROVEN_ABSENT_RULES` is refused here, so no caller can build a usable one.
export function provenAbsentOf({proposition,ruleVersion,observedAt,digest}={}){
 const p=propositionOf(proposition||{});
 if(!PROVEN_ABSENT_RULES.includes(ruleVersion))throw invalid('proven_absent_rule_not_enabled');
 return Object.freeze({state:'proven_absent',proposition:p,ruleVersion,observedAt,digest});
}

// Pure. Whether a typed state can authorize a mint. Only `verified` can (and S2 still applies its owner-set, single-valued, retirement and veto assertions); refusal,
// unresolved, conflict, unknown, invalid, unavailable and a disabled `proven_absent` never do. Nothing positive is inferred from the absence of a veto or a row.
export function authorizesMint(state){
 return plain(state)&&state.state==='verified'&&state.eligible===true;
}
export const isProofOfAbsence=()=>false;

// Pure. The validity contract of a future absence rule (decision 6): a proven absence is valid only while NONE of the invalidating facts holds. `context` carries what a
// reader observed: the current rule version, whether the upstream coverage or import policy changed since the observation, a movie/TV reclassification, an owner request,
// a later verified relation and a scoped withdrawal of the row. A missing or non-boolean fact is `unknown`, which invalidates (fail closed).
export function absenceValidity(absence,context={}){
 if(!plain(absence)||absence.state!=='proven_absent')return {valid:false,reasons:['not_proven_absent']};
 const reasons=[];
 if(!PROVEN_ABSENT_RULES.includes(absence.ruleVersion))reasons.push('proof_rule_not_enabled');
 if(context.currentRuleVersion!==absence.ruleVersion)reasons.push('rule_version_changed');
 const flags={upstream_coverage_changed:context.upstreamCoverageChanged,import_policy_changed:context.importPolicyChanged,tmdb_reclassified:context.tmdbReclassified,owner_request:context.ownerRequest,later_verified_relation:context.laterVerifiedRelation,scoped_withdrawal:context.scopedWithdrawal};
 for(const [reason,value] of Object.entries(flags)){
  if(value!==false)reasons.push(typeof value==='boolean'?reason:reason+'_unknown');
 }
 return {valid:reasons.length===0,reasons};
}

// Read-only. The typed answer for the pair (lid, tmdb): one indexed reduction of the shared AIR-624 ledger (the same one S2's commit asserts), no upstream call, no write.
//   verified    an eligible in-force positive proof and no refusal (`eligible:true`);
//   conflict    the reduction's verdict is `conflict` (an in-force verified contradiction or owner refutation);
//   unresolved  the reduction's verdict is `not_proved` (restricts, a withdrawal cycle, an owner assert against an owner refutation);
//   unknown     no eligible proof: no row, only a reconstructed or null-root row (never promoted), or a withdrawn proof. The coverage of the absence is NOT known either;
//   invalid     a malformed lid or movie id;
//   unavailable the ledger table is not installed at this schema (the legitimate pre-migration state).
// An inconsistent or unreadable schema THROWS `film_person_unavailable` (fail closed): a damaged ledger is never read as "no evidence".
export async function readEvidenceState(env,{lid,tmdb}={}){
 let proposition;
 try{
  proposition={lid:propositionOf({scheme:'letterboxd_lid',id:lid}),tmdb:propositionOf({scheme:'tmdb_movie',id:tmdb})};
 }catch(error){
  if(error.code==='identity_evidence_state_invalid')return Object.freeze({state:'invalid',reason:error.reason,eligible:false});
  throw error;
 }
 const status=await identityEvidenceStatus(env);
 if(status==='absent')return Object.freeze({state:'unavailable',reason:'ledger_absent',eligible:false,lid:proposition.lid.id,tmdb:proposition.tmdb.id});
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const veto=await readClaimLedgerVeto(db,{lid:proposition.lid.id,tmdb:proposition.tmdb.id});
 const eligible=await readClaimLedgerEligibleProof(db,{lid:proposition.lid.id,tmdb:proposition.tmdb.id});
 const base={lid:proposition.lid.id,tmdb:proposition.tmdb.id};
 if(veto&&veto.verdict==='conflict')return Object.freeze({state:'conflict',reason:veto.reason,eligible:false,...base});
 if(veto&&veto.verdict==='not_proved')return Object.freeze({state:'unresolved',reason:veto.reason,eligible:false,...base});
 if(eligible)return Object.freeze({state:'verified',reason:null,eligible:true,...base});
 return Object.freeze({state:'unknown',reason:'no_eligible_proof',eligible:false,...base});
}
