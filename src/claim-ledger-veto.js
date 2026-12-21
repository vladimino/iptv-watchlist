// AIR-624 (ADR 0184 amendment, Accepted, option B). The additional veto for one proposition:
// same_work(letterboxd_lid, tmdb_movie), stored in canonical order.
// Not called by the claim planner. A later activation has to wire this same reduction; this file does not change live claim behaviour.
// AIR-847: the typed Film resolver imports classifyClaimLedger for its opt-in pairVeto read, so this module is scoped into the Worker bundle with it; nothing routed calls the veto.
// Ratings marks stay the positive proof. Absence of a row is not a refusal.
// Any in-force owner assert, including a reconstructed or null-root one, disagrees with an in-force owner
// proposition-level refutes: unresolved. Only an eligible owner assert (live, known root) outranks a
// verified contradiction or lifts restricts. A withdrawal chain has no depth cap. A cycle is unresolved.
import {failed,one} from './film-person-authority.js';
import {HISTORICAL_INFERRED_RULE} from './identity-evidence-vocabulary.js';
export {HISTORICAL_INFERRED_RULE};

const propositionOf=kind=>"relation='same_work' AND subject_kind='letterboxd_lid' AND subject_value=? AND object_kind='"+kind+"' AND object_value=?";
const PROPOSITION=propositionOf('tmdb_movie');
const objectKindOf=kind=>kind==='tmdb_tv'?'tmdb_tv':'tmdb_movie';

// One indexed reduction of this proposition. A scoped refutes withdraws its target only while that row is itself in force, whatever
// the causal order of the two rows (ADR 0184: a forward reference withdraws the named key whenever it is present).
// Two walks give the same in-force keys. The FAST walk is for the ledger as the writers produce it: `seq` is AUTOINCREMENT and every
// writer omits it, and a Film-bound scoped refutes must name an existing row (0042 `film_identity_evidence_scope_target`), so a
// withdrawal has a higher `seq` than its target. It visits the rows newest to oldest, ONE step per row: a row is in force when no row
// naming it as its scope is already in force (a seek on `film_identity_evidence_scope_ref` and a substring test), so an even chain
// restores the target, an odd chain withdraws it, one live withdrawal among several is enough and a superseded row (never in `base`)
// withdraws nothing. The schema does not forbid an explicit `seq` (0041 only refuses a duplicate), so a withdrawal CAN have a lower
// `seq` than its target. When ANY edge of the proposition does, the rows are not topologically ordered by `seq` and the fast walk
// is not used: the CLOSURE walk answers instead. It grows the in-force keys one settled row at a time, scans the proposition at each
// step and is superlinear (cubic on a chain), but it is correct for any order, and a row that never settles (a cycle) makes the
// reduction `identity_evidence_unresolved`. Costs, measured: docs/evidence/film-person/air-624-claim-ledger-veto-cost-2026-12-02.md.
const reductionOf=proposition=>`WITH RECURSIVE
base AS (
 SELECT seq,evidence_key,polarity,route,method,source_root,source_scope,scope_evidence_key,origin
 FROM film_identity_evidence
 WHERE ${proposition}
 AND NOT EXISTS (SELECT 1 FROM film_identity_evidence sup WHERE sup.supersedes_key=film_identity_evidence.evidence_key)
),
ord AS (SELECT evidence_key,row_number() OVER (ORDER BY seq DESC) AS rn FROM base),
walk(rn,keys) AS (
 SELECT 0,'/'
 UNION ALL
 SELECT ord.rn,walk.keys || CASE WHEN EXISTS (
   SELECT 1 FROM film_identity_evidence w
   WHERE w.scope_evidence_key=ord.evidence_key AND instr(walk.keys,'/'||w.evidence_key||'/')>0
  ) THEN '' ELSE ord.evidence_key||'/' END
 FROM walk JOIN ord ON ord.rn=walk.rn+1
),
edge AS (
 SELECT evidence_key AS src, scope_evidence_key AS dst FROM base
 WHERE polarity='refutes' AND scope_evidence_key IS NOT NULL
),
grow(keys) AS (
 SELECT '/' || ifnull(group_concat(evidence_key, '/'), '') || '/' FROM base
 WHERE NOT EXISTS (SELECT 1 FROM edge WHERE edge.dst = base.evidence_key)
 UNION
 SELECT grow.keys || (
  SELECT base.evidence_key FROM base
  WHERE instr(grow.keys, '/' || base.evidence_key || '/') = 0
  AND EXISTS (SELECT 1 FROM edge WHERE edge.dst = base.evidence_key)
  AND NOT EXISTS (
   SELECT 1 FROM edge
   WHERE edge.dst = base.evidence_key
   AND (
    instr(grow.keys, '/' || edge.src || '/') > 0
    OR NOT EXISTS (
     SELECT 1 FROM edge killer
     WHERE killer.dst = edge.src AND instr(grow.keys, '/' || killer.src || '/') > 0
    )
   )
  )
  ORDER BY base.evidence_key LIMIT 1
 ) || '/'
 FROM grow
 WHERE (
  SELECT base.evidence_key FROM base
  WHERE instr(grow.keys, '/' || base.evidence_key || '/') = 0
  AND EXISTS (SELECT 1 FROM edge WHERE edge.dst = base.evidence_key)
  AND NOT EXISTS (
   SELECT 1 FROM edge
   WHERE edge.dst = base.evidence_key
   AND (
    instr(grow.keys, '/' || edge.src || '/') > 0
    OR NOT EXISTS (
     SELECT 1 FROM edge killer
     WHERE killer.dst = edge.src AND instr(grow.keys, '/' || killer.src || '/') > 0
    )
   )
  )
  ORDER BY base.evidence_key LIMIT 1
 ) IS NOT NULL
),
settled AS (
 SELECT CASE
  WHEN EXISTS (
   SELECT 1 FROM ord d
   JOIN film_identity_evidence w ON w.scope_evidence_key=d.evidence_key
   JOIN ord s ON s.evidence_key=w.evidence_key
   WHERE s.rn>d.rn
  ) THEN (SELECT keys FROM grow ORDER BY length(keys) DESC LIMIT 1)
  ELSE (SELECT keys FROM walk ORDER BY rn DESC LIMIT 1)
 END AS keys
),
live AS (
 SELECT base.* FROM base,settled
 WHERE base.scope_evidence_key IS NULL
 AND instr(settled.keys,'/'||base.evidence_key||'/')>0
)
`;
const REDUCTION=reductionOf(PROPOSITION);
const REDUCTION_TV=reductionOf(propositionOf('tmdb_tv'));
const reductionFor=kind=>objectKindOf(kind)==='tmdb_tv'?REDUCTION_TV:REDUCTION;

