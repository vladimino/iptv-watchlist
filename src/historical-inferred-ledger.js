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

// The EXACT CURRENT WITNESS of the recomputed uniqueness (review P1.2c): the read-set the candidate answer is a function of - every Film that holds that stored year together with its trusted TMDB ownership and its original title, in one canonical order as self-delimiting (length-prefixed) fields, so no title can imitate a separator. Nothing else is in it: a Film
// REVISION, an unrelated LID write or any other column leaves it unchanged (applying a historical claim bumps its own Film's revision and must not invalidate the other approved items), while an arriving Film, a renamed title (whatever its length or code points) and a moved trusted TMDB
// ownership change it. The commit-time guard compares the same canonical text for equality, so the in-batch uniqueness assertion is exact, not a checksum. It is a bounded text: a year with more than YEAR_WITNESS_CAP trusted Films is not provable and fails closed.
// The candidate index must return the witness it was read under; the planner re-reads it and the batch asserts it.
export const YEAR_WITNESS_CAP=3000;
const sha256Hex=async text=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(b=>b.toString(16).padStart(2,'0')).join('');
const ROWS="SELECT length(f.id)||':'||f.id||length(e.value)||':'||e.value||length(COALESCE(f.original_title,''))||':'||COALESCE(f.original_title,'') AS x FROM film f JOIN film_metadata m ON m.film_id=f.id JOIN film_external_id e ON e.film_id=f.id AND e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 WHERE m.year=? ORDER BY f.id,e.value";
const TEXT="COALESCE((SELECT group_concat(x,'') FROM ("+ROWS+")),'')";
export async function readYearWitness(db,year){
 const row=await one(db,"SELECT (SELECT COUNT(*) FROM ("+ROWS+")) AS n,"+TEXT+" AS text",[year,year]);
 const count=Number(row?.n??0);
 if(count>YEAR_WITNESS_CAP)return {count,text:null,key:null,tooLarge:true};
 const text=String(row?.text??'');
 return {count,text,key:await sha256Hex(JSON.stringify({v:2,year,text}))};
}
export function yearWitnessGuard(year,w){
 return {sql:TEXT+"=?",params:[year,w.text]};
}
export const witnessKey=w=>w.key;
