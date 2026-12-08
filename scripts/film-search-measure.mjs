// AIR-878 (Canonical Search S5b, offline preparation): the measurement kit for the actual-D1 workload
// measurement of the canonical Film search (ADR 0243 decisions 3/4/8/10). It touches no network, no D1,
// no R2, no Cloudflare and no connector, and it never reads or writes anything but the files named on its
// command line. It (1) EMITS the exact read-only statements of one phase, each with its row cap, expected
// columns and classification, (2) VERIFIES the results file an operator pasted back (digest pin, shape,
// caps, no payload or identifier, stop rules) and (3) SUMMARIZES it into distributions and counts.
// A pass is evidence, never permission: each phase needs its own scoped owner GO (docs/runbooks/film-search-measurement.md),
// and nothing here is a GO. No statement here writes, and no cap in this file is a product cap: the row/duration
// caps below are runaway guards for the measurement run itself, which the owner GO may lower, never a gate on search.
//
//   node scripts/film-search-measure.mjs emit-sql W|R        the statements, caps and the statements digest of a phase
//   node scripts/film-search-measure.mjs verify-step W|R <statement-id> <response.json>   one response, before the next statement is sent: CONTINUE or STOP
//   node scripts/film-search-measure.mjs verify <results.json> [W|R]   the bundle judgement (phase auto-detected by digest)
//   node scripts/film-search-measure.mjs summarize <results.json> [W|R]   counts, percentiles and placements
// A results file is {"_statementsDigest": "<digest of emit-sql>", "_capturedAt": "<ISO UTC>",
// "<statement id>": <D1 response envelope [{success,results,meta}] | rows array>}.
// Every envelope must prove it wrote nothing: meta.rows_written must be present and exactly 0 (the
// D1 adapter `inspect` convention, scripts/d1-backfill.mjs); a missing or nonzero value is a refusal,
// never evidence of a read-only execution.
// Exit status 1 on a refusal. Output holds counts, percentiles and plan words only: no title, no film
// identifier and no query term ever leaves the database (the heaviest-Film statements return ranks).
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {assertReadOnly} from './schema-preflight.mjs';

// Runaway guards for the measurement RUN (proposals for the owner GO; the GO may lower them). They bound
// what one authorized read-only pass may consume; they are not latency gates and not product limits (owner
// decision A on AIR-878: measure, do not gate; a material real regression returns to the owner with evidence).
export const CAPS=Object.freeze({
 rowsReadPerStatement:2000000,
 rowsReadTotal:10000000,
 msPerStatement:5000,
 msTotal:120000,
});

const INT='int',WORD='word',TEXT='text';
const word=(...values)=>({enum:values});
const cell=(sql,rowCap,columns,{minRows=0,answers,phase,classification})=>({sql:assertReadOnly(sql),rowCap,columns,minRows,answers,phase,classification});
// EXPLAIN statements cannot pass assertReadOnly (it pins one SELECT-first statement); they are validated
// to the same substance here: exactly one EXPLAIN QUERY PLAN over one SELECT, no write keyword, no semicolon.
function explainCell(sql,rowCap,columns,{answers,phase,classification}){
 const text=String(sql).trim().replace(/;$/,'');
 if(!/^EXPLAIN QUERY PLAN SELECT\b/i.test(text)||text.includes(';')||/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH|VACUUM|REINDEX)\b/i.test(text))throw new Error('explain statements must be one read-only EXPLAIN QUERY PLAN SELECT');
 return {sql:text,rowCap,columns,minRows:1,answers,phase,classification:classification+'; the statement is EXPLAIN QUERY PLAN, it reads the plan only and returns no row'};
}
// The held-link resolution statement is one WITH RECURSIVE ... SELECT (a redirect-chain walk); it gets the
// same substance check as assertReadOnly (one statement, no write keyword), which itself pins SELECT-first.
function cteCell(sql,rowCap,columns,{answers,phase,classification,minRows=1}){
 const text=String(sql).trim().replace(/;$/,'');
 if(!/^WITH RECURSIVE\b[^;]*\bSELECT\b/i.test(text)||text.includes(';')||/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH|VACUUM|REINDEX)\b/i.test(text))throw new Error('cte statements must be one read-only WITH RECURSIVE ... SELECT');
 return {sql:text,rowCap,columns,minRows,answers,phase,classification};
}
const CLASS_W='D1 read through the Cloudflare D1 read path (connector d1_database_query or the API connector execute): one SELECT, no Worker route, MCP tool or Workflow runs; not an entry of docs/reference/api/read-side-effects.md; no write, lease, receipt or outbound request';
const CLASS_R=CLASS_W+'; phase R runs only after the index is populated (AIR-877) under its own GO';

// The reader's prefix high bound: term + TOP (src/film-search-reader.js `qualify`, TOP = U+10FFFF).
const TOP='\u{10FFFF}';
// Terms are derived inside SQL (most/least frequent posting) so no name, alias or query term leaves the
// database: the same statement is correct on any catalog and its digest does not depend on catalog content.
const HOT_NAME="(SELECT term FROM film_search_term WHERE kind = 'name' GROUP BY term ORDER BY COUNT(*) DESC LIMIT 1)";
const HOT_GRAM="(SELECT term FROM film_search_term WHERE kind = 'gram' GROUP BY term ORDER BY COUNT(*) DESC LIMIT 1)";
const RARE_GRAM="(SELECT term FROM film_search_term WHERE kind = 'gram' GROUP BY term ORDER BY COUNT(*) ASC LIMIT 1)";
const HOT_TOKEN="(SELECT term FROM film_search_term WHERE kind = 'token' GROUP BY term ORDER BY COUNT(*) DESC LIMIT 1)";
const DETAIL={pattern:/^[ -~]{1,200}$/};
const explainCols={id:INT,parent:{min:-1},notused:INT,detail:TEXT};