// The verdict CASE and the eligible-proof EXISTS are each written ONCE and composed on the ONE shared REDUCTION: the veto, the S2 completion boolean and the S3 coherent decision are three projections of the same walk, never copies of it.
// The two ways the withdrawal walk can fail to settle (a cycle, or a row that is neither in force nor withdrawn by an in-force row): written ONCE, used by the same_work verdict and by the lookup-answer family.
const unresolvedWhens=result=>`WHEN (SELECT keys FROM settled) IS NULL THEN ${result}
 WHEN EXISTS (
  SELECT 1 FROM base, settled
  WHERE instr(settled.keys,'/'||base.evidence_key||'/')=0
  AND NOT EXISTS (
   SELECT 1 FROM film_identity_evidence w
   WHERE w.scope_evidence_key=base.evidence_key AND instr(settled.keys,'/'||w.evidence_key||'/')>0
  )
 ) THEN ${result}`;
const UNRESOLVED_WHENS=unresolvedWhens("'identity_evidence_unresolved'");
// ADR 0255 decision 4: ONE accepted-pair projection beside the veto and `eligible`, on the same single reduction walk. The accepted-inference row of the rule `historical_inferred_v1` (ADR 0255 decision 3): live, `asserts`,
// route `letterboxd_export_import`, method `title_year`, scope the literal rule id, a 64-hex source root. It is NEVER `eligible` (only a live `page_check` or `owner_statement` is) and never lifts a restriction by itself.
const INFERENCE_ONLY="route='letterboxd_export_import' AND method='title_year_search'";
const ACCEPTED_ROW=`polarity='asserts' AND origin='live' AND route='letterboxd_export_import' AND method='title_year' AND source_scope='${HISTORICAL_INFERRED_RULE}' AND source_root IS NOT NULL AND length(source_root)=64 AND source_root NOT GLOB '*[^0-9a-f]*'`;
// acceptedHistorical (0/1): exactly one live accepted-inference row, EVERY live `restricts` row inference-only, no live `refutes` row of any kind, no owner-action row of any polarity, and no unresolved withdrawal chain.
const ACCEPTED_HISTORICAL=`(CASE
 WHEN NOT EXISTS (SELECT 1 FROM base) THEN 0
 ${unresolvedWhens('0')}
 WHEN (SELECT COUNT(*) FROM live WHERE ${ACCEPTED_ROW})<>1 THEN 0
 WHEN EXISTS (SELECT 1 FROM live WHERE polarity='restricts' AND NOT (${INFERENCE_ONLY})) THEN 0
 WHEN EXISTS (SELECT 1 FROM live WHERE polarity='refutes') THEN 0
 WHEN EXISTS (SELECT 1 FROM live WHERE route='owner_action') THEN 0
 ELSE 1 END)`;
