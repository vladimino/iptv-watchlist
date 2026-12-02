// AIR-624 (ADR 0184 amendment, Accepted, option B). The additional veto for one proposition:
// same_work(letterboxd_lid, tmdb_movie), stored in canonical order.
// Not called by the claim planner and not bundled. A later activation has to wire this same reduction;
// this file does not change live claim behaviour.
// Ratings marks stay the positive proof. Absence of a row is not a refusal.
// Any in-force owner assert, including a reconstructed or null-root one, disagrees with an in-force owner
// proposition-level refutes: unresolved. Only an eligible owner assert (live, known root) outranks a
// verified contradiction or lifts restricts. A withdrawal chain has no depth cap. A cycle is unresolved.
import {failed,one} from './film-person-authority.js';

const PROPOSITION="relation='same_work' AND subject_kind='letterboxd_lid' AND subject_value=? AND object_kind='tmdb_movie' AND object_value=?";

// One indexed reduction of this proposition. A scoped refutes withdraws its target only while that row is itself in force.
// The ledger is append-only and `seq` is its causal order. For this proposition (always Film-bound) the schema only accepts a scoped
// refutes whose target already exists (0041, 0042 `film_identity_evidence_scope_target`), so a withdrawal always has a higher `seq` than
// its target. The walk therefore visits the rows of the proposition from the newest to the oldest, ONE step per row: a row is in force
// when no row that names it as its scope is already in force; the in-force keys grow as a string, so a step is one index seek on
// `film_identity_evidence_scope_ref` (the withdrawals of that row) plus a substring test. That makes an even chain restore the
// target, an odd chain withdraw it, one live withdrawal among several enough, and a superseded row (never in `base`) withdraw nothing.
// Cost: one index range of the proposition plus one step per row and per withdrawal edge, so linear in the rows of the proposition
// with no cap (the measured VM steps of 256 rows are in docs/evidence/film-person/air-624-claim-ledger-veto-cost-2026-12-02.md).
// A withdrawal that does not follow its target (a cycle, or a forward edge a later migration might admit) cannot be resolved by this
// walk and is `identity_evidence_unresolved`, never a guess.
export function claimLedgerReasonSql(){
 return `WITH RECURSIVE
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
settled AS (SELECT keys FROM walk ORDER BY rn DESC LIMIT 1),
live AS (
 SELECT base.* FROM base,settled
 WHERE base.scope_evidence_key IS NULL
 AND instr(settled.keys,'/'||base.evidence_key||'/')>0
)
SELECT CASE
 WHEN NOT EXISTS (SELECT 1 FROM base) THEN NULL
 WHEN EXISTS (
  SELECT 1 FROM ord d
  JOIN film_identity_evidence w ON w.scope_evidence_key=d.evidence_key
  JOIN ord s ON s.evidence_key=w.evidence_key
  WHERE s.rn>d.rn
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
 ELSE NULL END AS reason`;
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

// The same walk as claimLedgerReasonSql, on the rows of this one proposition in causal order (`seq`; the array order when a row has none).
// A withdrawal that does not follow its target (a cycle included) is unresolved.
export function classifyClaimLedger(rows){
 if(!Array.isArray(rows))throw failed('film_person_unavailable');
 const dead=new Set(rows.map(row=>row.supersedes_key).filter(Boolean));
 const base=rows.map((row,index)=>({row,seq:row.seq??index})).filter(({row})=>!dead.has(row.evidence_key)).sort((a,b)=>b.seq-a.seq).map(({row})=>row);
 const position=new Map(base.map((row,index)=>[row.evidence_key,index]));
 const withdrawers=new Map();
 for(const row of rows){
  if(!row.scope_evidence_key)continue;
  if(!withdrawers.has(row.scope_evidence_key))withdrawers.set(row.scope_evidence_key,[]);
  withdrawers.get(row.scope_evidence_key).push(row.evidence_key);
 }
 for(const [target,list] of withdrawers){
  if(!position.has(target))continue;
  if(list.some(key=>position.has(key)&&position.get(key)>position.get(target)))return verdictOf('identity_evidence_unresolved');
 }
 const inForce=new Set();
 for(const row of base){
  if(!(withdrawers.get(row.evidence_key)||[]).some(key=>inForce.has(key)))inForce.add(row.evidence_key);
 }
 const live=base.filter(row=>row.scope_evidence_key==null&&inForce.has(row.evidence_key));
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
