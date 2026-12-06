// AIR-624 (ADR 0184 amendment, Accepted, option B). The additional veto for one proposition:
// same_work(letterboxd_lid, tmdb_movie), stored in canonical order.
// Not called by the claim planner. A later activation has to wire this same reduction; this file does not change live claim behaviour.
// AIR-847: the resolver (src/film-aggregate-resolver.js) imports classifyClaimLedger for its opt-in pairVeto read, so this module is scoped into the Worker bundle with it; nothing routed calls the veto.
// Ratings marks stay the positive proof. Absence of a row is not a refusal.
// Any in-force owner assert, including a reconstructed or null-root one, disagrees with an in-force owner
// proposition-level refutes: unresolved. Only an eligible owner assert (live, known root) outranks a
// verified contradiction or lifts restricts. A withdrawal chain has no depth cap. A cycle is unresolved.
import {failed,one} from './film-person-authority.js';

const PROPOSITION="relation='same_work' AND subject_kind='letterboxd_lid' AND subject_value=? AND object_kind='tmdb_movie' AND object_value=?";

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
const REDUCTION=`WITH RECURSIVE
base AS (
 SELECT seq,evidence_key,polarity,route,method,source_root,scope_evidence_key,origin
 FROM film_identity_evidence
 WHERE ${PROPOSITION}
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

// The verdict CASE and the eligible-proof EXISTS are each written ONCE and composed on the ONE shared REDUCTION: the veto, the S2 completion boolean and the S3 coherent decision are three projections of the same walk, never copies of it.
const REASON_CASE=`CASE
 WHEN NOT EXISTS (SELECT 1 FROM base) THEN NULL
 WHEN (SELECT keys FROM settled) IS NULL THEN 'identity_evidence_unresolved'
 WHEN EXISTS (
  SELECT 1 FROM base, settled
  WHERE instr(settled.keys,'/'||base.evidence_key||'/')=0
  AND NOT EXISTS (
   SELECT 1 FROM film_identity_evidence w
   WHERE w.scope_evidence_key=base.evidence_key AND instr(settled.keys,'/'||w.evidence_key||'/')>0
  )
 ) THEN 'identity_evidence_unresolved'
 WHEN EXISTS (SELECT 1 FROM live WHERE route='owner_action' AND method='owner_statement' AND polarity='asserts')
  AND EXISTS (SELECT 1 FROM live WHERE route='owner_action' AND method='owner_statement' AND polarity='refutes') THEN 'identity_evidence_unresolved'
 WHEN EXISTS (SELECT 1 FROM live WHERE route='owner_action' AND method='owner_statement' AND polarity='refutes')
  OR (EXISTS (SELECT 1 FROM live WHERE polarity='refutes' AND method='page_check' AND NOT (route='owner_action' AND method='owner_statement'))
   AND NOT EXISTS (SELECT 1 FROM live WHERE route='owner_action' AND method='owner_statement' AND polarity='asserts' AND origin='live' AND source_root IS NOT NULL))
  THEN 'identity_evidence_refuted'
 WHEN EXISTS (SELECT 1 FROM live WHERE polarity='restricts')
  AND NOT EXISTS (SELECT 1 FROM live WHERE polarity='asserts' AND method='page_check' AND origin='live' AND source_root IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM live WHERE route='owner_action' AND method='owner_statement' AND polarity='asserts' AND origin='live' AND source_root IS NOT NULL)
  THEN 'identity_evidence_restricted'
 ELSE NULL END`;
const ELIGIBLE_EXISTS="EXISTS (SELECT 1 FROM live WHERE polarity='asserts' AND origin='live' AND source_root IS NOT NULL AND method IN ('page_check','owner_statement'))";

export function claimLedgerReasonSql(){
 return REDUCTION+`SELECT ${REASON_CASE} AS reason`;
}

// AIR-807: the SAME reduction answers one more boolean for the unified admission: an ELIGIBLE in-force positive proof of the pair (a live assert with a known root by page_check or owner_statement, in force after every withdrawal chain is settled). It is the
// completion fact the commit asserts and the planner reads; there is no second eligibility reader. Absence of a veto is never proof; a withdrawn proof, even one whose withdrawal is itself withdrawn, is judged here exactly as the veto judges it.
export function claimLedgerEligibleProofSql(){
 return '('+REDUCTION+`SELECT ${ELIGIBLE_EXISTS} AS hit)`;
}
export function claimLedgerEligibleProofGuard(lid,tmdb){
 const sql=claimLedgerEligibleProofSql();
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
export function claimLedgerDecisionSql(){
 return REDUCTION+`SELECT ${REASON_CASE} AS reason, ${ELIGIBLE_EXISTS} AS eligible`;
}
export async function readClaimLedgerDecision(db,{lid,tmdb}={}){
 if(!db)throw failed('film_person_unavailable');
 const sql=claimLedgerDecisionSql();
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

function owner(row){return row.route==='owner_action'&&row.method==='owner_statement';}

// The same closure as claimLedgerReasonSql, on rows of this one proposition. A cycle is unresolved.
export function classifyClaimLedger(rows){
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
 if([...out.keys()].some(cyclic))return verdictOf('identity_evidence_unresolved');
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
 const eligible=ownerAsserts.some(row=>row.origin==='live'&&row.source_root);
 if(ownerAsserts.length&&ownerRefutes)return verdictOf('identity_evidence_unresolved');
 const contradiction=live.some(row=>row.polarity==='refutes'&&row.method==='page_check'&&!owner(row));
 if(ownerRefutes||(contradiction&&!eligible))return verdictOf('identity_evidence_refuted');
 const restricts=live.some(row=>row.polarity==='restricts');
 const lift=live.some(row=>row.polarity==='asserts'&&row.method==='page_check'&&row.origin==='live'&&row.source_root);
 if(restricts&&!lift&&!eligible)return verdictOf('identity_evidence_restricted');
 return null;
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
