// AIR-823 / ADR 0241 (Accepted), slice S3 (DORMANT): the typed evidence reader, the typed canonical-claim reader and the typed refusal contract.
// Nothing imports this module from a Worker route, job, cron, producer or Admin action; it is not bundled, writes nothing, makes no external call, adds no table, flag, queue,
// schema or SQL file, and reserves no migration number. It does NOT name the ledger table (ADR 0213 decision 8): every ledger read goes through `claim-ledger-veto.js` (the
// AIR-624 shared reduction, the one place that settles withdrawal chains) and `identity-evidence.js` (schema status); every claim read goes through S2's own checks.
//
// TWO DIFFERENT QUESTIONS, TWO DIFFERENT RESULTS (never conflated):
// 1. RELATION PROOF (`readRelationProof`, kind `relation_proof`): is there an ELIGIBLE in-force `same_work(lid, tmdb)` proof in the ledger, and does the ledger refuse the pair? The
//    veto reason and the eligible proof come from ONE statement on the ONE reduction (`readClaimLedgerDecision`), so a concurrent append can never split them into two snapshots.
//    It is a proof SIGNAL: it does not say who holds the ids and it is not the admission page-check envelope. An owner assertion can be eligible evidence here; it is not a
//    substitute for the route-specific admission proof.
// 2. CANONICAL CLAIMS (`readClaimState`, kind `canonical_claims`): are both ids held as trusted claims by ONE active owner, the admission row present and the proof in force? That is
//    S2's `planUnifiedAdmission` (owner sets, redirects, retirement, single-valued guards, ledger veto) read as a typed state; there is no second owner resolver.
// NEITHER result authorizes anything. There is no mint-authorizing API here: the admission decision is exclusively S2's (`admitUnified`), with a FRESH validated page-check proof.
//
// TYPED REFUSAL (ADR 0241 decisions 2 and 6; S3c, AIR-831): `refusalOf` validates the shape of what upstream answered (answer class, observation time, proof-rule version, digest, deterministic
// proposition). It defines NO key: the key is the ledger's own normalizer and key (`identity-evidence.js`, key version 2 of the `lookup_answer` family). With the family installed (migration 0061, S3b)
// `readRefusalState` reads the in-force typed observations of ONE proposition through the AIR-624 reduction (`claim-ledger-veto.js`, the one place that settles withdrawal chains) and `planRefusalWrite` plans a row; the writer
// itself is `identity-evidence-refusal.js`. Where the family is not installed both answer an explicit `unavailable`; `none_recorded` is answered ONLY by an installed family that holds no in-force observation.
// A recorded refusal is evidence of what upstream answered, never current without a proven validity (`current: false`, `validity: 'unproven'`), never a negative cache, a claim, a mint or a proof of absence.
// `proven_absent` is a type WITHOUT a rule: `PROVEN_ABSENT_RULES` is empty, `provenAbsentOf` refuses every rule, and `absenceValidity` fails closed.
import {database,failed,many} from './film-person-authority.js';
import {identityEvidenceStatus} from './identity-evidence.js';
import {readClaimLedgerDecision,readClaimLedgerLookup} from './claim-ledger-veto.js';
import {planUnifiedAdmission} from './film-admission-unified.js';
import {ANSWER_CLASSES as ANSWER_CLASS_LIST,PROPOSITION_SCHEMES as PROPOSITION_SCHEME_LIST,planRefusalRow,propositionOf as propositionOfScheme,refusalFamilyStatus} from './identity-evidence-refusal.js';