// The verdict CASE, written ONCE. `identity` mode (ADR 0255 decision 4) adds exactly one suppression to the `restricts` branch: when acceptedHistorical holds, the preserved inference-only restriction is not a refusal. Every other branch is the
// same text, so the default mode is byte-identical to the former constant and a pair without the accepted row behaves the same in both modes.
const reasonCase=identity=>`CASE
 WHEN NOT EXISTS (SELECT 1 FROM base) THEN NULL
 ${UNRESOLVED_WHENS}
 WHEN EXISTS (SELECT 1 FROM live WHERE route='owner_action' AND method='owner_statement' AND polarity='asserts')
  AND EXISTS (SELECT 1 FROM live WHERE route='owner_action' AND method='owner_statement' AND polarity='refutes') THEN 'identity_evidence_unresolved'
 WHEN EXISTS (SELECT 1 FROM live WHERE route='owner_action' AND method='owner_statement' AND polarity='refutes')
  OR (EXISTS (SELECT 1 FROM live WHERE polarity='refutes' AND method='page_check' AND NOT (route='owner_action' AND method='owner_statement'))
   AND NOT EXISTS (SELECT 1 FROM live WHERE route='owner_action' AND method='owner_statement' AND polarity='asserts' AND origin='live' AND source_root IS NOT NULL))
  THEN 'identity_evidence_refuted'
 WHEN EXISTS (SELECT 1 FROM live WHERE polarity='restricts')
  AND NOT EXISTS (SELECT 1 FROM live WHERE polarity='asserts' AND method='page_check' AND origin='live' AND source_root IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM live WHERE route='owner_action' AND method='owner_statement' AND polarity='asserts' AND origin='live' AND source_root IS NOT NULL)${identity?`
  AND ${ACCEPTED_HISTORICAL}=0`:''}
  THEN 'identity_evidence_restricted'
 ELSE NULL END`;
const REASON_CASE=reasonCase(false);
const IDENTITY_REASON_CASE=reasonCase(true);
const ELIGIBLE_EXISTS="EXISTS (SELECT 1 FROM live WHERE polarity='asserts' AND origin='live' AND source_root IS NOT NULL AND method IN ('page_check','owner_statement'))";

export function claimLedgerReasonSql(){
 return REDUCTION+`SELECT ${REASON_CASE} AS reason`;
}

// AIR-807: the SAME reduction answers one more boolean for the unified admission: an ELIGIBLE in-force positive proof of the pair (a live assert with a known root by page_check or owner_statement, in force after every withdrawal chain is settled). It is the
// completion fact the commit asserts and the planner reads; there is no second eligibility reader. Absence of a veto is never proof; a withdrawn proof, even one whose withdrawal is itself withdrawn, is judged here exactly as the veto judges it.
export function claimLedgerEligibleProofSql(objectKind='tmdb_movie'){
 return '('+reductionFor(objectKind)+`SELECT ${ELIGIBLE_EXISTS} AS hit)`;
}
export function claimLedgerEligibleProofGuard(lid,tmdb,objectKind='tmdb_movie'){
 const sql=claimLedgerEligibleProofSql(objectKind);
 if((sql.match(/\?/g)||[]).length!==2)throw failed('film_person_unavailable');
 return {sql,params:[lid,tmdb]};
}
export async function readClaimLedgerEligibleProof(db,{lid,tmdb}={}){
 if(!db)throw failed('film_person_unavailable');
 const guard=claimLedgerEligibleProofGuard(String(lid),String(tmdb));
 try{return Number((await one(db,'SELECT '+guard.sql+' AS hit',guard.params))?.hit)===1;}
 catch(error){throw failed('film_person_unavailable',error);}
}