const aliasPerFilm='SELECT f.id AS film_id, COUNT(a.value) AS n, COALESCE(SUM(length(a.value)), 0) AS chars, COALESCE(MAX(length(a.value)), 0) AS max_len FROM film f LEFT JOIN film_alias a ON a.film_id = f.id GROUP BY f.id';

// The owner reclassification contract, reproduced in SQL from the live code (no new resolver):
// `classify` in src/owner-review-d1.js resolves a Film source_key to ONE identity link from the union of
// the Film row 'film:'||key, the film_redirect target of 'film:'||key, and the trusted non-conflicting
// external id (scheme 'tmdb' with the digits of a tmdb_<n> key, scheme 'letterboxd' with the key itself
// when it does not start with 'tmdb_'); tmdb_tv keys are never looked up and stay held; zero or several
// distinct resolutions stay held. `recomputed` applies exactly that to every stored Film key, so the
// drift set below is stored-versus-recomputed under the CURRENT document (payloads held equal, as
// changedLinks in src/film-search-index-unit.js compares (source_key, payload) sets per link): a future
// edit's payload changes are that edit's own content and are measured by the phase-W2 owner-commit replay,
// not inferred here. Survivors follow survivorsOf: a link that is a Film row is its own survivor
// (film-first, even when it is also a redirect source), else the redirect chain end; a revisited node
// is a cycle (in code a typed refusal), a chain ending nowhere is unresolved. The walk carries a path
// string and a depth guard of 80 purely so a cycle cannot recurse forever in SQL.
const RESOLVED_SET=e=>`(SELECT id FROM film WHERE id = 'film:' || ${e}.source_key UNION SELECT to_film_id FROM film_redirect WHERE from_id = 'film:' || ${e}.source_key UNION SELECT film_id FROM film_external_id WHERE trusted = 1 AND conflicting = 0 AND ((substr(${e}.source_key, 1, 5) = 'tmdb_' AND length(${e}.source_key) > 5 AND trim(substr(${e}.source_key, 6), '0123456789') = '' AND scheme = 'tmdb' AND value = substr(${e}.source_key, 6)) OR (substr(${e}.source_key, 1, 5) <> 'tmdb_' AND scheme = 'letterboxd' AND value = ${e}.source_key)))`;
const CLASSIFIED=`WITH RECURSIVE classified AS (SELECT e.source_key AS source_key, e.identity_link AS stored_link, e.identity_state AS stored_state, CASE WHEN substr(e.source_key, 1, 7) = 'tmdb_tv' THEN 0 ELSE (SELECT COUNT(*) FROM ${RESOLVED_SET('e')}) END AS resolved_count, CASE WHEN substr(e.source_key, 1, 7) = 'tmdb_tv' THEN NULL ELSE (SELECT id FROM ${RESOLVED_SET('e')} LIMIT 1) END AS resolved_one FROM owner_review_entry e WHERE e.kind = 'film'), recomputed AS (SELECT source_key, stored_link, stored_state, resolved_count, CASE WHEN resolved_count = 1 THEN resolved_one END AS recomputed_link FROM classified)`;
const CHANGED_WALK=`, stored AS (SELECT stored_link AS link, source_key FROM recomputed WHERE stored_state = 'verified' AND stored_link IS NOT NULL), fresh AS (SELECT recomputed_link AS link, source_key FROM recomputed WHERE recomputed_link IS NOT NULL), changed AS (SELECT link FROM (SELECT link FROM stored UNION SELECT link FROM fresh) all_links WHERE EXISTS (SELECT 1 FROM stored s WHERE s.link = all_links.link AND NOT EXISTS (SELECT 1 FROM fresh f WHERE f.link = s.link AND f.source_key = s.source_key)) OR EXISTS (SELECT 1 FROM fresh f WHERE f.link = all_links.link AND NOT EXISTS (SELECT 1 FROM stored s WHERE s.link = f.link AND s.source_key = f.source_key))), walk(origin, cur, path, depth) AS (SELECT link, link, '|' || link || '|', 0 FROM changed UNION ALL SELECT w.origin, r.to_film_id, w.path || r.to_film_id || '|', w.depth + 1 FROM walk w JOIN film_redirect r ON r.from_id = w.cur WHERE w.cur NOT IN (SELECT id FROM film) AND instr(w.path, '|' || r.to_film_id || '|') = 0 AND w.depth < 80), terminal AS (SELECT origin, cur FROM walk WHERE cur IN (SELECT id FROM film)), final AS (SELECT w.origin AS origin, w.cur AS cur, w.path AS path, w.depth AS depth FROM walk w WHERE w.depth = (SELECT MAX(w2.depth) FROM walk w2 WHERE w2.origin = w.origin))`;