export const PROOF_STATES=Object.freeze(['eligible','conflict','unresolved','unknown','invalid','unavailable']);
export const CLAIM_STATES=Object.freeze(['verified','incomplete','missing','conflict','unresolved','invalid','unavailable']);
export const REFUSAL_STATES=Object.freeze(['unavailable','invalid','none_recorded','recorded','conflict']);
// Answer classes of an upstream response (ADR 0241 decision 4 table). Only `refused` is an explicit, documented policy refusal; every other class is a temporary or unclassified
// answer. None of them is proof of absence.
export const ANSWER_CLASSES=ANSWER_CLASS_LIST;
// The proof rules that may produce `proven_absent`. EMPTY by ADR 0241 decision 6: enabling one needs a concrete affirmative proof, independently justified and approved under INV-2.
export const PROVEN_ABSENT_RULES=Object.freeze([]);
// Reasons that invalidate an absence rule once one is enabled (decision 6). Modelled now so S4/S5 receive one contract; no rule uses them yet.
export const VALIDITY_REASONS=Object.freeze(['rule_version_changed','upstream_coverage_changed','import_policy_changed','tmdb_reclassified','owner_request','later_verified_relation','scoped_withdrawal']);
export const PROPOSITION_SCHEMES=PROPOSITION_SCHEME_LIST;

const HEX64=/^[0-9a-f]{64}$/;
const RULE=/^[\x21-\x7e]{1,80}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const invalid=reason=>{const error=failed('identity_evidence_state_invalid');error.reason=reason;return error;};

// Pure. The deterministic proposition of a scheme and a source id: one per (scheme, id), never "not checked" (ADR 0215 decision 8).
export const propositionOf=propositionOfScheme;

// Pure. The shape of a typed refusal: what upstream answered for ONE proposition. It is evidence, never a verdict, and it carries no key (the ledger owns the key).
export function refusalOf(input){
 if(!plain(input))throw invalid('not_an_object');
 const proposition=propositionOf(input.proposition||{});
 if(!ANSWER_CLASSES.includes(input.answerClass))throw invalid('answer_class');
 if(typeof input.observedAt!=='string'||!ISO.test(input.observedAt)||!Number.isFinite(Date.parse(input.observedAt)))throw invalid('observed_at');
 if(typeof input.ruleVersion!=='string'||!RULE.test(input.ruleVersion))throw invalid('rule_version');
 if(typeof input.digest!=='string'||!HEX64.test(input.digest))throw invalid('digest');
 return Object.freeze({state:'refusal',proposition,answerClass:input.answerClass,observedAt:new Date(input.observedAt).toISOString(),ruleVersion:input.ruleVersion,digest:input.digest});
}

// Read-only. The typed refusal read for one proposition: ONE statement on the AIR-624 reduction (the same recursive walk, the same withdrawal semantics as the relation proof).
//   unavailable   the ledger is absent at this schema (`ledger_absent`) or the family is not installed (`refusal_family_not_installed`): the absence of a refusal row is unknowable there, never "no refusal";
//   none_recorded the family IS installed and holds no IN-FORCE observation of this proposition (none was recorded, or every one is withdrawn or superseded away). It is not proof of absence of a lid or of a refusal upstream;
//   recorded      one or more in-force typed observations (`observations`, in ledger order: class, rule version, digest, observation time, route, coverage epoch). Independent evidence under another rule version or epoch
//                 is listed, never merged. `current` is always false and `validity` always `unproven`: a historical refusal is current only with a proven validity (decision 6), which no rule provides yet; it is no negative cache;
//   conflict      the withdrawal walk does not settle (a cycle): fail closed, nothing is reported as in force;
//   invalid       a malformed proposition.
// A damaged or inconsistent schema THROWS `film_person_unavailable`. It writes nothing and makes no call.
export async function readRefusalState(env,{proposition}={}){
 let p;
 try{p=propositionOfScheme(proposition||{});}
 catch(error){if(error.code==='identity_evidence_state_invalid')return Object.freeze({kind:'refusal',state:'invalid',reason:error.reason});throw error;}
 const family=await refusalFamilyStatus(env);
 if(family!=='ready')return Object.freeze({kind:'refusal',state:'unavailable',reason:family,proposition:p.key});
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const read=await readClaimLedgerLookup(db,{scheme:p.scheme,id:p.id});
 const base={kind:'refusal',proposition:p.key};
 if(read.unresolved)return Object.freeze({...base,state:'conflict',reason:'identity_evidence_unresolved',current:false});
 if(!read.observations.length)return Object.freeze({...base,state:'none_recorded',reason:'no_in_force_observation',current:false});
 return Object.freeze({...base,state:'recorded',reason:null,current:false,validity:'unproven',observations:Object.freeze(read.observations.map(item=>Object.freeze({...item,validity:'unproven'})))});
}
// Read-only plus a schema status read. The typed write plan of a refusal: the shape is validated, a class other than `refused` is `not_recorded` (a temporary or unclassified answer is never a row), an installed family answers
// `planned` with the ledger's own key (`route` and `sourceScope` are required, `supersedesKey` optional), and an uninstalled one the explicit `unavailable`. No statement is run and nothing is written; the writer is
// `recordRefusal` in `identity-evidence-refusal.js`.
export async function planRefusalWrite(env,input){
 const refusal=refusalOf(input);
 const base={kind:'refusal_write',proposition:refusal.proposition.key};
 if(refusal.answerClass!=='refused')return Object.freeze({...base,state:'not_recorded',reason:'transient_answer',answerClass:refusal.answerClass});
 const family=await refusalFamilyStatus(env);
 if(family!=='ready')return Object.freeze({...base,state:'unavailable',reason:family});
 const plan=await planRefusalRow({...input,proposition:refusal.proposition,answerClass:refusal.answerClass});
 return Object.freeze({...base,state:'planned',rowKind:plan.kind,evidenceKey:plan.evidenceKey});
}

