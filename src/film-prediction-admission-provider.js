// AIR-896 (X1): concrete composition of the P5 `admission` provider and of the nullable admission clock (ADR 0245 decisions 3 and 4). It is a pure SQL builder; `src/film-prediction-runtime.js` composes it into the selection planner.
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
// merge survivor never inherits a loser's time. Unknown age never changes `eligible`. The composed `admission` relation carries this nullable `admitted_ms` so the planner can age missing work from it.
import {notRemoved} from './film-removal-sql.js';
import {unreleasedSql} from './film-release-sql.js';
import {TMDB_GENRES} from './catalog-enrichment-plan.js';
const CLEAR_CLASSES=new Set(['clear','ambiguous','unclassified']);
const EXCLUDED_CLASSES=['documentary','concert'];
const ROUTE=/^[a-z][a-z0-9_]{0,63}$/;
const STRUCTURAL=`EXISTS (SELECT 1 FROM film_external_id t WHERE t.film_id=f.id AND t.scheme='tmdb' AND t.trusted=1 AND t.conflicting=0)
 AND NOT EXISTS (SELECT 1 FROM film_external_id c WHERE c.film_id=f.id AND c.conflicting=1)
 AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)
 AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision d WHERE d.film_id=f.id AND d.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=d.seq))
 AND ${notRemoved('f.id')}`;
export const structuralEligibleSql=STRUCTURAL;

// `discovered_ms` is the caller's order expression over `film` (the AIR-942 DISCOVERY_ORDER_EXPR); this module does not own it.
export function admissionClockSql({discriminators=[]}={}){
 for(const d of discriminators)if(!d||!ROUTE.test(d.route||'')||typeof d.sql!=='string'||!d.sql.trim())throw new Error('admission_clock_discriminator_shape');
 if(!discriminators.length)return {sql:'SELECT f.id AS film_id, NULL AS admitted_ms FROM film f',binds:[]};
 const proof=discriminators.map(d=>`(${d.sql})`).join(' OR ');
 return {sql:`SELECT f.id AS film_id, (SELECT CASE WHEN ${proof} THEN CAST(ROUND((julianday(w.settled_at)-2440587.5)*86400000) AS INTEGER) END FROM canonical_write_receipt w WHERE w.target_kind='film' AND w.target_id=f.id AND w.operation='film_admission' AND w.state='applied' ORDER BY w.applied_revision, w.request_id LIMIT 1) AS admitted_ms FROM film f`,binds:[]};
}

export function admissionProvider({orderExpr,policy=null,modelInputReady='1',inputAvailableMs='NULL',discriminators=[],releaseToday=null}={}){
 if(typeof orderExpr!=='string'||!orderExpr.trim())throw new Error('admission_order_expression_required');
 if(policy!==null&&(!policy||typeof policy.sql!=='string'))throw new Error('admission_policy_relation_shape');
 const clock=admissionClockSql({discriminators});
 // a LEFT JOIN (not a nested scalar subquery) keeps the statement shallow: SQLite's parser stack is small and the planner nests this relation again.
 // Every mention of the policy class is a copy of the whole policy expression once SQLite flattens the join (AIR-891), so each column names it once: `CASE x WHEN` evaluates x once.
 const of=(excluded,clear,unknown)=>`CASE p.policy_class ${EXCLUDED_CLASSES.map(c=>`WHEN '${c}' THEN ${excluded}`).join(' ')} ${[...CLEAR_CLASSES].map(c=>`WHEN '${c}' THEN ${clear}`).join(' ')} ELSE ${unknown} END`;
 const verdict=policy?of(0,1,'NULL'):'NULL',undecided=policy?of(0,0,1):'1';
 // with no discriminator the clock is NULL for every Film: no join, and no read for it
 const timed=discriminators.length>0;
 // A Film that is not released yet is not eligible until its release day; `releaseToday` null: the release facts are not installed.
 const eligible=releaseToday===null?STRUCTURAL:`${STRUCTURAL} AND NOT (${unreleasedSql('f.id',releaseToday)})`;
 const sql=`SELECT f.id AS film_id, ${orderExpr} AS discovered_ms,
  CASE WHEN NOT (${eligible}) THEN 0 ELSE ${verdict} END AS eligible,
  CASE WHEN (${eligible}) THEN ${undecided} ELSE 0 END AS eligibility_unknown,
  ${modelInputReady} AS model_input_ready, ${inputAvailableMs} AS input_available_ms, ${timed?'clk.admitted_ms':'NULL'} AS admitted_ms FROM film f${policy?` LEFT JOIN (${policy.sql}) p ON p.film_id=f.id`:''}${timed?` LEFT JOIN (${clock.sql}) clk ON clk.film_id=f.id`:''}`;
 // the census walks `keys` to cut its ranges (AIR-1295)
 return {sql,binds:[...(policy?.binds||[]),...(timed?clock.binds:[])],keys:{sql:'SELECT id AS film_id FROM film',binds:[]},noInputClock:inputAvailableMs==='NULL'};
}

