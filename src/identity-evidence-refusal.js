// AIR-831 / ADR 0241 (Accepted), slice S3c (DORMANT): the typed REFUSAL writer of the identity evidence ledger, on the schema of migration 0061 (S3b, AIR-830). The reader is `readRefusalState` in
// `identity-evidence-state.js`, which reads through the AIR-624 reduction in `claim-ledger-veto.js`.
// Nothing imports this module from a Worker route, job, cron, producer, Workflow or Admin action; it is not bundled, makes no external call and applies no migration. It adds no table, queue, flag, control row or schema.
// Until migration 0061 is applied to a database the family is `refusal_family_not_installed` and every entry point answers an explicit `unavailable` without writing; a damaged schema throws `film_person_unavailable`.
//
// WHAT A REFUSAL IS: what upstream explicitly answered, with documented policy semantics, for ONE source proposition `(tmdb_movie | letterboxd_lid, id)` (ADR 0241 decisions 4 and 6). It is EVIDENCE: it never creates a Film, a claim, an
// admission row or a receipt target, it is not permission to mint and it is not proof of absence (`proven_absent` has no enabled rule). A timeout, 429, 403, challenge, 5xx, transport error, pending import or unclassified answer is NOT a row:
// `recordRefusal` answers `not_recorded` for it before any read or write, and no attempt is touched or spent.
//
// KEY (one normalizer, one key): rows are normalized and keyed by `identity-evidence.js` (`normalizeEvidence`, `evidenceKeyOf`, key version 2 for this family; the v1 keys are unchanged). The key covers the proposition, class, rule version, source
// digest, route, coverage epoch (`source_scope`), the scoped withdrawal and the supersession. The observation time and the request are not in it: the same refusal of the same digest under the same rule and epoch is ONE row (keep-first, an exact
// replay inserts nothing and the first observation time stays). A new rule version, a new coverage epoch or a new digest is independent evidence, never a replacement. Only a same-rule, same-epoch, same-route answer may be superseded.
//
// ATOMIC PERSISTENCE UNDER THE ATTEMPT'S OWN FENCE: the row is inserted in ONE fenced batch (ADR 0207: marker generation and `open`) that also asserts, inside the batch and not only before it, (1) the admission marker `d1` at the generation the
// writer read, and (2) that the caller's OWN attempt of the proposition's admission key (`admission:lid:<lid>` or `admission:tmdb:<n>`, the existing S2 hold) is still the request's pending attempt inside its window. A stale or foreign attempt,
// an expired window or a moved marker fails the whole batch and nothing is recorded. The batch bumps no Film revision and writes no receipt: a refusal has no Film, so no Film receipt is fabricated and the attempt is settled by the caller
// returning `REFUSAL_RELEASE` (the existing typed intentional release `admission_released`, which the receipt protocol verifies by readback; `releasedOk`). The batch's own post-condition is the exact stored proposition.
// LOST REPLY: ONLY a batch whose outcome is unknown (`film_person_unavailable`) is settled by READBACK of the exact key, never by retry: `recorded` (reconciled) if this request's own row is stored, or another request's identical row while every fence
// (admission pin, Film/Person marker, own attempt on the database clock) still holds; otherwise the typed failure. A definite fence or precondition failure always propagates, even when evidence of the key is stored.
// The attempt's deadline is always the DATABASE clock; the caller's `now` only stamps observation and recording.
import {assertWritable,database,failed,one,readAuthority} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {ownedAttemptCondition} from './receipt-operation-key.js';
import {admissionClosedError,admissionRoute,authorityAssertion,d1BatchCondition,readAdmissionAuthority} from './letterboxd-admission-authority.js';
import {RELEASE,UNIFIED_ADMISSION_ORIGIN,keyOfScheme,releasedOk} from './film-admission-unified.js';
import {LOOKUP_ANSWER_CLASS,LOOKUP_METHOD,LOOKUP_RELATION,evidenceKeyOf,identityEvidenceStatus,normalizeEvidence} from './identity-evidence.js';

export const REFUSAL_SCHEMA=61;
export const REFUSAL_FAMILY_STATES=Object.freeze(['ledger_absent','refusal_family_not_installed','ready']);
// Answer classes of an upstream response (ADR 0241 decision 4 table). Only `refused` is an explicit, documented policy refusal; every other class is a temporary or unclassified answer and is never a row.
export const ANSWER_CLASSES=Object.freeze(['refused','not_found','rate_limited','forbidden','challenge','timeout','server_error','transport','import_pending','unreadable','mismatch','ambiguous']);
export const PROPOSITION_SCHEMES=Object.freeze(['tmdb_movie','letterboxd_lid']);
// The attempt of the caller's hold gives its reservation up through this typed release (never by a write of this module).
export const REFUSAL_RELEASE=RELEASE;
export {releasedOk as refusalReleasedOk};