// Pure. A typed `proven_absent` value. It can be MODELLED and nothing else: a rule that is not in `PROVEN_ABSENT_RULES` is refused here, so no caller can build a usable one.
export function provenAbsentOf({proposition,ruleVersion,observedAt,digest}={}){
 const p=propositionOf(proposition||{});
 if(!PROVEN_ABSENT_RULES.includes(ruleVersion))throw invalid('proven_absent_rule_not_enabled');
 return Object.freeze({state:'proven_absent',proposition:p,ruleVersion,observedAt,digest});
}

// Pure. The validity contract of a future absence rule (decision 6): a proven absence is valid only while NONE of the invalidating facts holds. A missing or non-boolean fact is
// `unknown`, which invalidates (fail closed).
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

function pairOf(lid,tmdb,kind){
 try{return {lid:propositionOf({scheme:'letterboxd_lid',id:lid}).id,tmdb:propositionOf({scheme:'tmdb_movie',id:tmdb}).id};}
 catch(error){
  if(error.code==='identity_evidence_state_invalid')return Object.freeze({kind,state:'invalid',reason:error.reason});
  throw error;
 }
}

// Read-only. The typed RELATION PROOF of the pair (lid, tmdb): ONE statement, ONE reduction (the veto and the eligible proof cannot come from two snapshots).
//   eligible    an eligible in-force positive proof and no refusal. A proof SIGNAL only: it does not say who holds the ids and it is not the admission envelope;
//   conflict    the reduction's verdict is `conflict` (an in-force verified contradiction or owner refutation);
//   unresolved  the reduction's verdict is `not_proved` (restricts, a withdrawal cycle, an owner assert against an owner refutation);
//   unknown     no eligible proof: no row, only a reconstructed or null-root row (never promoted), or a withdrawn proof. The coverage of any absence is not known either;
//   invalid     a malformed lid or movie id;
//   unavailable the ledger table is not installed at this schema (the legitimate pre-migration state).
// An inconsistent or unreadable schema THROWS `film_person_unavailable` (fail closed): a damaged ledger is never read as "no evidence".
export async function readRelationProof(env,{lid,tmdb}={}){
 const pair=pairOf(lid,tmdb,'relation_proof');
 if(pair.state==='invalid')return pair;
 const status=await identityEvidenceStatus(env);
 if(status==='absent')return Object.freeze({kind:'relation_proof',state:'unavailable',reason:'ledger_absent',...pair});
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const {veto,eligible}=await readClaimLedgerDecision(db,pair);
 const base={kind:'relation_proof',...pair};
 if(veto&&veto.verdict==='conflict')return Object.freeze({...base,state:'conflict',reason:veto.reason});
 if(veto&&veto.verdict==='not_proved')return Object.freeze({...base,state:'unresolved',reason:veto.reason});
 if(eligible)return Object.freeze({...base,state:'eligible',reason:null});
 return Object.freeze({...base,state:'unknown',reason:'no_eligible_proof'});
}