// ---------- phase W: writer readiness (before the maintenance gate is enabled) ----------
const W_STATEMENTS=Object.freeze({
 schema:cell('SELECT version FROM schema_contract WHERE id = 1',1,{version:INT},{minRows:1,phase:'W',answers:'schema version (stop rule: below 60 the search index tables do not exist)',classification:CLASS_W}),
 catalog_counts:cell("SELECT (SELECT COUNT(*) FROM film) AS films, (SELECT COUNT(*) FROM film_redirect) AS redirect_sources, (SELECT COUNT(*) FROM film_alias) AS alias_rows, (SELECT COUNT(*) FROM watchlist_film) AS watchlist_films, (SELECT COUNT(*) FROM owner_review_entry WHERE kind = 'film') AS owner_film_entries, (SELECT COUNT(*) FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'held') AS owner_held, (SELECT COUNT(*) FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'verified') AS owner_verified",1,{films:INT,redirect_sources:INT,alias_rows:INT,watchlist_films:INT,owner_film_entries:INT,owner_held:INT,owner_verified:INT},{minRows:1,phase:'W',answers:'catalog and owner-domain sizes the phase-W distributions are taken over',classification:CLASS_W}),
 alias_histogram:cell('SELECT MIN(n, 100) AS aliases_cap100, COUNT(*) AS films FROM ('+aliasPerFilm+') GROUP BY aliases_cap100 ORDER BY aliases_cap100 LIMIT 101',101,{aliases_cap100:INT,films:INT},{minRows:1,phase:'W',answers:'accumulated aliases per Film (histogram; 100 means 100 or more): placement input for the measured unit curve',classification:CLASS_W}),
 alias_heaviest_count:cell('SELECT ROW_NUMBER() OVER (ORDER BY n DESC, chars DESC, film_id) AS rank, n AS alias_count, chars AS alias_chars, max_len AS max_alias_len FROM ('+aliasPerFilm+') ORDER BY alias_count DESC, alias_chars DESC, film_id LIMIT 20',20,{rank:INT,alias_count:INT,alias_chars:INT,max_alias_len:INT},{minRows:1,phase:'W',answers:'the 20 Films with the most accumulated aliases (ranks only, no identifier leaves the database)',classification:CLASS_W}),
 alias_heaviest_chars:cell('SELECT ROW_NUMBER() OVER (ORDER BY chars DESC, n DESC, film_id) AS rank, n AS alias_count, chars AS alias_chars, max_len AS max_alias_len FROM ('+aliasPerFilm+') ORDER BY alias_chars DESC, alias_count DESC, film_id LIMIT 20',20,{rank:INT,alias_count:INT,alias_chars:INT,max_alias_len:INT},{minRows:1,phase:'W',answers:'the 20 Films with the most accumulated alias characters (the byte axis of the unit curve)',classification:CLASS_W}),
 redirect_histogram:cell('SELECT MIN(n, 50) AS fanin_cap50, COUNT(*) AS survivors FROM (SELECT f.id AS film_id, COUNT(r.from_id) AS n FROM film f LEFT JOIN film_redirect r ON r.to_film_id = f.id GROUP BY f.id) GROUP BY fanin_cap50 ORDER BY fanin_cap50 LIMIT 51',51,{fanin_cap50:INT,survivors:INT},{minRows:1,phase:'W',answers:'redirect fan-in per survivor Film (histogram; 50 means 50 or more): the closure axis of the owner-evidence proof',classification:CLASS_W}),
 redirect_heaviest:cell('SELECT ROW_NUMBER() OVER (ORDER BY n DESC, film_id) AS rank, n AS fanin FROM (SELECT f.id AS film_id, COUNT(r.from_id) AS n FROM film f LEFT JOIN film_redirect r ON r.to_film_id = f.id GROUP BY f.id) ORDER BY fanin DESC, film_id LIMIT 20',20,{rank:INT,fanin:INT},{minRows:1,phase:'W',answers:'the 20 survivors with the largest redirect fan-in (ranks only)',classification:CLASS_W}),
 owner_reclassification_counts:cteCell(CLASSIFIED + " SELECT (SELECT COUNT(*) FROM recomputed) AS film_keys, (SELECT COUNT(*) FROM recomputed WHERE recomputed_link IS NOT NULL) AS recomputed_verified, (SELECT COUNT(*) FROM recomputed WHERE stored_state = 'verified') AS stored_verified, (SELECT COUNT(*) FROM recomputed WHERE stored_state <> 'verified' AND recomputed_link IS NOT NULL) AS held_to_verified, (SELECT COUNT(*) FROM recomputed WHERE stored_state = 'verified' AND recomputed_link IS NULL) AS verified_to_held, (SELECT COUNT(*) FROM recomputed WHERE stored_state = 'verified' AND recomputed_link IS NOT NULL AND stored_link IS NOT recomputed_link) AS relinked, (SELECT COUNT(*) FROM recomputed WHERE stored_state = 'verified' AND recomputed_link IS NOT NULL AND stored_link IS recomputed_link) AS unchanged_verified, (SELECT COUNT(*) FROM recomputed WHERE substr(source_key, 1, 7) = 'tmdb_tv') AS tv_keys, (SELECT COUNT(*) FROM recomputed WHERE substr(source_key, 1, 7) <> 'tmdb_tv' AND resolved_count > 1) AS ambiguous_keys, (SELECT COUNT(*) FROM recomputed WHERE substr(source_key, 1, 7) <> 'tmdb_tv' AND resolved_count = 0) AS unresolved_keys",1,{film_keys:INT,recomputed_verified:INT,stored_verified:INT,held_to_verified:INT,verified_to_held:INT,relinked:INT,unchanged_verified:INT,tv_keys:INT,ambiguous_keys:INT,unresolved_keys:INT},{minRows:1,phase:'W',answers:'stored versus recomputed classification of every Film owner key under the current document (classify reproduced in SQL; payloads held equal): held-to-verified, verified-to-held, relinked, unchanged, and the tv/ambiguous/unresolved held buckets; the buckets partition film_keys',classification:CLASS_W}),
 owner_affected_links:cteCell(CLASSIFIED + CHANGED_WALK + " SELECT (SELECT COUNT(*) FROM changed) AS changed_links, (SELECT COUNT(DISTINCT cur) FROM terminal) AS affected_survivors, (SELECT COUNT(*) FROM final f WHERE f.cur NOT IN (SELECT id FROM film) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id = f.cur)) AS unresolved_changed_links, (SELECT COUNT(*) FROM final f WHERE f.cur NOT IN (SELECT id FROM film) AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id = f.cur AND instr(f.path, '|' || r.to_film_id || '|') > 0)) AS cycle_changed_links, (SELECT COUNT(*) FROM final f WHERE f.depth >= 80 AND f.cur NOT IN (SELECT id FROM film) AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id = f.cur) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id = f.cur AND instr(f.path, '|' || r.to_film_id || '|') > 0)) AS depth_limited_links",1,{changed_links:INT,affected_survivors:INT,unresolved_changed_links:INT,cycle_changed_links:INT,depth_limited_links:INT},{minRows:1,phase:'W',answers:'links whose verified (source_key, payload) set differs between stored and recomputed (changedLinks), and their distinct survivors under the film-first redirect walk (survivorsOf): both affected sides, with unresolved, cycle and depth-limited links counted separately, never folded into the survivor count; a depth-limited link (the walk stopped at the depth guard before any terminal, cycle or unresolved end) makes the affected set incomplete, never exact',classification:CLASS_W}),
 owner_affected_heaviest:cteCell(CLASSIFIED + CHANGED_WALK + ", survivors AS (SELECT DISTINCT cur AS film_id FROM terminal) SELECT ROW_NUMBER() OVER (ORDER BY a.n DESC, a.chars DESC, s.film_id) AS rank, a.n AS alias_count, a.chars AS alias_chars, a.max_len AS max_alias_len, (SELECT COUNT(*) FROM film_redirect r WHERE r.to_film_id = s.film_id) AS fanin, (SELECT COUNT(*) FROM owner_review_entry e WHERE e.kind = 'film' AND e.identity_state = 'verified' AND e.identity_link = s.film_id) AS stored_verified_rows FROM survivors s JOIN (" + aliasPerFilm + ") a ON a.film_id = s.film_id ORDER BY alias_count DESC, alias_chars DESC, s.film_id LIMIT 20",20,{rank:INT,alias_count:INT,alias_chars:INT,max_alias_len:INT,fanin:INT,stored_verified_rows:INT},{minRows:0,phase:'W',answers:'the 20 affected survivors with the most accumulated aliases, correlated with redirect fan-in and stored verified owner rows (ranks only): the phase-W2 selection axis for the heaviest real units; an empty result is the valid no-drift outcome when owner_affected_links reports zero affected survivors (or none resolved)',classification:CLASS_W}),
});