const VALUE={tmdb_movie:/^[1-9]\d{0,11}$/,letterboxd_lid:/^[A-Za-z0-9_-]{1,80}$/};
const REQUEST=/^[\x21-\x7e]{1,200}$/;
const HEX64=/^[0-9a-f]{64}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const invalid=reason=>{const error=failed('identity_evidence_state_invalid');error.reason=reason;return error;};
// Plans are SEALED: only `planRefusalRow` / `planRefusalWithdrawal` mint one (the ledger's own normalizer and key), and every write-boundary function accepts only a sealed plan. A plan whose proposition, key or row was replaced
// (a copy, a literal, a row of another proposition) is not in the set and is refused before any statement is built.
const SEALED=new WeakSet();
const seal=plan=>{Object.freeze(plan.row);const sealed=Object.freeze(plan);SEALED.add(sealed);return sealed;};
const clockOf=now=>typeof now==='function'?now:()=>now||new Date().toISOString();

// Pure. The deterministic proposition of a scheme and a source id: one per (scheme, id), never "not checked" (ADR 0215 decision 8).
export function propositionOf({scheme,id}={}){
 if(!PROPOSITION_SCHEMES.includes(scheme))throw invalid('scheme');
 const text=typeof id==='number'&&Number.isInteger(id)?String(id):id;
 if(typeof text!=='string'||!VALUE[scheme].test(text))throw invalid('id');
 return Object.freeze({scheme,id:text,key:'proposition:'+scheme+':'+text});
}

// Pure. The ledger's own normalizer turns an input into a row; its refusal is re-typed so the family has ONE invalid-input error.
async function normalized(input,reason){
 try{
  const row=normalizeEvidence(input);
  return Object.freeze({row,evidenceKey:await evidenceKeyOf(row)});
 }catch(error){
  if(error&&error.code==='identity_evidence_invalid')throw invalid(error.reason||reason);
  throw error;
 }
}

// Pure (async only for SHA-256). The plan of an ANSWER row.
// input: {proposition:{scheme,id}, answerClass:'refused', digest (64 hex), ruleVersion, observedAt, route (one of the six admission routes), sourceScope (the coverage epoch), supersedesKey?, sourceRef?}
// A class other than `refused` is not an answer row: it is `identity_evidence_state_invalid` here (the entry point `recordRefusal` answers `not_recorded` for it before planning).
export async function planRefusalRow(input){
 if(!plain(input))throw invalid('not_an_object');
 const proposition=propositionOf(input.proposition||{});
 if(!ANSWER_CLASSES.includes(input.answerClass))throw invalid('answer_class');
 if(input.answerClass!==LOOKUP_ANSWER_CLASS)throw invalid('answer_class_is_not_a_refusal');
 const plan=await normalized({subject:{kind:proposition.scheme,value:proposition.id},relation:LOOKUP_RELATION,polarity:'restricts',route:input.route,method:LOOKUP_METHOD,sourceRoot:input.digest,sourceRef:input.sourceRef,
  sourceScope:input.sourceScope,supersedesKey:input.supersedesKey,observedAt:input.observedAt,answerClass:input.answerClass,ruleVersion:input.ruleVersion},'refusal');
 return seal({kind:'answer',proposition,...plan});
}

// Pure (async only for SHA-256). The plan of a scoped WITHDRAWAL row of ONE earlier row of the proposition (an answer, or a withdrawal: withdrawing a withdrawal restores what it withdrew; the walk is the AIR-624 one).
// input: {proposition, withdrawsKey (64 hex), method:'owner_statement'|'page_check', route (a six admission route or 'owner_action'), digest (the root of the check or statement), observedAt, sourceRef?}
export async function planRefusalWithdrawal(input){
 if(!plain(input))throw invalid('not_an_object');
 const proposition=propositionOf(input.proposition||{});
 if(typeof input.withdrawsKey!=='string'||!HEX64.test(input.withdrawsKey))throw invalid('withdraws_key');
 const plan=await normalized({subject:{kind:proposition.scheme,value:proposition.id},relation:LOOKUP_RELATION,polarity:'refutes',route:input.route,method:input.method,sourceRoot:input.digest,sourceRef:input.sourceRef,
  scopeEvidenceKey:input.withdrawsKey,observedAt:input.observedAt},'withdrawal');
 return seal({kind:'withdrawal',proposition,...plan});
}

