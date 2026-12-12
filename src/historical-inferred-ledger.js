// ADR 0255 (Accepted, option A), card H1 (AIR-930): the DORMANT ledger reads of the historical rule `historical_inferred_v1` that the shared reduction does not give: the rows that name the SAME Letterboxd code with another movie or the SAME movie with another
// export code (predicates 4 and 5), and the accepted-inference rows of a pair. Nothing in the Worker imports this module; it is the ledger-side companion of `src/historical-inferred-claim.js`. The reduction itself (acceptedHistorical, identityAccepted,
// candidate state) stays in `src/claim-ledger-veto.js`, written once.
import {failed,many,one} from './film-person-authority.js';
import {HISTORICAL_INFERRED_RULE,readHistoricalPairState} from './claim-ledger-veto.js';

// ADR 0255 predicates 4 and 5 (competing export codes, contradicting evidence): the rows of this ledger that name `A` with another movie or `n` with another export code, through the existing `subject` and `object` indexes, bounded. Read-only.
// -> {competingCodes:[{lid, polarity}], otherMovies:[{tmdb, polarity}], truncated}. It is deliberately conservative: it does not settle withdrawal chains (any such row is a reason for an owner look, never a guess).
const COMPETITION_CAP=50;
export async function readHistoricalCompetition(db,{lid,tmdb}={}){
 if(!db)throw failed('film_person_unavailable');
 let codes,movies;
 try{
  codes=await many(db,"SELECT subject_value AS lid,polarity FROM film_identity_evidence WHERE object_kind='tmdb_movie' AND object_value=? AND subject_kind='letterboxd_lid' AND relation='same_work' AND subject_value<>? ORDER BY seq LIMIT "+(COMPETITION_CAP+1),[String(tmdb),String(lid)]);
  movies=await many(db,"SELECT object_value AS tmdb,polarity FROM film_identity_evidence WHERE subject_kind='letterboxd_lid' AND subject_value=? AND relation='same_work' AND object_kind='tmdb_movie' AND object_value<>? ORDER BY seq LIMIT "+(COMPETITION_CAP+1),[String(lid),String(tmdb)]);
 }catch(error){throw failed('film_person_unavailable',error);}
 const truncated=codes.length>COMPETITION_CAP||movies.length>COMPETITION_CAP;
 return Object.freeze({competingCodes:codes.slice(0,COMPETITION_CAP).map(r=>({lid:String(r.lid),polarity:String(r.polarity)})),otherMovies:movies.slice(0,COMPETITION_CAP).map(r=>({tmdb:String(r.tmdb),polarity:String(r.polarity)})),truncated});
}
// The in-force accepted-inference row of the pair and its Film, for the correction's exact pin: -> {evidenceKey, filmId, sourceRoot, sourceRef} | null. One indexed read, then the one reduction decides whether it is in force.
export async function readLiveAcceptedInference(db,{lid,tmdb}={}){
 if(!db)throw failed('film_person_unavailable');
 const state=await readHistoricalPairState(db,{lid,tmdb});
 if(!state.acceptedHistorical)return null;
 let rows;
 try{rows=await many(db,`SELECT evidence_key,film_id,source_root,source_ref FROM film_identity_evidence WHERE subject_kind='letterboxd_lid' AND subject_value=? AND relation='same_work' AND object_kind='tmdb_movie' AND object_value=? AND source_scope=? AND route='letterboxd_export_import' AND method='title_year' AND polarity='asserts' ORDER BY seq`,[String(lid),String(tmdb),HISTORICAL_INFERRED_RULE]);}
 catch(error){throw failed('film_person_unavailable',error);}
 // acceptedHistorical means exactly ONE of these rows is in force; the others (if any) are withdrawn. The retired ones are listed by `retired` so a caller never mistakes them for the live one.
 return Object.freeze({rows:rows.map(r=>({evidenceKey:String(r.evidence_key),filmId:r.film_id==null?null:String(r.film_id),sourceRoot:String(r.source_root),sourceRef:r.source_ref==null?null:String(r.source_ref)}))});
}