// ---------- phase R: reader workload (only after AIR-877 populated the index, its own GO) ----------
const WALK_26=' LIMIT 26';
const R_STATEMENTS=Object.freeze({
 schema:cell('SELECT version FROM schema_contract WHERE id = 1',1,{version:INT},{minRows:1,phase:'R',answers:'schema version (stop rule: below 60 the search index tables do not exist)',classification:CLASS_R}),
 index_coverage:cell("SELECT (SELECT COUNT(*) FROM film) AS films, (SELECT COUNT(*) FROM film_search_sort) AS sort_rows, (SELECT COUNT(*) FROM film) - (SELECT COUNT(*) FROM film_search_sort) AS films_without_sort, (SELECT COUNT(*) FROM film_search_term) AS term_rows, (SELECT COUNT(*) FROM film_search_term WHERE kind = 'name') AS name_rows, (SELECT COUNT(*) FROM film_search_term WHERE kind = 'gram') AS gram_rows, (SELECT COUNT(*) FROM film_search_term WHERE kind = 'token') AS token_rows, (SELECT COUNT(*) FROM film_search_term t WHERE NOT EXISTS (SELECT 1 FROM film f WHERE f.id = t.film_id)) AS orphan_term_rows, (SELECT COUNT(*) FROM film_search_sort s WHERE NOT EXISTS (SELECT 1 FROM film f WHERE f.id = s.film_id)) AS orphan_sort_rows",1,{films:INT,sort_rows:INT,films_without_sort:INT,term_rows:INT,name_rows:INT,gram_rows:INT,token_rows:INT,orphan_term_rows:INT,orphan_sort_rows:INT},{minRows:1,phase:'R',answers:'index coverage against the catalog (stop rules: empty index, a Film without a sort row, any orphan row)',classification:CLASS_R}),
 explain_tier1_exact:explainCell("EXPLAIN QUERY PLAN SELECT film_id, name_id FROM film_search_term WHERE kind = 'name' AND term = "+HOT_NAME+" ORDER BY film_id, name_id"+WALK_26,30,explainCols,{phase:'R',answers:'tier 1 exact-name driver plan (reader phase 0 shape, hottest name term derived in SQL)',classification:CLASS_R}),
 explain_tier2_prefix:explainCell("EXPLAIN QUERY PLAN SELECT term, film_id, name_id FROM film_search_term WHERE kind = 'name' AND term > "+HOT_NAME+" AND term < "+HOT_NAME+" || '"+TOP+"' ORDER BY term, film_id, name_id"+WALK_26,30,explainCols,{phase:'R',answers:'tier 2 name-prefix driver plan (reader phase 1 shape, high bound term plus U+10FFFF)',classification:CLASS_R}),
 explain_tier3_gram_hot:explainCell("EXPLAIN QUERY PLAN SELECT film_id, name_id FROM film_search_term WHERE kind = 'gram' AND term = "+HOT_GRAM+" ORDER BY film_id, name_id"+WALK_26,30,explainCols,{phase:'R',answers:'tier 3 gram driver plan at the hottest trigram (worst posting list)',classification:CLASS_R}),
 explain_tier3_gram_rare:explainCell("EXPLAIN QUERY PLAN SELECT film_id, name_id FROM film_search_term WHERE kind = 'gram' AND term = "+RARE_GRAM+" ORDER BY film_id, name_id"+WALK_26,30,explainCols,{phase:'R',answers:'tier 3 gram driver plan at the rarest trigram (best posting list, the selective case)',classification:CLASS_R}),
 explain_token_prefix:explainCell("EXPLAIN QUERY PLAN SELECT term, film_id, name_id FROM film_search_term WHERE kind = 'token' AND term >= "+HOT_TOKEN+" AND term < "+HOT_TOKEN+" || '"+TOP+"' ORDER BY term, film_id, name_id"+WALK_26,30,explainCols,{phase:'R',answers:'short-token driver plan (reader tier 3 when every token is under three characters)',classification:CLASS_R}),
 explain_sort_walk:explainCell("EXPLAIN QUERY PLAN SELECT sort_key, film_id FROM film_search_sort WHERE unnamed = 0 ORDER BY sort_key, film_id"+WALK_26,30,explainCols,{phase:'R',answers:'alphabetical/browse walk plan over the sort rows',classification:CLASS_R}),
 explain_probe_by_film:explainCell("EXPLAIN QUERY PLAN SELECT film_id, name_id, term, src_mask FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id IN (SELECT film_id FROM film_search_sort ORDER BY film_id LIMIT 80) AND kind = 'name' ORDER BY film_id, name_id",30,explainCols,{phase:'R',answers:'per-candidate verification probe plan (reader chunk of 80 Films, by-film index pinned)',classification:CLASS_R}),
 selectivity_count_hot:cell("SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind = 'gram' AND term = "+HOT_GRAM+" LIMIT 501) AS bounded",1,{n:INT},{minRows:1,phase:'R',answers:'the reader bounded selectivity count at the hottest trigram (setMax 500 plus one): proves the count itself stays bounded',classification:CLASS_R}),
 class_counts:cell("SELECT (SELECT COUNT(DISTINCT film_id) FROM film_search_term WHERE kind = 'name' AND term = "+HOT_NAME+") AS exact_name_films, (SELECT COUNT(DISTINCT film_id) FROM film_search_term WHERE kind = 'name' AND term > "+HOT_NAME+" AND term < "+HOT_NAME+" || '"+TOP+"') AS prefix_name_films, (SELECT COUNT(DISTINCT film_id) FROM film_search_term WHERE kind = 'gram' AND term = "+HOT_GRAM+") AS gram_hot_films, (SELECT COUNT(DISTINCT film_id) FROM film_search_term WHERE kind = 'name' AND term LIKE '%' || "+HOT_GRAM+" || '%') AS gram_hot_name_like_films, (SELECT COUNT(DISTINCT film_id) FROM film_search_term WHERE kind = 'gram' AND term = "+RARE_GRAM+") AS gram_rare_films, (SELECT COUNT(DISTINCT film_id) FROM film_search_term WHERE kind = 'token' AND term >= "+HOT_TOKEN+" AND term < "+HOT_TOKEN+" || '"+TOP+"') AS token_hot_films, (SELECT COUNT(*) FROM film_search_sort WHERE unnamed = 0) AS browse_films, (SELECT COUNT(*) FROM film_search_sort WHERE unnamed = 1) AS unnamed_films, (SELECT COUNT(*) FROM film_search_sort s JOIN watchlist_film w ON w.film_id = s.film_id WHERE s.unnamed = 0) AS watchlist_browse_films, (SELECT COUNT(*) FROM film) AS films",1,{exact_name_films:INT,prefix_name_films:INT,gram_hot_films:INT,gram_hot_name_like_films:INT,gram_rare_films:INT,token_hot_films:INT,browse_films:INT,unnamed_films:INT,watchlist_browse_films:INT,films:INT},{minRows:1,phase:'R',answers:'per-query-class candidate counts on the populated index: exact, prefix, hottest/rarest gram (driver versus name-LIKE oracle), hottest token prefix, browse and watchlist browse',classification:CLASS_R}),
});