// AIR-823 (S3): the veto reason AND the eligible proof from ONE statement on the ONE reduction, so a concurrent append between two reads can never give a verdict from one snapshot and an
// eligibility from another. `reason` is the veto reason (NULL: none) and `eligible` the in-force eligible positive proof; the returned shape is validated (a missing column, a non-string
// reason or a non-0/1 eligible is `film_person_unavailable`, never a default).
export function claimLedgerDecisionSql(objectKind='tmdb_movie'){
 return reductionFor(objectKind)+`SELECT ${REASON_CASE} AS reason, ${ELIGIBLE_EXISTS} AS eligible`;
}
export async function readClaimLedgerDecision(db,{lid,tmdb,objectKind='tmdb_movie'}={}){
 if(!db)throw failed('film_person_unavailable');
 const sql=claimLedgerDecisionSql(objectKind);
 if((sql.match(/\?/g)||[]).length!==2)throw failed('film_person_unavailable');
 let row;
 try{row=await one(db,sql,[String(lid),String(tmdb)]);}
 catch(error){throw failed('film_person_unavailable',error);}
 if(!row||typeof row!=='object'||!Object.hasOwn(row,'reason')||!Object.hasOwn(row,'eligible')||(row.reason!==null&&typeof row.reason!=='string'))throw failed('film_person_unavailable');
 // `eligible` is a SQL 0 or 1: a number (or a bigint) only. null, '', a boolean or a string is NOT read as 0, it is a damaged answer.
 const eligible=typeof row.eligible==='bigint'?Number(row.eligible):row.eligible;
 if(eligible!==0&&eligible!==1)throw failed('film_person_unavailable');
 return {veto:verdictOf(row.reason),eligible:eligible===1};
}

// ADR 0255 decisions 2 and 3: what the historical writer needs BEFORE its insert, on the same reduction. `candidate_ok` (0/1) is acceptedHistorical's clauses (b) and (c) and "no unresolved chain" without requiring the accepted row to exist yet, and at most
// ONE live accepted-inference row (none yet, or the one already written): every live `restricts` row inference-only, no live `refutes` row, no owner-action row, nothing unresolved. It is NOT a veto of the default mode: the old inference-only restriction
// is exactly what the rule resolves. `retired_accepted` (0/1) is predicate 5's "the exact pair has a retired accepted-inference row": a row of the accepted shape that is in `base` but no longer live (a scoped withdrawal in force).
const CANDIDATE_OK=`(CASE
 WHEN NOT EXISTS (SELECT 1 FROM base) THEN 1
 ${unresolvedWhens('0')}
 WHEN (SELECT COUNT(*) FROM live WHERE ${ACCEPTED_ROW})>1 THEN 0
 WHEN EXISTS (SELECT 1 FROM live WHERE polarity='restricts' AND NOT (${INFERENCE_ONLY})) THEN 0
 WHEN EXISTS (SELECT 1 FROM live WHERE polarity='refutes') THEN 0
 WHEN EXISTS (SELECT 1 FROM live WHERE route='owner_action') THEN 0
 ELSE 1 END)`;
const RETIRED_ACCEPTED=`(CASE WHEN EXISTS (SELECT 1 FROM base WHERE ${ACCEPTED_ROW} AND NOT EXISTS (SELECT 1 FROM live WHERE live.evidence_key=base.evidence_key)) THEN 1 ELSE 0 END)`;
export function claimLedgerHistoricalStateSql(){
 return REDUCTION+`SELECT ${CANDIDATE_OK} AS candidate_ok, ${RETIRED_ACCEPTED} AS retired_accepted, ${ACCEPTED_HISTORICAL} AS accepted_historical`;
}
// -> {candidateOk, retiredAccepted, acceptedHistorical}. Damaged answers are `film_person_unavailable`.
export async function readHistoricalPairState(db,{lid,tmdb}={}){
 if(!db)throw failed('film_person_unavailable');
 const sql=claimLedgerHistoricalStateSql();
 if((sql.match(/\?/g)||[]).length!==2)throw failed('film_person_unavailable');
 let row;
 try{row=await one(db,sql,[String(lid),String(tmdb)]);}
 catch(error){throw failed('film_person_unavailable',error);}
 for(const column of ['candidate_ok','retired_accepted','accepted_historical'])if(!row||typeof row!=='object'||!Object.hasOwn(row,column))throw failed('film_person_unavailable');
 return Object.freeze({candidateOk:bit(row.candidate_ok),retiredAccepted:bit(row.retired_accepted),acceptedHistorical:bit(row.accepted_historical)});
}
// The NEGATIVE current-state guard the historical writer asserts BEFORE its inserts: the pair is still a legal candidate (`candidate_ok`) and its exact pair has no retired accepted-inference row. 2 binds.
export function claimLedgerHistoricalCandidateGuard(lid,tmdb){
 const sql='('+REDUCTION+`SELECT (${CANDIDATE_OK}=1 AND ${RETIRED_ACCEPTED}=0) AS hit)=1`;
 if((sql.match(/\?/g)||[]).length!==2)throw failed('film_person_unavailable');
 return {sql,params:[lid,tmdb]};
}

