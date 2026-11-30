// AIR-624 (ADR 0184 amendment, Accepted, option B). The claim planner's additional veto.
// One proposition only: same_work(letterboxd_lid, tmdb_movie), stored in canonical order (letterboxd_lid sorts before tmdb_movie).
// A letterboxd_short_code row, a candidate_for row and every other relation are not read. Ratings marks stay the positive proof;
// this module never turns a decision-2 refusal into a pass. Absence of a row is not a refusal.
// The same boolean is the atomic guard inside the claim batch (claimLedgerGuard). A read here is not that guard.
import {failed,many} from './film-person-authority.js';

export const CLAIM_LEDGER_ROW_CAP=40;
const PROPOSITION="relation='same_work' AND subject_kind='letterboxd_lid' AND subject_value=? AND object_kind='tmdb_movie' AND object_value=?";

function sameProp(name,base){
 return name+'.relation='+base+'.relation AND '+name+'.subject_kind='+base+'.subject_kind AND '+name+'.subject_value='+base+'.subject_value AND '+name+'.object_kind IS '+base+'.object_kind AND '+name+'.object_value IS '+base+'.object_value';
}
function notSuperseded(name){
 return 'NOT EXISTS (SELECT 1 FROM film_identity_evidence '+name+'_s WHERE '+name+'_s.supersedes_key='+name+'.evidence_key)';
}
// A scoped refutes withdraws exactly its named key. One further scoped refutes withdraws that withdrawal. seq is never read.
function inForce(alias){
 const inner="EXISTS (SELECT 1 FROM film_identity_evidence z WHERE "+sameProp('z','w')+" AND z.polarity='refutes' AND z.scope_evidence_key=w.evidence_key AND "+notSuperseded('z')+")";
 const withdrawal="EXISTS (SELECT 1 FROM film_identity_evidence w WHERE "+sameProp('w',alias)+" AND w.polarity='refutes' AND w.scope_evidence_key="+alias+".evidence_key AND "+notSuperseded('w')+" AND NOT "+inner+")";
 return notSuperseded(alias)+' AND NOT '+withdrawal;
}

function row(where){
 return "EXISTS (SELECT 1 FROM film_identity_evidence e0 WHERE "+PROPOSITION+" AND "+where+" AND "+inForce('e0')+")";
}

const ELIGIBLE="e0.route='owner_action' AND e0.method='owner_statement' AND e0.polarity='asserts' AND e0.scope_evidence_key IS NULL AND e0.origin='live' AND e0.source_root IS NOT NULL";
const OWNER_REFUTES="e0.route='owner_action' AND e0.method='owner_statement' AND e0.polarity='refutes' AND e0.scope_evidence_key IS NULL";
const PAGE_REFUTES="e0.method='page_check' AND e0.polarity='refutes' AND e0.scope_evidence_key IS NULL AND NOT (e0.route='owner_action' AND e0.method='owner_statement')";
const PAGE_LIFT="e0.method='page_check' AND e0.polarity='asserts' AND e0.scope_evidence_key IS NULL AND e0.origin='live' AND e0.source_root IS NOT NULL";
const RESTRICTS="e0.polarity='restricts' AND e0.scope_evidence_key IS NULL";

// True exactly when classifyClaimLedger would add no refusal. Bind lid, tmdb once per EXISTS (seven).
export function claimLedgerGuard(lid,tmdb){
 const eligible=row(ELIGIBLE);
 const ownerRefutes=row(OWNER_REFUTES);
 const pageRefutes=row(PAGE_REFUTES);
 const pageLift=row(PAGE_LIFT);
 const restricts=row(RESTRICTS);
 const sql='NOT (('+ownerRefutes+' AND '+eligible+') OR (('+ownerRefutes+' OR '+pageRefutes+') AND NOT '+eligible+') OR ('+restricts+' AND NOT '+pageLift+' AND NOT '+eligible+'))';
 const binds=(sql.match(/\?/g)||[]).length;
 if(binds%2!==0)throw failed('film_person_unavailable');
 return {sql,params:Array.from({length:binds/2},()=>[lid,tmdb]).flat()};
}

function superseded(rows){
 return new Set(rows.map(row=>row.supersedes_key).filter(Boolean));
}
function withdrawn(rows,dead,key,depth=0){
 if(!key||depth>4)return false;
 return rows.some(row=>row.polarity==='refutes'&&row.scope_evidence_key===key&&!dead.has(row.evidence_key)&&!withdrawn(rows,dead,row.evidence_key,depth+1));
}
function active(rows){
 const dead=superseded(rows);
 return rows.filter(row=>!dead.has(row.evidence_key)&&!withdrawn(rows,dead,row.evidence_key));
}

// Pure. null means the ledger adds no refusal. Rows are already the one proposition.
export function classifyClaimLedger(rows){
 if(!Array.isArray(rows))throw failed('film_person_unavailable');
 if(rows.length>CLAIM_LEDGER_ROW_CAP)throw failed('film_person_bounded');
 const live=active(rows).filter(row=>row.scope_evidence_key==null);
 const owner=row=>row.route==='owner_action'&&row.method==='owner_statement';
 const ownerAsserts=live.filter(row=>owner(row)&&row.polarity==='asserts');
 const ownerRefutes=live.filter(row=>owner(row)&&row.polarity==='refutes');
 const eligible=ownerAsserts.filter(row=>row.origin==='live'&&row.source_root);
 if(ownerRefutes.length&&eligible.length)return {verdict:'not_proved',reason:'identity_evidence_unresolved'};
 const contradiction=live.some(row=>row.polarity==='refutes'&&row.method==='page_check'&&!owner(row));
 if((ownerRefutes.length||contradiction)&&!eligible.length)return {verdict:'conflict',reason:'identity_evidence_refuted'};
 const restricts=live.some(row=>row.polarity==='restricts');
 const lift=live.some(row=>row.polarity==='asserts'&&row.method==='page_check'&&row.origin==='live'&&row.source_root);
 if(restricts&&!lift&&!eligible.length)return {verdict:'not_proved',reason:'identity_evidence_restricted'};
 return null;
}

const COLUMNS='evidence_key,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,origin';

export async function readClaimLedgerVeto(db,{lid,tmdb}){
 let rows;
 try{
  rows=await many(db,'SELECT '+COLUMNS+' FROM film_identity_evidence WHERE '+PROPOSITION+' LIMIT ?',[lid,tmdb,CLAIM_LEDGER_ROW_CAP+1]);
 }catch(error){
  throw failed('film_person_unavailable',error);
 }
 return classifyClaimLedger(rows);
}