export const SETS=Object.freeze({
 W:Object.freeze({statements:W_STATEMENTS,order:Object.freeze(Object.keys(W_STATEMENTS))}),
 R:Object.freeze({statements:R_STATEMENTS,order:Object.freeze(Object.keys(R_STATEMENTS))}),
});
export const PHASES=Object.freeze(Object.keys(SETS));

export function statementsDigest(phase){
 const set=SETS[phase];
 return createHash('sha256').update(JSON.stringify(set.order.map(id=>[id,set.statements[id].sql,set.statements[id].rowCap]))).digest('hex');
}
export function emitSql(phase){
 if(!SETS[phase])throw new Error('unknown phase: '+phase);
 const set=SETS[phase];
 return {
  phase,readOnly:true,notAGo:true,
  note:'Nothing here authorizes a production read: each phase needs its own scoped owner GO (docs/runbooks/film-search-measurement.md). Phase W precedes enabling writer maintenance; phase R runs only after AIR-877 populated the index.',
  statementsDigest:statementsDigest(phase),
  caps:CAPS,
  steps:set.order.map(id=>({id,purpose:set.statements[id].answers,sql:set.statements[id].sql,rowCap:set.statements[id].rowCap,columns:Object.keys(set.statements[id].columns),classification:set.statements[id].classification})),
  order:'run in this order, one statement per request, stop at the first refusal or stop rule',
 };
}