// The write-time form of the same two reads (ADR 0255 decision 3: the NEGATIVE current-identity predicates are asserted BEFORE the inserts): no ledger row names `A` with another movie or `n` with another export code. One boolean, 4 binds.
export function historicalCompetitionGuard(lid,tmdb){
 return {
  sql:"NOT EXISTS (SELECT 1 FROM film_identity_evidence WHERE object_kind='tmdb_movie' AND object_value=? AND subject_kind='letterboxd_lid' AND relation='same_work' AND subject_value<>?) AND NOT EXISTS (SELECT 1 FROM film_identity_evidence WHERE subject_kind='letterboxd_lid' AND subject_value=? AND relation='same_work' AND object_kind='tmdb_movie' AND object_value<>?)",
  params:[String(tmdb),String(lid),String(lid),String(tmdb)],
 };
}

// The ledger row of ONE evidence key as the historical writer needs it (the table is named only in ledger modules, ADR 0213 decision 8). null when absent.
export async function readEvidenceRow(db,key){
 const row=await one(db,'SELECT film_id,subject_value,object_value,source_scope,polarity,route,method,request_id FROM film_identity_evidence WHERE evidence_key=?',[String(key)]);
 return row?{filmId:row.film_id,subject:row.subject_value,object:row.object_value,scope:row.source_scope,polarity:row.polarity,route:row.route,method:row.method,requestId:row.request_id}:null;
}
// The guard (positive) that the accepted-inference row of `key` is still stored for `filmId` under the rule scope. 3 binds.
export function acceptedRowStoredGuard(key,filmId,scope){
 return {sql:'EXISTS (SELECT 1 FROM film_identity_evidence WHERE evidence_key=? AND film_id=? AND source_scope=?)',params:[key,filmId,scope]};
}

// The exact scoped withdrawal of ONE accepted-inference key (not "any retired row"): {evidenceKey} or null. Read only.
export async function readWithdrawalOf(db,acceptedKey){
 const row=await one(db,"SELECT evidence_key FROM film_identity_evidence WHERE scope_evidence_key=? AND polarity='refutes' AND route='owner_action' AND method='owner_statement' AND source_scope=? LIMIT 1",[String(acceptedKey),HISTORICAL_INFERRED_RULE]);
 return row?{evidenceKey:row.evidence_key}:null;
}
// A document witness as ONE simple (non-recursive) guard condition: the owned Ratings document still has exactly the parts and etag the plan read. `fence` is {key, parts, etag} of `observeOwned`.
export function documentWitnessGuard(fence){
 return {sql:'(SELECT COUNT(*) FROM ratings_document WHERE key=? AND etag=?)=? AND (SELECT COUNT(*) FROM ratings_document WHERE key=?)=?',params:[fence.key,fence.etag,fence.parts,fence.key,fence.parts]};
}

// The bounded CURRENT WITNESS of the recomputed uniqueness (review P1.1a/P1.2b): the TITLE-side facts of the Films that hold that stored year - their count and three order-independent checksums of the original titles (length, first and last code point).
// A Film that arrives in that year, or a title that changes, after the candidate answer was read moves it. A Film REVISION does not: applying a historical claim bumps its own Film's revision, and that must not invalidate the other approved items.
// The candidate index must return the witness it was read under; the planner re-reads it and the batch asserts it.
const WITNESS_FROM="FROM film f JOIN film_metadata m ON m.film_id=f.id WHERE m.year=?";
export async function readYearWitness(db,year){
 const row=await one(db,"SELECT COUNT(*) AS n,COALESCE(SUM(length(f.original_title)),0) AS len,COALESCE(SUM(unicode(substr(f.original_title,1,1))),0) AS first,COALESCE(SUM(unicode(substr(f.original_title,-1,1))),0) AS last "+WITNESS_FROM,[year]);
 return {count:Number(row?.n??0),lengthSum:Number(row?.len??0),firstSum:Number(row?.first??0),lastSum:Number(row?.last??0)};
}
export function yearWitnessGuard(year,w){
 return {sql:"(SELECT COUNT(*) "+WITNESS_FROM+")=? AND (SELECT COALESCE(SUM(length(f.original_title)),0) "+WITNESS_FROM+")=? AND (SELECT COALESCE(SUM(unicode(substr(f.original_title,1,1))),0) "+WITNESS_FROM+")=? AND (SELECT COALESCE(SUM(unicode(substr(f.original_title,-1,1))),0) "+WITNESS_FROM+")=?",
  params:[year,w.count,year,w.lengthSum,year,w.firstSum,year,w.lastSum]};
}
export const witnessKey=w=>[w.count,w.lengthSum,w.firstSum,w.lastSum].join(':');