// POLICY FROM CANONICAL METADATA, exact where the code is decidable in SQL, typed unknown elsewhere (never imitated). Inputs, all stored: `film_metadata.genres_json` (genre NAME strings) and `synopsis`, the presented title (best
// `film_dimension` localization, as the catalog reader selects it), `film.original_title` and `film_alias`. No EPG input (the code's EPG category stays empty here).
//  1. GENRES decide first, exactly, when every name is a closed canonical TMDB name (EXACT spelling, `TMDB_GENRES`): a listed Documentary is `documentary`; a listed feature genre (not Documentary, Music, TV Movie) is `clear`.
//  2. TEXT decides the rest (Music or TV Movie alone, or an empty list), by the code's performance phrases over the normalized title/original/alias text and synopsis. SQLite cannot NFKC-fold or fold Unicode case, so:
//     - a phrase found in the RAW lower-cased text is a sufficient proof (normalization only adds matches), so `concert` is decided for any text;
//     - NO phrase is decided only when the text is ASCII (and tab/newline), where the code's normalization is reproduced exactly (lower case, every non-alphanumeric ASCII run to one space, trim);
//     - any other text that did not match is UNKNOWN. A phrase spanning two stored fields is judged on the fields joined by one space, as the code joins them; the alias order is the stored order (kind, value).
//  A spelling outside the vocabulary, a non-array, invalid JSON or missing metadata is UNKNOWN.
const PERFORMANCE_PHRASES=Object.freeze(['live at','live in','live from','in concert','concert film','concert recording','filmed live','live performance','recorded live','performing live','запись концерта','запись выступления','живой концерт']);
const OVERVIEW_PHRASES=Object.freeze(PERFORMANCE_PHRASES.filter(phrase=>phrase!=='live in'));
export const POLICY_PHRASES=Object.freeze({performance:PERFORMANCE_PHRASES,overview:OVERVIEW_PHRASES});
const NON_FEATURE_IDS=new Set([99,10402,10770]);
const QUOTE=String.fromCharCode(39);
const quote=text=>QUOTE+text.split(QUOTE).join(QUOTE+QUOTE)+QUOTE;
const quoted=names=>names.map(quote).join(',');
const namesOf=predicate=>Object.entries(TMDB_GENRES).filter(([id])=>predicate(Number(id))).flatMap(([,pair])=>pair);
// TMDB ru-RU also names genre 10770 'телевизионный фильм' (`TV_MOVIE_GENRE_NAMES` of the code); the display dictionary does not carry that spelling.
const TV_ALIASES=['телевизионный фильм'];
const ALL_NAMES=[...namesOf(()=>true),...TV_ALIASES],DOC_NAMES=namesOf(id=>id===99),FEATURE_NAMES=namesOf(id=>!NON_FEATURE_IDS.has(id)),MUSIC_NAMES=namesOf(id=>id===10402),TV_NAMES=[...namesOf(id=>id===10770),...TV_ALIASES];
// The text is decided only over letters, digits, whitespace and this small punctuation set (the code turns each run of the others into one space); any other character, ASCII or not, makes a negative answer UNKNOWN.
const PUNCT=[':',',','.','!','?','"',QUOTE,'-'];
const charOf=ch=>ch==='?'?'char(63)':quote(ch);
const replaceChain=(x,chars)=>{let e=x;for(const ch of chars)e='replace('+e+','+charOf(ch)+",' ')";return e;};
const WS=[String.fromCharCode(9),String.fromCharCode(10),String.fromCharCode(13)];
const wsChain=x=>{let e=x;for(const code of [9,10,13])e='replace('+e+',char('+code+"),' ')";return e;};
const collapse=x=>{let e=x;for(let n=0;n<5;n++)e='replace('+e+",'  ',' ')";return 'trim('+e+')';};
// a run of spaces longer than the collapse reaches is not decided either (`tn`/`sn` still hold a double space)
const ASCII_OK=x=>'('+x+" NOT GLOB '*[^A-Za-z0-9 '||char(9)||char(10)||char(13)||':,.!'||char(63)||'\"'||"+quote(QUOTE+'-')+"||']*')";
const hit=(padded,phrases)=>'('+phrases.map(phrase=>'instr('+padded+','+quote(' '+phrase+' ')+')>0').join(' OR ')+')';
export function canonicalPolicyRelation(){
 const inList=names=>'EXISTS (SELECT 1 FROM json_each(a.genres_json) j WHERE j.value IN ('+quoted(names)+'))';
 const strong=(text,phrases)=>'('+hit("' '||"+text+"||' '",phrases)+' OR instr('+text+",'концертн')>0)";
 const P=PERFORMANCE_PHRASES,O=OVERVIEW_PHRASES;
 const rawT=strong('lt',P),rawS=strong('ls',O),nrmT=strong('tn',P),nrmS=strong('sn',O);
 const AT="(at0 AND instr(tn,'  ')=0)",ASY="(asy0 AND instr(sn,'  ')=0)";
 const sureT='('+rawT+' OR ('+AT+' AND '+nrmT+'))',sureS='('+rawS+' OR ('+ASY+' AND '+nrmS+'))';
 const music="CASE WHEN "+sureT+" OR "+sureS+" THEN 'concert' WHEN "+AT+" AND "+ASY+" THEN 'clear' END";
 const proven="CASE WHEN "+sureT+" AND "+sureS+" THEN 'concert' WHEN ("+AT+" AND NOT "+nrmT+") OR ("+ASY+" AND NOT "+nrmS+") THEN 'clear' END";
 // Planner cost: the relation is one table (`film_metadata`) with a CASE, so SQLite seeks it by film id and never materializes it for a page. The title and synopsis work runs only in the two branches that need text,
 // as a correlated scalar subquery whose levels carry `LIMIT -1 OFFSET 0`: without that barrier SQLite flattens them and copies every replace chain into every reference (AIR-891: "out of memory" / millions of rows).
 // `at` / `asy` (the text is ASCII and no run of spaces is left) are written into the decision, not a level of their own: SQLite's parser stack is small and the planner nests this relation again.
 const text=decision=>"(SELECT "+decision+" FROM (\n"
  +"   SELECT "+ASCII_OK('ttl')+" AS at0, "+ASCII_OK('syn')+" AS asy0, lower(ttl) AS lt, lower(syn) AS ls, "+collapse(wsChain('t1'))+" AS tn, "+collapse(wsChain('s1'))+" AS sn FROM (\n"
  +"    SELECT ttl, syn, "+replaceChain('lower(ttl)',PUNCT)+" AS t1, "+replaceChain('lower(syn)',PUNCT)+" AS s1 FROM (\n"
  +"    SELECT COALESCE(a.synopsis,'') AS syn,\n"
  +"     COALESCE((SELECT d.value FROM film_dimension d WHERE d.film_id=a.film_id AND d.dimension='localization' AND d.status IN ('provisional','reviewed') AND d.value IS NOT NULL AND d.value<>'' ORDER BY CASE d.status WHEN 'reviewed' THEN 0 ELSE 1 END LIMIT 1),'')\n"
  +"     ||' '||COALESCE(f.original_title,'')\n"
  +"     ||' '||COALESCE((SELECT group_concat(x.value,' ') FROM film_alias x INDEXED BY sqlite_autoindex_film_alias_1 WHERE x.film_id=a.film_id),'') AS ttl FROM film f WHERE f.id=a.film_id\n"
  +"    LIMIT -1 OFFSET 0) a0 LIMIT -1 OFFSET 0) b))";
 const sql="SELECT a.film_id AS film_id, CASE\n"
  +"  WHEN NOT json_valid(a.genres_json) OR json_type(a.genres_json)<>'array' THEN NULL\n"
  +"  WHEN EXISTS (SELECT 1 FROM json_each(a.genres_json) j WHERE j.type<>'text' OR j.value NOT IN ("+quoted(ALL_NAMES)+")) THEN NULL\n"
  +"  WHEN "+inList(DOC_NAMES)+" THEN 'documentary'\n"
  +"  WHEN "+inList(FEATURE_NAMES)+" THEN 'clear'\n"
  +"  WHEN "+inList(MUSIC_NAMES)+" THEN "+text(music)+"\n"
  +"  WHEN "+inList(TV_NAMES)+" OR json_array_length(a.genres_json)=0 THEN "+text(proven)+"\n"
  +"  END AS policy_class FROM film_metadata a";
 return {sql,binds:[]};
}

// AIR-1298: the SAME admission relation for ONE Film, for the owner's card. Both predicates are written where each table is read (`film` and the policy's `film_metadata`), so the cost does not depend on SQLite pushing a
// restriction into a subquery and does not grow with the catalogue. Binds: filmId, filmId.
export function admissionByFilmSql({releaseToday=null}={}){
 const policy=canonicalPolicyRelation();
 return admissionProvider({orderExpr:'0',policy:{sql:policy.sql+' WHERE a.film_id=?',binds:[]},releaseToday}).sql+' WHERE f.id=?';
}