// ---------- verification ----------
const ISO=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/;
// Anything that looks like a payload, a title fragment with an identifier, or a URL is a refusal:
// results hold counts, ranks and plan words only.
export const FORBIDDEN=/film:|person:|tmdb|https?:|@|\.(jpg|png)\b/i;
function okValue(type,value){
 if(type===INT)return Number.isSafeInteger(value)&&value>=0;
 if(type&&type.min!==undefined)return Number.isSafeInteger(value)&&value>=type.min;
 if(type===TEXT)return typeof value==='string'&&DETAIL.pattern.test(value)&&!FORBIDDEN.test(value);
 if(type&&type.enum)return type.enum.includes(value);
 if(type&&type.pattern)return typeof value==='string'&&type.pattern.test(value);
 return false;
}
const int=value=>Number.isSafeInteger(value)&&value>=0?value:null;
function rowsOf(value,id,refusals){
 if(value===undefined||value===null){refusals.push('result_missing:'+id);return null;}
 if(!Array.isArray(value)){refusals.push('result_malformed:'+id);return null;}
 const first=value[0];
 if(value.length&&first&&typeof first==='object'&&!Array.isArray(first)&&('success' in first||'results' in first)){
  if(value.length!==1){refusals.push('result_malformed:'+id);return null;}
  if(first.success!==true||!Array.isArray(first.results)){refusals.push('result_failed:'+id);return null;}
  const meta=first.meta;
  const rowsRead=int(meta?.rows_read),duration=typeof meta?.duration==='number'&&meta.duration>=0?meta.duration:null;
  const rowsWritten=int(meta?.rows_written);
  if(rowsRead===null||duration===null||rowsWritten===null)refusals.push('meta_missing:'+id);
  else{
   if(rowsWritten!==0)refusals.push('rows_written_nonzero:'+id+':'+rowsWritten);
   if(rowsRead>CAPS.rowsReadPerStatement)refusals.push('rows_read_cap:'+id+':'+rowsRead);
   if(duration>CAPS.msPerStatement)refusals.push('duration_cap:'+id+':'+Math.round(duration));
  }
  return {rows:first.results,rowsRead:rowsRead??0,duration:duration??0,rowsWritten:rowsWritten??0};
 }
 refusals.push('plain_rows_without_meta:'+id);
 return null;
}
function checkStatement(set,id,value,{refusals}){
 const spec=set.statements[id];
 const got=rowsOf(value,id,refusals);
 if(!got)return null;
 const out={rows:undefined,rowsRead:got.rowsRead,duration:got.duration,rowsWritten:got.rowsWritten};
 if(got.rows.length>spec.rowCap){refusals.push('row_cap:'+id+':'+got.rows.length);return out;}
 if(got.rows.length<spec.minRows){refusals.push('rows_missing:'+id+':'+got.rows.length);return out;}
 const columns=Object.keys(spec.columns).sort().join(',');
 for(const row of got.rows){
  if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).sort().join(',')!==columns){refusals.push('columns_mismatch:'+id);return out;}
  for(const [name,type] of Object.entries(spec.columns))if(!okValue(type,row[name])){refusals.push('value_invalid:'+id+':'+name);return out;}
 }
 out.rows=got.rows;
 return out;
}
function singleRules(phase,id,rowsOfId,stops){
 const one=rowsOfId.length===1?rowsOfId[0]:null;
 if(id==='schema'&&one&&one.version<60)stops.push('search_index_schema_absent:'+one.version);
 if(phase==='R'&&id==='index_coverage'&&one){
  if(one.sort_rows===0)stops.push('index_empty');
  if(one.films_without_sort>0)stops.push('sort_coverage_incomplete:'+one.films_without_sort);
  const orphans=one.orphan_term_rows+one.orphan_sort_rows;
  if(orphans>0)stops.push('orphan_index_rows:'+orphans);
 }
}
export function phaseOf(results){
 if(!results||typeof results._statementsDigest!=='string')return null;
 for(const phase of PHASES)if(results._statementsDigest===statementsDigest(phase))return phase;
 return null;
}
// Returns {ok,phase,refusals,stops,rows,totals,perStatement}. `ok` is true only when the bundle is complete
// for its phase, inside its caps, payload-free and no stop rule fired; never a permission.
export function verify(results,{phase=null}={}){
 const refusals=[],stops=[],rows={},perStatement={};
 const done=(ph)=>({phase:ph,ok:false,refusals,stops,rows,totals:null,perStatement});
 if(!results||typeof results!=='object'||Array.isArray(results)){refusals.push('results_not_an_object');return done(phase);}
 const detected=phase??phaseOf(results);
 if(typeof results._statementsDigest!=='string')refusals.push('statements_digest_missing');
 else if(!detected)refusals.push('statements_digest_mismatch');
 else if(results._statementsDigest!==statementsDigest(detected))refusals.push('statements_digest_mismatch');
 if(typeof results._capturedAt!=='string'||!ISO.test(results._capturedAt))refusals.push('captured_at_invalid');
 if(!detected)return done(phase);
 const set=SETS[detected];
 const known=new Set([...set.order,'_statementsDigest','_capturedAt']);
 for(const key of Object.keys(results))if(!known.has(key))refusals.push('unknown_result:'+String(key).slice(0,40));
 let rowsReadTotal=0,msTotal=0;
 for(const id of set.order){
  const got=checkStatement(set,id,results[id],{refusals});
  if(!got)continue;
  rowsReadTotal+=got.rowsRead;msTotal+=got.duration;
  perStatement[id]={rowsRead:got.rowsRead,rowsWritten:got.rowsWritten,ms:Math.round(got.duration)};
  if(got.rows)rows[id]=got.rows;
 }
 if(rowsReadTotal>CAPS.rowsReadTotal)refusals.push('rows_read_total:'+rowsReadTotal);
 if(msTotal>CAPS.msTotal)refusals.push('duration_total:'+Math.round(msTotal));
 for(const id of set.order)if(rows[id])singleRules(detected,id,rows[id],stops);
 if(detected==='W'&&rows.owner_affected_links&&rows.owner_affected_heaviest){
  // Consistency between the two owner statements: zero affected survivors iff the heaviest list is
  // empty. An empty list at zero is the valid no-drift outcome; either mismatch is a bundle refusal.
  const survivors=rows.owner_affected_links[0]?.affected_survivors;
  if(Number.isSafeInteger(survivors)){
   if(survivors===0&&rows.owner_affected_heaviest.length!==0)refusals.push('affected_heaviest_inconsistent:nonempty_at_zero_survivors');
   if(survivors>0&&rows.owner_affected_heaviest.length===0)refusals.push('affected_heaviest_inconsistent:empty_at_positive_survivors');
  }
 }
 const ok=refusals.length===0&&stops.length===0;
 return {phase:detected,ok,refusals,stops,rows,totals:{rowsRead:rowsReadTotal,ms:Math.round(msTotal)},perStatement};
}
// One statement's response, judged BEFORE the next statement is sent (the runbook holdpoint):
// envelope shape, rows_written exactly 0, the run caps, and that statement's own stop rule.
// The operator accumulates the returned rowsRead/ms across statements and stops before sending
// another statement when the approved cumulative caps are reached; the whole-bundle verify
// re-checks totals retrospectively and is not the enforcement point.
export function verifyStep(phase,id,value){
 const refusals=[],stops=[];
 if(!SETS[phase]||!SETS[phase].statements[id])return {phase,id,decision:'STOP',refusals:['unknown_statement:'+phase+':'+id],stops,rowsRead:null,rowsWritten:null,ms:null};
 const got=checkStatement(SETS[phase],id,value,{refusals});
 if(got?.rows)singleRules(phase,id,got.rows,stops);
 const ok=refusals.length===0&&stops.length===0;
 return {phase,id,decision:ok?'CONTINUE':'STOP',refusals,stops,rowsRead:got?.rowsRead??null,rowsWritten:got?.rowsWritten??null,ms:got?Math.round(got.duration):null};
}