// ADR 0255 decision 4: the SHARED accepted-pair read, one statement on the one reduction. `reason` is the default-mode veto (unchanged), `reason_identity` the identity-mode veto (the preserved inference-only restriction is not a refusal when
// acceptedHistorical holds), `eligible` the upstream-proof boolean (unchanged), `accepted_historical` the third projection and `identity_accepted` the ONE combined expression for IDENTITY USE (never for admission completion):
//   identityAccepted = (eligible AND no veto) OR (acceptedHistorical AND no disallowed veto)
// where a disallowed veto is any identity-mode verdict (with acceptedHistorical true no other verdict than the inference-only restriction can occur, so this is exact). For a pair without the accepted row it equals `eligible AND no veto`.
const IDENTITY_ACCEPTED=`((${ELIGIBLE_EXISTS} AND (${REASON_CASE}) IS NULL) OR (${ACCEPTED_HISTORICAL}=1 AND (${IDENTITY_REASON_CASE}) IS NULL))`;
export function claimLedgerAcceptedPairSql(){
 return REDUCTION+`SELECT ${REASON_CASE} AS reason, ${IDENTITY_REASON_CASE} AS reason_identity, ${ELIGIBLE_EXISTS} AS eligible, ${ACCEPTED_HISTORICAL} AS accepted_historical, ${IDENTITY_ACCEPTED} AS identity_accepted`;
}
const bit=value=>{const v=typeof value==='bigint'?Number(value):value;if(v!==0&&v!==1)throw failed('film_person_unavailable');return v===1;};
// -> {veto, identityVeto, eligible, acceptedHistorical, identityAccepted}. A damaged answer (a missing column, a non-0/1 boolean, a non-string reason) is `film_person_unavailable`, never a default.
export async function readAcceptedPairDecision(db,{lid,tmdb}={}){
 if(!db)throw failed('film_person_unavailable');
 const sql=claimLedgerAcceptedPairSql();
 if((sql.match(/\?/g)||[]).length!==2)throw failed('film_person_unavailable');
 let row;
 try{row=await one(db,sql,[String(lid),String(tmdb)]);}
 catch(error){throw failed('film_person_unavailable',error);}
 for(const column of ['reason','reason_identity','eligible','accepted_historical','identity_accepted'])if(!row||typeof row!=='object'||!Object.hasOwn(row,column))throw failed('film_person_unavailable');
 for(const column of ['reason','reason_identity'])if(row[column]!==null&&typeof row[column]!=='string')throw failed('film_person_unavailable');
 return Object.freeze({veto:verdictOf(row.reason),identityVeto:verdictOf(row.reason_identity),eligible:bit(row.eligible),acceptedHistorical:bit(row.accepted_historical),identityAccepted:bit(row.identity_accepted)});
}
// The ONE guard a claim batch asserts for identity use: the same expression as the read (`identityAccepted`), so the veto guard cannot refuse what the read accepted. 2 binds.
export function claimLedgerAcceptedPairGuard(lid,tmdb){
 const sql='('+REDUCTION+`SELECT ${IDENTITY_ACCEPTED} AS hit)=1`;
 if((sql.match(/\?/g)||[]).length!==2)throw failed('film_person_unavailable');
 return {sql,params:[lid,tmdb]};
}
// The accepted-inference row alone as a boolean over the same reduction (acceptedHistorical): the final POSITIVE assertion of the historical writer, made after its inserts (ADR 0255 decision 3). 2 binds.
export function claimLedgerAcceptedHistoricalGuard(lid,tmdb){
 const sql='('+REDUCTION+`SELECT ${ACCEPTED_HISTORICAL} AS hit)=1`;
 if((sql.match(/\?/g)||[]).length!==2)throw failed('film_person_unavailable');
 return {sql,params:[lid,tmdb]};
}