// `ledger_absent` (no ledger at this schema), `refusal_family_not_installed` (the ledger exists below version 61) or `ready`. Anything else (a version at or above 61 without the family, the family below 61, a missing lookup trigger or a shape
// trigger that does not name the relation) THROWS `film_person_unavailable`: the writer fails closed and never treats a damaged schema as "not installed".
export async function refusalFamilyStatus(env){
 const ledger=await identityEvidenceStatus(env);
 if(ledger==='absent')return 'ledger_absent';
 const db=database(env);
 let row;
 try{row=await one(db,"SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,(SELECT sql FROM sqlite_master WHERE type='table' AND name='film_identity_evidence') AS ledger_sql,(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='film_identity_evidence_lookup_open' AND tbl_name='film_identity_evidence') AS lookup_trigger,(SELECT sql FROM sqlite_master WHERE type='trigger' AND name='film_identity_evidence_insert_shape' AND tbl_name='film_identity_evidence') AS shape_sql");}
 catch(error){throw failed('film_person_unavailable',error);}
 const version=Number(row?.version);
 const hasColumns=typeof row?.ledger_sql==='string'&&/answer_class/.test(row.ledger_sql)&&/rule_version/.test(row.ledger_sql);
 const hasShape=typeof row?.shape_sql==='string'&&row.shape_sql.includes('lookup_answer');
 const trigger=Number(row?.lookup_trigger);
 if(!Number.isFinite(version))throw failed('film_person_unavailable',new Error('refusal_family_unreadable_schema'));
 if(version<REFUSAL_SCHEMA){
  if(hasColumns||hasShape||trigger!==0)throw failed('film_person_unavailable',new Error('refusal_family_present_below_schema_61'));
  return 'refusal_family_not_installed';
 }
 if(!hasColumns||!hasShape||trigger!==1)throw failed('film_person_unavailable',new Error('refusal_family_inconsistent_at_schema_'+version));
 return 'ready';
}

const COLUMNS='evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at,answer_class,rule_version';
const INSERT='INSERT INTO film_identity_evidence ('+COLUMNS+') VALUES ('+COLUMNS.split(',').map(()=>'?').join(',')+') ON CONFLICT(evidence_key) DO NOTHING';
function stamp(value,reason){
 if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))throw invalid(reason);
 return new Date(Date.parse(value)).toISOString();
}
function planOf(plan){
 if(!plan||!SEALED.has(plan)||!plain(plan.row)||!HEX64.test(plan.evidenceKey||'')||plan.row.relation!==LOOKUP_RELATION||!['answer','withdrawal'].includes(plan.kind))throw invalid('plan');
 const r=plan.row,p=plan.proposition;
 if(!p||p.scheme!==r.subjectKind||p.id!==r.subjectValue||r.polarity!==(plan.kind==='answer'?'restricts':'refutes')||(plan.kind==='answer')!==(r.answerClass!==undefined&&r.answerClass!==null))throw invalid('plan_row_is_not_the_proposition');
 return plan;
}
// The write boundary also re-derives the v2 key from the row itself: a key that is not the ledger's key of THIS row is never persisted.
async function verifiedPlan(plan){
 const p=planOf(plan);
 let key;
 try{key=await evidenceKeyOf(p.row);}catch{throw invalid('plan_key');}
 if(key!==p.evidenceKey)throw invalid('plan_key_is_not_the_row_key');
 return p;
}

// The ONE insert of a planned row. `Film` is always NULL; `requestId` is the caller's own attempt's request id; `at` the batch clock.
export function refusalInsertStatement(plan,{requestId,at}={}){
 const p=planOf(plan),r=p.row;
 if(typeof requestId!=='string'||!REQUEST.test(requestId))throw invalid('request_id');
 return [INSERT,[p.evidenceKey,null,r.subjectKind,r.subjectValue,r.relation,null,null,r.polarity,r.route,r.method,r.sourceRoot,r.sourceRef,r.sourceScope,r.scopeEvidenceKey,r.supersedesKey,r.observedAt,'live',null,null,requestId,stamp(at,'at'),r.answerClass,r.ruleVersion]];
}
// The exact proposition of a planned row, null-safe on every optional field: this batch's own insert, or an identical earlier row of another request that the keyed insert left untouched (keep-first).
export function refusalPropositionCondition(plan){
 const p=planOf(plan),r=p.row;
 return {sql:'EXISTS (SELECT 1 FROM film_identity_evidence WHERE evidence_key=? AND subject_kind=? AND subject_value=? AND relation=? AND film_id IS NULL AND object_kind IS NULL AND polarity=? AND route=? AND method=? AND source_root IS ? AND source_scope IS ? AND scope_evidence_key IS ? AND supersedes_key IS ? AND answer_class IS ? AND rule_version IS ? AND origin=?)',
  params:[p.evidenceKey,r.subjectKind,r.subjectValue,r.relation,r.polarity,r.route,r.method,r.sourceRoot,r.sourceScope,r.scopeEvidenceKey,r.supersedesKey,r.answerClass,r.ruleVersion,'live']};
}

