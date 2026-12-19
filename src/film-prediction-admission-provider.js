// AIR-896 (X1): concrete, DORMANT composition of the P5 `admission` provider and of the nullable admission clock (ADR 0245 decisions 3 and 4). No Worker file imports it; it is a pure SQL builder.
// It reads only: indexed point reads of the owning domains, by canonical Film id. It decides no rule and adds no table, column, queue or migration.
//
// ELIGIBILITY. The structural part is exact in SQL over existing owner facts: an admitted Film (a `film` row) with a trusted, non-conflicting TMDB claim (the lid-only exclusion is "no trusted TMDB claim", ADR 0217 / 0241),
// no conflicting claim of any scheme, not a redirect source, not retired by an unrestored TMDB retirement decision. The CONTENT POLICY (documentary / concert, ADR 0154, `policyExcludedPresentedFilm`) is NOT imitated in SQL:
// it normalizes with NFKC, Unicode case folding and punctuation folding, which SQLite cannot do. It is read from a `policy` relation owned by Film Metadata/Enrichment, `{sql}` returning `film_id, policy_class`
// (`documentary` | `concert` exclude; `clear`, `ambiguous`, `unclassified` do not become a ban). With no such relation the policy is UNKNOWN for every Film and `eligible` is NULL (typed unknown eligibility, `eligibility_unknown=1`),
// never 1 and never a known exclusion. A Film absent from a given relation is unknown too. `model_input_ready` and `input_available_ms` are X2 and are labelled constants here (the caller passes them).
//
// ADMISSION CLOCK. A time is returned only when a ROUTE discriminator proves that the Film's first settled `film_admission` receipt is its creation. The combination film_admission / applied / revision 0 to 1 is NOT a proof
// (an attach to an unrevisioned Film looks the same), so with no discriminator the clock is NULL (unknown) for every Film. A discriminator is `{route, sql}`: a predicate over the receipt `w` and the Film `f` that is true only with
// a durable fact. One receipt is read per Film (the earliest applied revision, then request id): a later settlement or a second receipt of the same pair is never the creation, and only the Film's own receipts are read, so a
// merge survivor never inherits a loser's time. Unknown age never changes `eligible`.
import {TMDB_GENRES} from './catalog-enrichment-plan.js';
const CLEAR_CLASSES=new Set(['clear','ambiguous','unclassified']);
const EXCLUDED_CLASSES=['documentary','concert'];
const ROUTE=/^[a-z][a-z0-9_]{0,63}$/;
const STRUCTURAL=`EXISTS (SELECT 1 FROM film_external_id t WHERE t.film_id=f.id AND t.scheme='tmdb' AND t.trusted=1 AND t.conflicting=0)
 AND NOT EXISTS (SELECT 1 FROM film_external_id c WHERE c.film_id=f.id AND c.conflicting=1)
 AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)
 AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision d WHERE d.film_id=f.id AND d.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=d.seq))`;
export const structuralEligibleSql=STRUCTURAL;

// `discovered_ms` is the caller's order expression over `film` (the AIR-942 DISCOVERY_ORDER_EXPR); this module does not own it.
export function admissionClockSql({discriminators=[]}={}){
 for(const d of discriminators)if(!d||!ROUTE.test(d.route||'')||typeof d.sql!=='string'||!d.sql.trim())throw new Error('admission_clock_discriminator_shape');
 if(!discriminators.length)return {sql:'SELECT f.id AS film_id, NULL AS admitted_ms FROM film f',binds:[]};
 const proof=discriminators.map(d=>`(${d.sql})`).join(' OR ');
 return {sql:`SELECT f.id AS film_id, (SELECT CASE WHEN ${proof} THEN CAST(ROUND((julianday(w.settled_at)-2440587.5)*86400000) AS INTEGER) END FROM canonical_write_receipt w WHERE w.target_kind='film' AND w.target_id=f.id AND w.operation='film_admission' AND w.state='applied' ORDER BY w.applied_revision, w.request_id LIMIT 1) AS admitted_ms FROM film f`,binds:[]};
}

export function admissionProvider({orderExpr,policy=null,modelInputReady='1',inputAvailableMs='NULL'}={}){
 if(typeof orderExpr!=='string'||!orderExpr.trim())throw new Error('admission_order_expression_required');
 if(policy!==null&&(!policy||typeof policy.sql!=='string'))throw new Error('admission_policy_relation_shape');
 const ex=EXCLUDED_CLASSES.map(c=>`'${c}'`).join(',');
 const known=[...CLEAR_CLASSES].map(c=>`'${c}'`).join(',');
 const verdict=policy
  ?`(SELECT CASE WHEN p.policy_class IN (${ex}) THEN 0 WHEN p.policy_class IN (${known}) THEN 1 END FROM (${policy.sql}) p WHERE p.film_id=f.id)`
  :'NULL';
 const sql=`SELECT f.id AS film_id, ${orderExpr} AS discovered_ms,
  CASE WHEN NOT (${STRUCTURAL}) THEN 0 ELSE ${verdict} END AS eligible,
  CASE WHEN (${STRUCTURAL}) AND ${verdict} IS NULL THEN 1 ELSE 0 END AS eligibility_unknown,
  ${modelInputReady} AS model_input_ready, ${inputAvailableMs} AS input_available_ms FROM film f`;
 return {sql,binds:[...(policy?.binds||[])]};
}

// POLICY FROM CANONICAL METADATA, exact where the code is decidable in SQL, typed unknown elsewhere (never imitated). `film_metadata.genres_json` is an array of genre NAME strings. The code takes the documentary class from a listed
// documentary genre FIRST and a feature genre (any listed genre that is not Documentary, Music or TV Movie) as "not excluded" BEFORE any text is read, so those two outcomes are decidable from the genre names alone, provided that
// every name is one of the closed canonical TMDB names (English or Russian, EXACT spelling, `TMDB_GENRES`): a name outside that vocabulary would need the code's NFKC / case / punctuation normalization, which SQLite cannot do,
// so the Film is UNKNOWN. A Film whose genres are only Music, TV Movie or empty is decided by performance phrases over the title, aliases and synopsis (normalized text), which is not representable, so it is UNKNOWN too:
// an actual concert is never reported clear. Missing metadata, invalid JSON or a non-array are UNKNOWN.
const NON_FEATURE_IDS=new Set([99,10402,10770]);
const quoted=names=>names.map(name=>"'"+name.replace(/'/g,"''")+"'").join(',');
const namesOf=predicate=>Object.entries(TMDB_GENRES).filter(([id])=>predicate(Number(id))).flatMap(([,pair])=>pair);
const ALL_NAMES=namesOf(()=>true),DOC_NAMES=namesOf(id=>id===99),FEATURE_NAMES=namesOf(id=>!NON_FEATURE_IDS.has(id));
export function canonicalPolicyRelation(){
 const g=`json_each(m.genres_json) j`;
 return {sql:`SELECT m.film_id AS film_id, CASE
  WHEN NOT json_valid(m.genres_json) OR json_type(m.genres_json)<>'array' THEN NULL
  WHEN EXISTS (SELECT 1 FROM ${g} WHERE j.type<>'text' OR j.value NOT IN (${quoted(ALL_NAMES)})) THEN NULL
  WHEN EXISTS (SELECT 1 FROM ${g} WHERE j.value IN (${quoted(DOC_NAMES)})) THEN 'documentary'
  WHEN EXISTS (SELECT 1 FROM ${g} WHERE j.value IN (${quoted(FEATURE_NAMES)})) THEN 'clear'
  ELSE NULL END AS policy_class FROM film_metadata m`,binds:[]};
}