// AIR-930 review P1.4 (provider limit): D1 refuses an expression tree deeper than 100 (`Expression tree is too large (maximum depth 100)`, SQLITE_ERROR; the sqlite3 CLI allows 1000). The reduction nested inside the fence wrapper
// (`INSERT INTO film_person_cas ... CASE WHEN ... AND (<recursive reduction condition>)`, the `...Guard` forms above) exceeds it. The `...Statement` forms emit the same condition as ONE assertion STATEMENT of the fenced batch with the
// reduction hoisted to the statement's own `WITH`: a false condition still sets `ok` to 0 and fails the whole batch by the same CHECK (the batch is not split). Same truth value as the matching `...Guard`. 2 binds each.
const hoisted=condition=>{
 const sql=REDUCTION+'INSERT INTO film_person_cas (id,ok) SELECT 1,CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND ('+condition+') THEN 1 ELSE 0 END WHERE true ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
 if((sql.match(/\?/g)||[]).length!==2)throw failed('film_person_unavailable');
 return sql;
};
export const claimLedgerAcceptedPairStatement=(lid,tmdb)=>({sql:hoisted(IDENTITY_ACCEPTED+'=1'),params:[lid,tmdb]});
export const claimLedgerAcceptedHistoricalStatement=(lid,tmdb)=>({sql:hoisted(ACCEPTED_HISTORICAL+'=1'),params:[lid,tmdb]});
// The correction's own assertions (ADR 0255 decision 7): the removal branch runs only while the accepted row is the ONLY proof (acceptedHistorical and no upstream-eligible proof), so a page check or owner statement that arrived after
// the plan fails the batch and the claim is never erased; the withdrawal-only branch runs only while an independent upstream-eligible proof with no veto still stands.
export const claimLedgerHistoricalOnlyProofStatement=(lid,tmdb)=>({sql:hoisted(ACCEPTED_HISTORICAL+'=1 AND '+ELIGIBLE_EXISTS+'=0'),params:[lid,tmdb]});
export const claimLedgerIndependentProofStatement=(lid,tmdb)=>({sql:hoisted(ELIGIBLE_EXISTS+'=1 AND ('+REASON_CASE+') IS NULL'),params:[lid,tmdb]});
export const claimLedgerRetiredStatement=(lid,tmdb)=>({sql:hoisted(RETIRED_ACCEPTED+'=1 AND '+ACCEPTED_HISTORICAL+'=0'),params:[lid,tmdb]});
export const claimLedgerHistoricalCandidateStatement=(lid,tmdb)=>({sql:hoisted(CANDIDATE_OK+'=1 AND '+RETIRED_ACCEPTED+'=0'),params:[lid,tmdb]});

const VERDICT={identity_evidence_unresolved:'not_proved',identity_evidence_refuted:'conflict',identity_evidence_restricted:'not_proved'};

export function verdictOf(reason){
 if(reason==null)return null;
 const verdict=VERDICT[reason];
 if(!verdict)throw failed('film_person_unavailable');
 return {verdict,reason};
}

// The boolean a later claim batch would assert. True when this reduction adds no refusal.
export function claimLedgerGuard(lid,tmdb){
 const sql='('+claimLedgerReasonSql()+') IS NULL';
 const binds=(sql.match(/\?/g)||[]).length;
 if(binds!==2)throw failed('film_person_unavailable');
 return {sql,params:[lid,tmdb]};
}

// AIR-826: the veto as ONE assertion STATEMENT of a fenced batch, with the reduction hoisted to the statement's own `WITH`. The same condition inside the batch's assertion wrapper
// (`INSERT INTO film_person_cas ... (SELECT CASE WHEN ... AND (<condition>) ...)`, `claimLedgerGuard`) nests the whole reduction under four more levels of the expression tree, and
// D1 refuses a tree deeper than 100 (`Expression tree is too large (maximum depth 100)`, SQLITE_ERROR; the sqlite3 CLI allows 1000): the unified admission commit therefore failed on every
// pair in production. Hoisted, the condition keeps its own depth and a false verdict still sets `ok` to 0 and fails the whole batch by the same CHECK. Same truth value as `claimLedgerGuard`.
export function claimLedgerGuardStatement(lid,tmdb,objectKind='tmdb_movie'){
 const sql=reductionFor(objectKind)+"INSERT INTO film_person_cas (id,ok) SELECT 1,CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND (("+REASON_CASE+") IS NULL) THEN 1 ELSE 0 END WHERE true ON CONFLICT(id) DO UPDATE SET ok=excluded.ok";
 if((sql.match(/\?/g)||[]).length!==2)throw failed('film_person_unavailable');
 return {sql,params:[lid,tmdb]};
}

function owner(row){return row.route==='owner_action'&&row.method==='owner_statement';}