// The caller's owned attempt, validated: the key MUST be the admission key of THIS proposition (a refusal of tmdb 603 is never written under another id's attempt). `now` is rejected, see below.
function markOf(mark,plan){
 if(!plain(mark)||typeof mark.requestId!=='string'||!REQUEST.test(mark.requestId)||!Number.isInteger(mark.attempt)||mark.attempt<1||typeof mark.operationKey!=='string')throw invalid('mark');
 const p=plan.proposition;
 const expected=keyOfScheme(p.scheme==='letterboxd_lid'?'lid':'tmdb',p.id);
 if(mark.operationKey!==expected)throw invalid('mark_is_not_the_proposition_key');
 // The attempt's deadline is ALWAYS judged by the database clock (as S2 does). A caller-supplied instant never stands in for it; `input.now` only stamps the observation and recording times.
 if(mark.now!==undefined)throw invalid('mark_now_is_not_accepted');
 return Object.freeze({requestId:mark.requestId,attempt:mark.attempt,operationKey:mark.operationKey});
}

// The statements of the writer's batch AFTER the fenced head: the admission marker, the caller's own pending attempt, the insert and the exact proposition. Nothing else: no Film, claim, admission row, revision bump or receipt tail.
export function refusalStatements({plan,at,mark,admissionCondition}={}){
 const p=planOf(plan);
 const m=markOf(mark,p);
 const A=fenced.assertSql;
 const owned=ownedAttemptCondition({origin:UNIFIED_ADMISSION_ORIGIN,operationKey:m.operationKey,requestId:m.requestId,attempt:m.attempt});
 const proposition=refusalPropositionCondition(p);
 return [
  authorityAssertion(A,admissionCondition),
  [A(owned.sql),owned.params],
  refusalInsertStatement(p,{requestId:m.requestId,at}),
  [A(proposition.sql),proposition.params],
 ];
}

const TRIGGER=/film_identity_evidence_[a-z_]+/;
// PREFLIGHT (no batch is sent), PRIVATE: the plan is verified, the Film/Person gate and the admission pin are read and checked, and the whole batch is built ONCE from the sealed plan and the caller's own attempt. There is no public way to
// submit statements: `commitRefusal` and `recordRefusal` are the only writers and each builds its batch here. Any error here is definite (nothing was submitted) and is never settled by readback.
async function prepareRefusal(env,{plan,at,mark,authority=null}={}){
 const p=await verifiedPlan(plan);
 const m=markOf(mark,p);
 const gate=fenced.bindLetterboxdFence(env,assertWritable(await readAuthority(env)));
 const admission=authority||await readAdmissionAuthority(env);
 if(admissionRoute(admission)!=='d1')throw admissionClosedError(admission.mode);
 const statements=[...fenced.head(gate,[]),...refusalStatements({plan:p,at,mark:m,admissionCondition:d1BatchCondition(admission)})];
 return Object.freeze({plan:p,mark:m,gate,admission,statements:Object.freeze(statements.map(([sql,params])=>Object.freeze([sql,Object.freeze([...params])])))});
}
// SUBMISSION of a prepared batch, PRIVATE. `sent` is OBSERVED, never inferred: the database handed to the shared fenced writer is a thin spy whose `batch` records that the batch was handed to the database. A failure of statement construction
// (`prepare`/`bind`) therefore has `sent:false`, whatever the error code says. -> {ok:true} or {ok:false,error,sent}.
async function submitRefusal(env,prepared){
 const db=database(env);
 let sent=false;
 const spy={prepare:(...args)=>db.prepare(...args),batch:(...args)=>{sent=true;return db.batch(...args);}};
 const spied=env&&typeof env.prepare==='function'?spy:{...env,DB:spy};
 try{await fenced.commit(spied,prepared.gate,prepared.statements.map(([sql,params])=>[sql,[...params]]),[],[]);return {ok:true};}
 catch(error){
  // a ledger trigger (shape, scope target, supersession target, marker) names itself: typed, never a generic failure
  const named=TRIGGER.exec(String(error?.cause?.message||''));
  return {ok:false,sent,error:error?.code==='film_person_unavailable'&&named?failed(named[0],error):error};
 }
}
// The fenced commit of one planned row (the only public way to write besides `recordRefusal`): builds its own batch from the sealed plan and the caller's own attempt. Throws the typed errors of the fenced writer.
export async function commitRefusal(env,input={}){
 const prepared=await prepareRefusal(env,input);
 const out=await submitRefusal(env,prepared);
 if(!out.ok)throw out.error;
 return {evidenceKey:prepared.plan.evidenceKey};
}
// The outcome of a SUBMITTED batch is unknown only when the writer reports `film_person_unavailable` for a failure that is not a rolled-back CHECK (a lost connection or reply) AND the batch was actually handed to the database.
const uncertain=out=>out.sent===true&&out.error?.code==='film_person_unavailable'&&!!out.error.cause&&!/CHECK constraint failed/i.test(String(out.error.cause?.message||out.error.cause));