// ---------- summary ----------
export function percentile(histogram,valueKey,countKey,p){
 // Weighted percentile over a capped histogram: returns the bucket value at p (0..1); a value at the cap
 // bucket means "at least the cap" and is reported as such by the caller.
 const total=histogram.reduce((sum,row)=>sum+row[countKey],0);
 if(!total)return null;
 const target=Math.ceil(p*total);
 let seen=0;
 for(const row of [...histogram].sort((a,b)=>a[valueKey]-b[valueKey])){
  seen+=row[countKey];
  if(seen>=target)return row[valueKey];
 }
 return histogram.length?Math.max(...histogram.map(row=>row[valueKey])):null;
}
const histTotal=(histogram,countKey)=>histogram.reduce((sum,row)=>sum+row[countKey],0);
// Offline-fixture anchors from the AIR-808 S3.2b measurement (docs/evidence/architecture/air-808-s32b-writer-batch-budget-2026-12-06.md):
// mutateFilm base batch 15 statements / 5 206 bytes; 480 aliases of 100 chars: 255 / 360 550; of 300 chars: 270 / 532 185.
// The placement below interpolates those two measured slopes; it is an offline placement aid, not a D1 claim.
const SLOPE={baseStatements:15,baseBytes:5206,perAliasStatements100:0.5,perAliasBytes100:739,perAliasBytes300:1101};
function placeOnCurve(row){
 const avg=row.alias_count>0?row.alias_chars/row.alias_count:0;
 const perByte=avg<=200?SLOPE.perAliasBytes100:SLOPE.perAliasBytes300;
 return {rank:row.rank,aliasCount:row.alias_count,aliasChars:row.alias_chars,avgAliasChars:Math.round(avg),estStatements:SLOPE.baseStatements+Math.round(row.alias_count*SLOPE.perAliasStatements100),estBytes:SLOPE.baseBytes+row.alias_count*perByte};
}
function summarizeW(rows){
 const aliasHist=rows.alias_histogram??[],faninHist=rows.redirect_histogram??[];
 const counts=rows.owner_reclassification_counts?.[0]??null,affected=rows.owner_affected_links?.[0]??null;
 return {
  phase:'W',
  catalog:rows.catalog_counts?.[0]??null,
  aliasesPerFilm:{films:histTotal(aliasHist,'films'),p50:percentile(aliasHist,'aliases_cap100','films',0.5),p95:percentile(aliasHist,'aliases_cap100','films',0.95),p99:percentile(aliasHist,'aliases_cap100','films',0.99),capBucket:100},
  heaviestByCount:(rows.alias_heaviest_count??[]).map(placeOnCurve),
  heaviestByChars:(rows.alias_heaviest_chars??[]).map(placeOnCurve),
  redirectFanin:{survivors:histTotal(faninHist,'survivors'),p99:percentile(faninHist,'fanin_cap50','survivors',0.99),maxFanin:rows.redirect_heaviest?.[0]?.fanin??null,capBucket:50},
  ownerReclassification:{
   counts,
   changedLinks:affected?.changed_links??null,affectedSurvivors:affected?.affected_survivors??null,
   unresolvedChangedLinks:affected?.unresolved_changed_links??null,cycleChangedLinks:affected?.cycle_changed_links??null,depthLimitedLinks:affected?.depth_limited_links??null,
   complete:affected?affected.depth_limited_links===0:null,
   affectedSelection:affected&&affected.affected_survivors===0?'no affected survivor: W2 selects no affected rank and still runs the ordinary full owner-commit control':'heaviest affected survivors rank the W2 owner-experiment selection',
   heaviestAffectedSurvivors:(rows.owner_affected_heaviest??[]).map(row=>({...placeOnCurve(row),fanin:row.fanin,storedVerifiedRows:row.stored_verified_rows})),
   note:'stored versus recomputed classification of the current document (payloads held equal): the exact drift set an ordinary whole-set recommit would reclassify today, both affected sides (stored link and recomputed link, resolved film-first to survivors). It is not an upper bound over stored held rows and not a prediction of a future edit payload; unresolved, cycle and depth-limited links are reported separately and never counted as survivors, and any depth-limited link makes the affected set incomplete rather than exact. Phase W2 replays the complete owner commit on the provider path to measure the batch itself.',
  },
  estimatesNote:'estStatements/estBytes interpolate the AIR-808 S3.2b offline fixture slopes (see code anchors); they place the heaviest real Films on the measured curve and are not a D1 measurement.',
 };
}
function summarizeR(rows,verdict){
 const coverage=rows.index_coverage?.[0]??null,counts=rows.class_counts?.[0]??null;
 const plans={};
 for(const id of SETS.R.order){
  if(!id.startsWith('explain_'))continue;
  const details=(rows[id]??[]).map(row=>row.detail);
  // The first plan row is the driver statement itself; anything after it belongs to the SQL-side
  // derivation of the term (scalar subquery), whose cost and temporary sorts are the measurement's
  // own, never the reader's driver/probe/hydration cost. They are reported separately.
  plans[id]={
   driverDetail:details[0]??null,
   derivationDetails:details.slice(1),
   driverUsesIndex:details.length?/USING (COVERING INDEX|INDEX|PRIMARY KEY)/.test(details[0]):false,
   scansTermTable:details.length?/^SCAN film_search_term\b/.test(details[0]):false,
   driverTempSort:details.length?details[0].includes('USE TEMP B-TREE'):false,
   derivationTempSort:details.slice(1).some(d=>d.includes('USE TEMP B-TREE')),
   rows:details.length,
   details,
  };
 }
 return {
  phase:'R',coverage,classCounts:counts,
  gramHotSurvival:counts&&counts.gram_hot_films>0?{driverFilms:counts.gram_hot_films,nameLikeFilms:counts.gram_hot_name_like_films}:null,
  candidateCountsNote:'equal driver and name-LIKE counts are candidate-count agreement for one derived term, not ordered parity: full ordered sequence parity against the oracle is the phase-R2 traversal proof',
  plans,
  selectivityCountHot:rows.selectivity_count_hot?.[0]?.n??null,
  verdict,
 };
}
export function summarize(results,{phase=null}={}){
 const verdict=verify(results,{phase});
 if(!verdict.ok)return {ok:false,phase:verdict.phase,refusals:verdict.refusals,stops:verdict.stops};
 const summary=verdict.phase==='W'?summarizeW(verdict.rows):summarizeR(verdict.rows,verdict);
 return {ok:true,phase:verdict.phase,totals:verdict.totals,perStatement:verdict.perStatement,summary};
}