// The same closure as claimLedgerReasonSql, on rows of this one proposition. A cycle is unresolved.
// `mode: 'identity'` (ADR 0255 decision 4) is the same reduction with the single suppression of the preserved inference-only restriction when acceptedHistorical holds; the default is the unchanged verdict.
const inferenceOnly=row=>row.route==='letterboxd_export_import'&&row.method==='title_year_search';
const HEX64_ROOT=/^[0-9a-f]{64}$/;
const acceptedRow=row=>row.polarity==='asserts'&&row.origin==='live'&&row.route==='letterboxd_export_import'&&row.method==='title_year'&&row.source_scope===HISTORICAL_INFERRED_RULE&&typeof row.source_root==='string'&&HEX64_ROOT.test(row.source_root);
// The pure twin of the whole accepted-pair projection: {unresolved, veto, identityVeto, eligible, acceptedHistorical, identityAccepted, candidateOk, retiredAccepted} (verdict objects like `verdictOf`, or null; the rest booleans).
export function classifyAcceptedPair(rows){
 if(!Array.isArray(rows))throw failed('film_person_unavailable');
 const dead=new Set(rows.map(row=>row.supersedes_key).filter(Boolean));
 const base=rows.filter(row=>!dead.has(row.evidence_key));
 const edges=base.filter(row=>row.polarity==='refutes'&&row.scope_evidence_key).map(row=>[row.evidence_key,row.scope_evidence_key]);
 const out=new Map();
 for(const [src,dst] of edges){
  if(!out.has(src))out.set(src,[]);
  out.get(src).push(dst);
 }
 const color=new Map();
 const cyclic=node=>{
  const state=color.get(node);
  if(state==='visit')return true;
  if(state==='done')return false;
  color.set(node,'visit');
  if((out.get(node)||[]).some(cyclic))return true;
  color.set(node,'done');
  return false;
 };
 if([...out.keys()].some(cyclic)){
  const unresolved=verdictOf('identity_evidence_unresolved');
  return Object.freeze({unresolved:true,veto:unresolved,identityVeto:unresolved,eligible:false,acceptedHistorical:false,identityAccepted:false,candidateOk:false,retiredAccepted:false});
 }
 const incoming=new Map();
 for(const [src,dst] of edges){
  if(!incoming.has(dst))incoming.set(dst,[]);
  incoming.get(dst).push(src);
 }
 const present=new Set(base.map(row=>row.evidence_key));
 const memo=new Map();
 const force=key=>{
  if(memo.has(key))return memo.get(key);
  if(!present.has(key))return false;
  const withdrawn=(incoming.get(key)||[]).some(force);
  memo.set(key,!withdrawn);
  return !withdrawn;
 };
 const live=base.filter(row=>row.scope_evidence_key==null&&force(row.evidence_key));
 const ownerAsserts=live.filter(row=>owner(row)&&row.polarity==='asserts');
 const ownerRefutes=live.some(row=>owner(row)&&row.polarity==='refutes');
 const eligibleOwner=ownerAsserts.some(row=>row.origin==='live'&&row.source_root);
 const eligible=live.some(row=>row.polarity==='asserts'&&row.origin==='live'&&row.source_root&&(row.method==='page_check'||row.method==='owner_statement'));
 const accepted=base.length>0&&live.filter(acceptedRow).length===1
  &&!live.some(row=>row.polarity==='restricts'&&!inferenceOnly(row))&&!live.some(row=>row.polarity==='refutes')&&!live.some(row=>row.route==='owner_action');
 const candidateOk=!base.length||(live.filter(acceptedRow).length<=1&&!live.some(row=>row.polarity==='restricts'&&!inferenceOnly(row))&&!live.some(row=>row.polarity==='refutes')&&!live.some(row=>row.route==='owner_action'));
 const retiredAccepted=base.some(row=>acceptedRow(row)&&!live.some(l=>l.evidence_key===row.evidence_key));
 const reason=identity=>{
  if(!base.length)return null;
  if(ownerAsserts.length&&ownerRefutes)return 'identity_evidence_unresolved';
  const contradiction=live.some(row=>row.polarity==='refutes'&&row.method==='page_check'&&!owner(row));
  if(ownerRefutes||(contradiction&&!eligibleOwner))return 'identity_evidence_refuted';
  const restricts=live.some(row=>row.polarity==='restricts');
  const lift=live.some(row=>row.polarity==='asserts'&&row.method==='page_check'&&row.origin==='live'&&row.source_root);
  if(restricts&&!lift&&!eligibleOwner&&!(identity&&accepted))return 'identity_evidence_restricted';
  return null;
 };
 const veto=verdictOf(reason(false)),identityVeto=verdictOf(reason(true));
 return Object.freeze({unresolved:false,veto,identityVeto,eligible,acceptedHistorical:accepted,identityAccepted:(eligible&&veto===null)||(accepted&&identityVeto===null),candidateOk,retiredAccepted});
}
export function classifyClaimLedger(rows,{mode}={}){
 const decision=classifyAcceptedPair(rows);
 return mode==='identity'?decision.identityVeto:decision.veto;
}

export async function readClaimLedgerVeto(db,{lid,tmdb}){
 let row;
 try{
  row=await one(db,claimLedgerReasonSql(),[lid,tmdb]);
 }catch(error){
  throw failed('film_person_unavailable',error);
 }
 if(!row||typeof row!=='object'||!Object.hasOwn(row,'reason')||(row.reason!==null&&typeof row.reason!=='string'))throw failed('film_person_unavailable');
 return verdictOf(row.reason);
}

