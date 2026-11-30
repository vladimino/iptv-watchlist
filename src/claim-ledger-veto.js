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

// One indexed reduction. The recursive walk is the withdrawal closure of this proposition; UNION stops on a repeated pair, so a cycle terminates and is then unresolved rather than a pass.
export function claimLedgerReasonSql(){
 return `WITH RECURSIVE
base AS (
 SELECT evidence_key,polarity,route,method,source_root,scope_evidence_key,origin
 FROM film_identity_evidence
 WHERE ${PROPOSITION}
 AND NOT EXISTS (SELECT 1 FROM film_identity_evidence sup WHERE sup.supersedes_key=film_identity_evidence.evidence_key)
),
edge AS (
 SELECT evidence_key AS src, scope_evidence_key AS dst FROM base
 WHERE polarity='refutes' AND scope_evidence_key IS NOT NULL
),
reach(src,dst) AS (
 SELECT src,dst FROM edge
 UNION
 SELECT reach.src, edge.dst FROM reach JOIN edge ON edge.src=reach.dst
),
withdrawn(key) AS (
 SELECT edge.dst AS key FROM edge
 WHERE NOT EXISTS (SELECT 1 FROM edge back WHERE back.dst=edge.src)
 UNION
 SELECT edge.dst FROM edge JOIN withdrawn ON withdrawn.key=edge.src
),
live AS (
 SELECT * FROM base
 WHERE scope_evidence_key IS NULL AND evidence_key NOT IN (SELECT key FROM withdrawn)
)
SELECT CASE
 WHEN EXISTS (SELECT 1 FROM reach WHERE src=dst) THEN 'identity_evidence_unresolved'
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
 const incoming=new Set(edges.map(([,dst])=>dst));
 const withdrawn=new Set();
 const queue=edges.filter(([src])=>!incoming.has(src)).map(([,dst])=>dst);
 while(queue.length){
  const key=queue.shift();
  if(withdrawn.has(key))continue;
  withdrawn.add(key);
  for(const next of out.get(key)||[])queue.push(next);
 }
 const live=base.filter(row=>row.scope_evidence_key==null&&!withdrawn.has(row.evidence_key));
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
 let reason;
 try{
  reason=await one(db,claimLedgerReasonSql(),[lid,tmdb]);
 }catch(error){
  throw failed('film_person_unavailable',error);
 }
 return verdictOf(reason??null);
}