// Every assertion of the submitted batch, evaluated NOW in ONE read (one coherent snapshot): the shared CAS row itself, the Film/Person gate and any bound Letterboxd producer or effect fence at the captured values, the admission marker at
// the captured pin and the own attempt on the database clock. These are the batch's own statements (the insert is the only one left out) taken WHOLE, including their `film_person_cas` existence predicate, so the settlement can never hold a weaker
// fence than the batch carried. Any doubt (an unrecognized statement, a read failure, a missing CAS row) is false.
const CAS_FULL=fenced.assertSql('\u0000');
const CAS_START=CAS_FULL.slice(0,CAS_FULL.indexOf('EXISTS (SELECT 1 FROM film_person_cas'));
const CAS_END=CAS_FULL.slice(CAS_FULL.indexOf('\u0000')+2);
async function fencesHold(env,prepared){
 try{
  const conditions=[],params=[];
  for(const [sql,bound] of prepared.statements){
   if(sql.startsWith('INSERT INTO film_identity_evidence '))continue;
   if(!sql.startsWith(CAS_START)||!sql.endsWith(CAS_END)||!sql.slice(CAS_START.length).startsWith('EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND ('))return false;
   conditions.push('('+sql.slice(CAS_START.length,sql.length-CAS_END.length)+')');params.push(...bound);
  }
  if(!conditions.length)return false;
  const row=await one(database(env),'SELECT CASE WHEN '+conditions.join(' AND ')+' THEN 1 ELSE 0 END AS ok',params);
  return Number(row?.ok)===1;
 }catch{return false;}
}

// Read-only. The stored state of ONE planned row by its key: `absent`, `recorded` (the EXACT proposition is stored: key, subject, polarity, route, method, digest, epoch, withdrawal, supersession, class, rule), or a key that
// holds something else, which is a damaged ledger and throws (never read as recorded or as absent).
export async function readRefusalRow(env,plan){
 const p=await verifiedPlan(plan);
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const condition=refusalPropositionCondition(p);
 let row;
 try{row=await one(db,'SELECT seq,request_id,observed_at,('+condition.sql+') AS exact FROM film_identity_evidence WHERE evidence_key=?',[...condition.params,p.evidenceKey]);}
 catch(error){throw failed('film_person_unavailable',error);}
 if(!row)return Object.freeze({state:'absent',evidenceKey:p.evidenceKey});
 const exact=typeof row.exact==='bigint'?Number(row.exact):row.exact;
 if(exact!==1)throw failed('film_person_unavailable',new Error('identity_evidence_key_holds_another_proposition'));
 return Object.freeze({state:'recorded',evidenceKey:p.evidenceKey,seq:Number(row.seq),requestId:row.request_id,observedAt:row.observed_at});
}