// AIR-831 (ADR 0241 S3c): the lookup-answer family (the typed refusal, `relation='lookup_answer'`) reads its in-force answers through THIS SAME reduction (`reductionOf`, the same recursive walk, the same two
// ways to fail to settle in `UNRESOLVED_WHENS`), over the proposition `(subject_kind, subject_value)` instead of the `same_work` pair. There is no second resolver and no second evaluator: a scoped withdrawal
// withdraws an answer exactly as it withdraws a proof, an even chain restores it, a withdrawal with a lower `seq` than its target is handled by the closure walk, and a cycle does not settle. Only the projection differs: the
// `same_work` verdict reads polarity and method; a refusal has no verdict (it is evidence, never a veto and never proof), so this projection returns the in-force answer rows and whether the walk settled, in ONE statement.
const LOOKUP_PROPOSITION="relation='lookup_answer' AND subject_kind=? AND subject_value=?";
const LOOKUP_REDUCTION=reductionOf(LOOKUP_PROPOSITION);
const LOOKUP_SCHEMES=Object.freeze({tmdb_movie:'tmdb_movie',letterboxd_lid:'letterboxd_lid'});
export function claimLedgerLookupSql(){
 return LOOKUP_REDUCTION+`SELECT CASE
 WHEN NOT EXISTS (SELECT 1 FROM base) THEN NULL
 ${UNRESOLVED_WHENS}
 ELSE NULL END AS reason,
 (SELECT COUNT(*) FROM base) AS rows_total,
 (SELECT COALESCE(json_group_array(json_object('evidence_key',e.evidence_key,'seq',e.seq,'polarity',e.polarity,'method',e.method,'route',e.route,'source_root',e.source_root,'source_scope',e.source_scope,'observed_at',e.observed_at,'answer_class',e.answer_class,'rule_version',e.rule_version,'supersedes_key',e.supersedes_key)),'[]') FROM live JOIN film_identity_evidence e ON e.evidence_key=live.evidence_key) AS live_json`;
}
// Read-only. -> {unresolved, total, observations:[{evidenceKey, seq, route, digest, scope, observedAt, answerClass, ruleVersion, supersedesKey}]} in `seq` order. `unresolved` is the walk's own failure to settle (a cycle). An answer that is
// not a `restricts` / `refused` answer, or a malformed reply, is a damaged answer: `film_person_unavailable`, never a default.
export async function readClaimLedgerLookup(db,{scheme,id}={}){
 if(!db)throw failed('film_person_unavailable');
 const kind=LOOKUP_SCHEMES[scheme];
 if(!kind||typeof id!=='string'||!id)throw failed('film_person_unavailable');
 const sql=claimLedgerLookupSql();
 if((sql.match(/\?/g)||[]).length!==2)throw failed('film_person_unavailable');
 let row;
 try{row=await one(db,sql,[kind,id]);}
 catch(error){throw failed('film_person_unavailable',error);}
 if(!row||typeof row!=='object'||!Object.hasOwn(row,'reason')||(row.reason!==null&&row.reason!=='identity_evidence_unresolved')||typeof row.live_json!=='string')throw failed('film_person_unavailable');
 const total=typeof row.rows_total==='bigint'?Number(row.rows_total):row.rows_total;
 if(!Number.isInteger(total)||total<0)throw failed('film_person_unavailable');
 let parsed;
 try{parsed=JSON.parse(row.live_json);}catch(error){throw failed('film_person_unavailable',error);}
 if(!Array.isArray(parsed))throw failed('film_person_unavailable');
 const observations=parsed.map(item=>{
  if(!item||item.polarity!=='restricts'||item.method!=='upstream_lookup'||item.answer_class!=='refused'||typeof item.evidence_key!=='string'||!Number.isInteger(item.seq)||typeof item.rule_version!=='string'||typeof item.source_root!=='string'||typeof item.observed_at!=='string'||typeof item.source_scope!=='string'||typeof item.route!=='string')throw failed('film_person_unavailable');
  return Object.freeze({evidenceKey:item.evidence_key,seq:item.seq,route:item.route,digest:item.source_root,scope:item.source_scope,observedAt:item.observed_at,answerClass:item.answer_class,ruleVersion:item.rule_version,supersedesKey:item.supersedes_key??null});
 }).sort((a,b)=>a.seq-b.seq);
 return Object.freeze({unresolved:row.reason!==null,total,observations:Object.freeze(observations)});
}