// Read-only. The typed CANONICAL CLAIM state of the pair, from S2's own plan (`planUnifiedAdmission`, no evidence, no write): owner sets after redirects, retirement, single-valued
// guards, the admission row and the in-force proof. There is no second owner resolver here.
//   verified    both claims, the admission row and an in-force proof on ONE active owner (S2 `present`);
//   incomplete  an owner exists but a claim, the admission row or the in-force proof is missing (S2 `attach`): typed missing, never fabricated;
//   missing     no holder of either claim (S2 `mint`: what S2 WOULD do is S2's decision, this read only says nothing is held);
//   conflict    two owners, an untrusted / conflicting / retired holder, a second trusted value, a veto refutation, a lid-only Film ... (`reason` is S2's);
//   unresolved  the ledger does not prove the pair, a redirect that does not resolve, or the ledger is absent (`refused` / `redirect`);
//   invalid, unavailable as for the relation proof.
// It authorizes nothing: an admission is decided only by S2, with a fresh validated page-check proof.
export async function readClaimState(env,{lid,tmdb}={}){
 const pair=pairOf(lid,tmdb,'canonical_claims');
 if(pair.state==='invalid')return pair;
 const status=await identityEvidenceStatus(env);
 if(status==='absent')return Object.freeze({kind:'canonical_claims',state:'unavailable',reason:'ledger_absent',...pair});
 const plan=await planUnifiedAdmission(env,pair);
 const base={kind:'canonical_claims',...pair};
 switch(plan.outcome){
  case 'present':return Object.freeze({...base,state:'verified',reason:null,owner:plan.id});
  case 'attach':return Object.freeze({...base,state:'incomplete',reason:'owner_without_complete_claims',owner:plan.id,missing:Object.freeze([...plan.add]),admissionRow:plan.admission,proofInForce:plan.proved});
  case 'mint':return Object.freeze({...base,state:'missing',reason:'no_claim_holder'});
  case 'conflict':return Object.freeze({...base,state:'conflict',reason:plan.reason});
  case 'refused':return Object.freeze({...base,state:'unresolved',reason:plan.reason});
  case 'redirect':return Object.freeze({...base,state:'unresolved',reason:'redirect_unresolved'});
  default:throw failed('film_person_unavailable');
 }
}

const PRESENCE_SCHEMES=new Set(['tmdb','letterboxd']);
// Read-only. The typed state of ONE external-id scheme on one Film. `missing` means no row of that scheme: it is not persisted, it is not `proven_absent`,
// and it creates no work item. `verified` is the one trusted non-conflicting value. Anything else stored (untrusted, conflicting, or more than one row) is `conflict`.
export async function readSchemePresence(env,{filmId,scheme}={}){
 if(typeof filmId!=='string'||!filmId||!PRESENCE_SCHEMES.has(scheme))return Object.freeze({kind:'scheme_presence',state:'invalid',reason:'scheme_or_film'});
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const rows=await many(db,'SELECT value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme=?',[filmId,scheme]);
 const base={kind:'scheme_presence',scheme,filmId};
 if(!rows.length)return Object.freeze({...base,state:'missing',persisted:false});
 const trusted=rows.filter(row=>Number(row.trusted)===1&&Number(row.conflicting)===0);
 if(trusted.length===1&&rows.length===1)return Object.freeze({...base,state:'verified',value:trusted[0].value,persisted:true});
 return Object.freeze({...base,state:'conflict',persisted:true});
}
