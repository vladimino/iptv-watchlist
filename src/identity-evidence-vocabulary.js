// AIR-847: the closed vocabulary of the Film identity evidence ledger and the row invariants a READER may rely on, as one small pure module with no imports and no SQL (so it is
// bundle-safe and pulls no writer into a reader's scope). The same lists the ledger's shape triggers of migrations 0041/0042 enforce (polarity, route, method) and the CHECKs of 0041
// (title_year_search only restricts, only an owner statement or a page check refutes, a scoped row is a refutation, no self reference, live provenance, root length 1..300).
// The writer module of the ledger imports and re-exports these lists, so there is ONE vocabulary; the pair-veto test of the typed Film resolver compares them with the trigger
// text of the migrations.
export const POLARITIES=Object.freeze(['asserts','restricts','refutes']);
export const ROUTES=Object.freeze(['epg_programme','discovery_scan','letterboxd_export_import','letterboxd_rated_archive','ratings_diary','watchlist_admission','ratings_alias_bridge','owner_action','unknown']);
export const METHODS=Object.freeze(['title_only','title_year','title_year_search','tmdb_detail_check','page_check','alias_bridge','owner_statement','known_alias']);
export const ORIGINS=Object.freeze(['live','reconstruction']);
// ADR 0255 decision 3: the literal rule id carried as `source_scope` by the ONE accepted-inference evidence row (live `asserts`, route `letterboxd_export_import`, method `title_year`). The rule is a named, versioned, immutable artifact: a changed predicate is `historical_inferred_v2`, never an edit of this id.
export const HISTORICAL_INFERRED_RULE='historical_inferred_v1';

const HEX64=/^[0-9a-f]{64}$/;
// Whether a ledger row READ BACK from D1 (the columns a reducer classifies on) satisfies the stored contract. A row that does not is a damaged projection, never evidence:
// a reader must fail closed instead of letting the reduction see a row it does not recognize (a refutation with an unknown method would be classified as nothing).
// Valid historical rows stay valid: a reconstructed row may have route `unknown` and no root, and `known_alias` is a method like any other.
export function ledgerRowShapeValid(row){
 if(!row||typeof row!=='object')return false;
 const {key,polarity,route,method,sourceRoot,scopeKey,supersedesKey,origin}=row;
 if(typeof key!=='string'||!HEX64.test(key))return false;
 if(!POLARITIES.includes(polarity)||!ROUTES.includes(route)||!METHODS.includes(method)||!ORIGINS.includes(origin))return false;
 if(method==='title_year_search'&&polarity!=='restricts')return false;
 if(polarity==='refutes'&&method!=='owner_statement'&&method!=='page_check')return false;
 if(scopeKey!==null&&(typeof scopeKey!=='string'||!HEX64.test(scopeKey)||polarity!=='refutes'||scopeKey===key))return false;
 if(supersedesKey!==null&&(typeof supersedesKey!=='string'||!HEX64.test(supersedesKey)||supersedesKey===key))return false;
 if(sourceRoot!==null&&(typeof sourceRoot!=='string'||sourceRoot.length<1||sourceRoot.length>300))return false;
 // A live row is a performed check: a known route and the root it produced. Unknowns are allowed only on a reconstructed row.
 if(origin==='live'&&(route==='unknown'||sourceRoot===null))return false;
 return true;
}