// ---------- CLI ----------
function readJson(file){return JSON.parse(fs.readFileSync(file,'utf8'));}
function main(argv){
 const [command,...args]=argv;
 try{
  if(command==='emit-sql'){
   console.log(JSON.stringify(emitSql(args[0]??'W'),null,1));
   return 0;
  }else if(command==='verify-step'){
   const [phase,id,file]=args;
   if(!phase||!id||!file){console.error('usage: verify-step W|R <statement-id> <response.json>');return 2;}
   const out=verifyStep(phase,id,readJson(file));
   console.log(JSON.stringify(out,null,1));
   return out.decision==='CONTINUE'?0:1;
  }else if(command==='verify'||command==='summarize'){
   const file=args[0];
   if(!file){console.error('usage: '+command+' <results.json> [W|R]');return 2;}
   const results=readJson(file);
   const opts=args[1]?{phase:args[1]}:{};
   if(command==='verify'){
    const verdict=verify(results,opts);
    const {rows:ignored,...rest}=verdict;
    console.log(JSON.stringify(rest,null,1));
    return verdict.ok?0:1;
   }
   const out=summarize(results,opts);
   console.log(JSON.stringify(out,null,1));
   return out.ok?0:1;
  }
  console.error('usage: emit-sql W|R | verify-step W|R <statement-id> <response.json> | verify <results.json> [W|R] | summarize <results.json> [W|R]');
  return 2;
 }catch(error){
  if(error&&error.code==='ENOENT')console.error('file not found: '+String(args[0]));
  else console.error(JSON.stringify({ok:false,error:String(error?.message??error)}));
  return 1;
 }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=main(process.argv.slice(2));