// The entry point. input: the plan input of `planRefusalRow` (an answer) or of `planRefusalWithdrawal` (`withdrawsKey` present), plus `mark` = the caller's OWN pending attempt of the proposition's admission key
// `{operationKey, requestId, attempt}` (the S2 hold; a `now` on the mark is refused) and `now?`/`authority?` (the admission pin).
// -> {kind:'refusal_write', state, written, ...}
//   not_recorded   the answer class is not an explicit policy refusal: no read, no write, the attempt is untouched and not spent (the caller keeps its retry state);
//   unavailable    the ledger or the family is not installed at this schema (`reason`): nothing written;
//   recorded       the exact row is stored (`own`: this request's batch wrote it; otherwise keep-first of an identical earlier row; `reconciled`: settled by readback after an uncertain outcome).
// Everything else throws a typed error with nothing recorded: `film_person_precondition` / `film_person_revision_conflict` (a stale or foreign attempt, an expired window), `letterboxd_admission_closed` or
// `film_person_generation_moved` (a moved marker), `film_identity_evidence_supersedes` / `_scope` (a target that is not of this proposition), `film_person_unavailable` (a damaged database).
// The caller settles ITS attempt by returning REFUSAL_RELEASE; this module never writes a receipt.
export async function recordRefusal(env,input={}){
 if(!plain(input))throw invalid('not_an_object');
 const withdrawal=input.withdrawsKey!==undefined&&input.withdrawsKey!==null;
 if(!withdrawal){
  if(!ANSWER_CLASSES.includes(input.answerClass))throw invalid('answer_class');
  if(input.answerClass!==LOOKUP_ANSWER_CLASS)return Object.freeze({kind:'refusal_write',state:'not_recorded',reason:'transient_answer',answerClass:input.answerClass,written:false});
 }
 const plan=withdrawal?await planRefusalWithdrawal(input):await planRefusalRow(input);
 markOf(input.mark,plan);
 const family=await refusalFamilyStatus(env);
 if(family!=='ready')return Object.freeze({kind:'refusal_write',state:'unavailable',reason:family,proposition:plan.proposition.key,written:false});
 const clock=clockOf(input.now);
 // PREFLIGHT: the gate and the admission pin are read once and captured with the whole batch. A preflight failure (an unreadable gate, a closed pin, a statement that cannot be built) means no batch was sent and is NEVER settled by readback.
 const prepared=await prepareRefusal(env,{plan,at:clock(),mark:input.mark,authority:input.authority||null});
 const own=prepared.mark;
 const done=(found,extra={})=>Object.freeze({kind:'refusal_write',state:'recorded',rowKind:plan.kind,proposition:plan.proposition.key,evidenceKey:plan.evidenceKey,seq:found.seq,own:found.requestId===own.requestId,written:found.requestId===own.requestId,...extra});
 const out=await submitRefusal(env,prepared);
 if(!out.ok){
  // ONLY an uncertain outcome of the SUBMITTED batch (the reply was lost) is settled by READBACK of the exact key, never by a retry. A fence or precondition failure (a stale, foreign or expired attempt, a moved admission generation, a moved
  // Film/Person generation, producer or effect fence, a revision conflict) is a definite rollback and always propagates, whether or not an earlier row of this key is stored. This request's own row settles it; ANOTHER request's identical row (keep-first)
  // settles it only while every assertion of the captured batch holds now (one coherent read), never on the strength of the row's existence.
  if(uncertain(out)){
   let found=null;
   try{found=await readRefusalRow(env,plan);}catch{/* the original error stands */}
   if(found&&found.state==='recorded'&&(found.requestId===own.requestId||await fencesHold(env,prepared)))return done(found,{reconciled:true});
  }
  throw out.error;
 }
 const found=await readRefusalRow(env,plan);
 if(found.state!=='recorded')throw failed('film_person_unavailable',new Error('refusal_row_missing_after_commit'));
 return done(found);
}

// Read-only. The settlement of a LOST reply when the attempt is no longer owned: is the exact row stored? -> {state:'recorded'|'absent', ...}. It writes nothing and never retries.
export async function reconcileRefusal(env,input={}){
 if(!plain(input))throw invalid('not_an_object');
 const withdrawal=input.withdrawsKey!==undefined&&input.withdrawsKey!==null;
 if(!withdrawal&&input.answerClass!==LOOKUP_ANSWER_CLASS){
  if(!ANSWER_CLASSES.includes(input.answerClass))throw invalid('answer_class');
  return Object.freeze({kind:'refusal_reconcile',state:'not_recorded',reason:'transient_answer'});
 }
 const plan=withdrawal?await planRefusalWithdrawal(input):await planRefusalRow(input);
 const family=await refusalFamilyStatus(env);
 if(family!=='ready')return Object.freeze({kind:'refusal_reconcile',state:'unavailable',reason:family});
 return Object.freeze({kind:'refusal_reconcile',proposition:plan.proposition.key,...await readRefusalRow(env,plan)});
}
