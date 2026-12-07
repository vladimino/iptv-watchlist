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
//   node scripts/film-search-measure.mjs verify <results.json> [W|R]   the bundle judgement (phase auto-detected by digest)
//   node scripts/film-search-measure.mjs summarize <results.json> [W|R]   counts, percentiles and placements
// A results file is {"_statementsDigest": "<digest of emit-sql>", "_capturedAt": "<ISO UTC>",
// "<statement id>": <D1 response envelope [{success,results,meta}] | rows array>}.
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
function cteCell(sql,rowCap,columns,{answers,phase,classification}){
 const text=String(sql).trim().replace(/;$/,'');
 if(!/^WITH RECURSIVE\b[^;]*\bSELECT\b/i.test(text)||text.includes(';')||/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH|VACUUM|REINDEX)\b/i.test(text))throw new Error('cte statements must be one read-only WITH RECURSIVE ... SELECT');
 return {sql:text,rowCap,columns,minRows:1,answers,phase,classification};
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

// ---------- phase W: writer readiness (before the maintenance gate is enabled) ----------
const W_STATEMENTS=Object.freeze({
 schema:cell('SELECT version FROM schema_contract WHERE id = 1',1,{version:INT},{minRows:1,phase:'W',answers:'schema version (stop rule: below 60 the search index tables do not exist)',classification:CLASS_W}),
 catalog_counts:cell("SELECT (SELECT COUNT(*) FROM film) AS films, (SELECT COUNT(*) FROM film_redirect) AS redirect_sources, (SELECT COUNT(*) FROM film_alias) AS alias_rows, (SELECT COUNT(*) FROM watchlist_film) AS watchlist_films, (SELECT COUNT(*) FROM owner_review_entry WHERE kind = 'film') AS owner_film_entries, (SELECT COUNT(*) FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'held') AS owner_held, (SELECT COUNT(*) FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'verified') AS owner_verified",1,{films:INT,redirect_sources:INT,alias_rows:INT,watchlist_films:INT,owner_film_entries:INT,owner_held:INT,owner_verified:INT},{minRows:1,phase:'W',answers:'catalog and owner-domain sizes the phase-W distributions are taken over',classification:CLASS_W}),
 alias_histogram:cell('SELECT MIN(n, 100) AS aliases_cap100, COUNT(*) AS films FROM ('+aliasPerFilm+') GROUP BY aliases_cap100 ORDER BY aliases_cap100 LIMIT 101',101,{aliases_cap100:INT,films:INT},{minRows:1,phase:'W',answers:'accumulated aliases per Film (histogram; 100 means 100 or more): placement input for the measured unit curve',classification:CLASS_W}),
 alias_heaviest_count:cell('SELECT ROW_NUMBER() OVER (ORDER BY n DESC, chars DESC, film_id) AS rank, n AS alias_count, chars AS alias_chars, max_len AS max_alias_len FROM ('+aliasPerFilm+') ORDER BY alias_count DESC, alias_chars DESC, film_id LIMIT 20',20,{rank:INT,alias_count:INT,alias_chars:INT,max_alias_len:INT},{minRows:1,phase:'W',answers:'the 20 Films with the most accumulated aliases (ranks only, no identifier leaves the database)',classification:CLASS_W}),
 alias_heaviest_chars:cell('SELECT ROW_NUMBER() OVER (ORDER BY chars DESC, n DESC, film_id) AS rank, n AS alias_count, chars AS alias_chars, max_len AS max_alias_len FROM ('+aliasPerFilm+') ORDER BY alias_chars DESC, alias_count DESC, film_id LIMIT 20',20,{rank:INT,alias_count:INT,alias_chars:INT,max_alias_len:INT},{minRows:1,phase:'W',answers:'the 20 Films with the most accumulated alias characters (the byte axis of the unit curve)',classification:CLASS_W}),
 redirect_histogram:cell('SELECT MIN(n, 50) AS fanin_cap50, COUNT(*) AS survivors FROM (SELECT f.id AS film_id, COUNT(r.from_id) AS n FROM film f LEFT JOIN film_redirect r ON r.to_film_id = f.id GROUP BY f.id) GROUP BY fanin_cap50 ORDER BY fanin_cap50 LIMIT 51',51,{fanin_cap50:INT,survivors:INT},{minRows:1,phase:'W',answers:'redirect fan-in per survivor Film (histogram; 50 means 50 or more): the closure axis of the owner-evidence proof',classification:CLASS_W}),
 redirect_heaviest:cell('SELECT ROW_NUMBER() OVER (ORDER BY n DESC, film_id) AS rank, n AS fanin FROM (SELECT f.id AS film_id, COUNT(r.from_id) AS n FROM film f LEFT JOIN film_redirect r ON r.to_film_id = f.id GROUP BY f.id) ORDER BY fanin DESC, film_id LIMIT 20',20,{rank:INT,fanin:INT},{minRows:1,phase:'W',answers:'the 20 survivors with the largest redirect fan-in (ranks only)',classification:CLASS_W}),
 owner_verified_histogram:cell("SELECT MIN(n, 50) AS rows_cap50, COUNT(*) AS links FROM (SELECT identity_link, COUNT(*) AS n FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'verified' AND identity_link IS NOT NULL GROUP BY identity_link) GROUP BY rows_cap50 ORDER BY rows_cap50 LIMIT 51",51,{rows_cap50:INT,links:INT},{minRows:1,phase:'W',answers:'verified owner rows per linked identity (histogram over links, 50 means 50 or more)',classification:CLASS_W}),
 owner_held_histogram:cell("SELECT MIN(n, 50) AS rows_cap50, COUNT(*) AS links FROM (SELECT identity_link, COUNT(*) AS n FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'held' AND identity_link IS NOT NULL GROUP BY identity_link) GROUP BY rows_cap50 ORDER BY rows_cap50 LIMIT 51",51,{rows_cap50:INT,links:INT},{minRows:1,phase:'W',answers:'held owner rows per linked identity (histogram over links): the reclassification envelope of one ordinary owner edit',classification:CLASS_W}),
 owner_held_by_link:cell("SELECT COUNT(*) AS held_unlinked, (SELECT COUNT(*) FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'held' AND identity_link IS NOT NULL) AS held_linked_rows FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'held' AND identity_link IS NULL",1,{held_unlinked:INT,held_linked_rows:INT},{minRows:1,phase:'W',answers:'held rows without a link (no Film can be affected) and held rows carrying a link',classification:CLASS_W}),
 owner_held_heaviest:cell("SELECT ROW_NUMBER() OVER (ORDER BY held_count DESC, verified_count DESC, identity_link) AS rank, held_count, verified_count FROM (SELECT identity_link, SUM(identity_state = 'held') AS held_count, SUM(identity_state = 'verified') AS verified_count FROM owner_review_entry WHERE kind = 'film' AND identity_link IS NOT NULL GROUP BY identity_link HAVING held_count > 0) ORDER BY held_count DESC, verified_count DESC, identity_link LIMIT 20",20,{rank:INT,held_count:INT,verified_count:INT},{minRows:1,phase:'W',answers:'the 20 links carrying the most held owner rows, with their verified rows (ranks only): the heaviest single reclassification',classification:CLASS_W}),
 owner_held_resolution:cteCell("WITH RECURSIVE walk(link, cur, depth) AS (SELECT DISTINCT identity_link, identity_link, 0 FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'held' AND identity_link IS NOT NULL UNION ALL SELECT w.link, r.to_film_id, w.depth + 1 FROM walk w JOIN film_redirect r ON r.from_id = w.cur WHERE w.depth < 8) SELECT (SELECT COUNT(DISTINCT identity_link) FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'held' AND identity_link IS NOT NULL) AS held_links, (SELECT COUNT(DISTINCT cur) FROM walk WHERE cur NOT IN (SELECT from_id FROM film_redirect) AND cur IN (SELECT id FROM film)) AS held_terminal_films, (SELECT COUNT(DISTINCT identity_link) FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'held' AND identity_link IS NOT NULL AND identity_link IN (SELECT id FROM film)) AS held_direct_films, (SELECT COUNT(DISTINCT link) FROM walk w WHERE NOT EXISTS (SELECT 1 FROM walk w2 WHERE w2.link = w.link AND w2.cur IN (SELECT id FROM film) AND w2.cur NOT IN (SELECT from_id FROM film_redirect))) AS held_unresolved_links",1,{held_links:INT,held_terminal_films:INT,held_direct_films:INT,held_unresolved_links:INT},{minRows:1,phase:'W',answers:'held links resolved through film_redirect (depth 8, the reader depth) to distinct terminal Films: the Film set one ordinary whole-set owner edit can reclassify at most',classification:CLASS_W}),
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
  if(rowsRead===null||duration===null)refusals.push('meta_missing:'+id);
  else{
   if(rowsRead>CAPS.rowsReadPerStatement)refusals.push('rows_read_cap:'+id+':'+rowsRead);
   if(duration>CAPS.msPerStatement)refusals.push('duration_cap:'+id+':'+Math.round(duration));
  }
  return {rows:first.results,rowsRead:rowsRead??0,duration:duration??0};
 }
 refusals.push('plain_rows_without_meta:'+id);
 return null;
}
function checkStatement(set,id,value,{refusals}){
 const spec=set.statements[id];
 const got=rowsOf(value,id,refusals);
 if(!got)return null;
 const out={rows:undefined,rowsRead:got.rowsRead,duration:got.duration};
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
  perStatement[id]={rowsRead:got.rowsRead,ms:Math.round(got.duration)};
  if(got.rows)rows[id]=got.rows;
 }
 if(rowsReadTotal>CAPS.rowsReadTotal)refusals.push('rows_read_total:'+rowsReadTotal);
 if(msTotal>CAPS.msTotal)refusals.push('duration_total:'+Math.round(msTotal));
 for(const id of set.order)if(rows[id])singleRules(detected,id,rows[id],stops);
 const ok=refusals.length===0&&stops.length===0;
 return {phase:detected,ok,refusals,stops,rows,totals:{rowsRead:rowsReadTotal,ms:Math.round(msTotal)},perStatement};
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
 const heldHist=rows.owner_held_histogram??[],verifiedHist=rows.owner_verified_histogram??[];
 const resolution=rows.owner_held_resolution?.[0]??null,byLink=rows.owner_held_by_link?.[0]??null;
 return {
  phase:'W',
  catalog:rows.catalog_counts?.[0]??null,
  aliasesPerFilm:{films:histTotal(aliasHist,'films'),p50:percentile(aliasHist,'aliases_cap100','films',0.5),p95:percentile(aliasHist,'aliases_cap100','films',0.95),p99:percentile(aliasHist,'aliases_cap100','films',0.99),capBucket:100},
  heaviestByCount:(rows.alias_heaviest_count??[]).map(placeOnCurve),
  heaviestByChars:(rows.alias_heaviest_chars??[]).map(placeOnCurve),
  redirectFanin:{survivors:histTotal(faninHist,'survivors'),p99:percentile(faninHist,'fanin_cap50','survivors',0.99),maxFanin:rows.redirect_heaviest?.[0]?.fanin??null,capBucket:50},
  ownerRowsPerLink:{verifiedLinks:histTotal(verifiedHist,'links'),verifiedP99:percentile(verifiedHist,'rows_cap50','links',0.99),heldLinks:histTotal(heldHist,'links'),heldP99:percentile(heldHist,'rows_cap50','links',0.99)},
  ownerHeldEnvelope:{
   heldUnlinked:byLink?.held_unlinked??null,heldLinkedRows:byLink?.held_linked_rows??null,
   heldLinks:resolution?.held_links??null,heldTerminalFilms:resolution?.held_terminal_films??null,heldDirectFilms:resolution?.held_direct_films??null,heldUnresolvedLinks:resolution?.held_unresolved_links??null,
   heaviestLinkHeld:rows.owner_held_heaviest?.[0]?.held_count??null,
   note:'held_terminal_films is the distinct Film set reachable from every currently held linked key through film_redirect (depth 8): an upper envelope for the Films one ordinary whole-set owner edit reclassifies, before per-edit filtering; held_unresolved_links resolve to no Film today',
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
  plans[id]={
   rows:details.length,
   scansTermTable:details.some(d=>/^SCAN film_search_term\b/.test(d)&&!d.includes('USING INDEX')),
   tempSort:details.some(d=>d.includes('USE TEMP B-TREE')),
   details,
  };
 }
 return {
  phase:'R',coverage,classCounts:counts,
  gramHotSurvival:counts&&counts.gram_hot_films>0?{driverFilms:counts.gram_hot_films,nameLikeFilms:counts.gram_hot_name_like_films}:null,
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
  console.error('usage: emit-sql W|R | verify <results.json> [W|R] | summarize <results.json> [W|R]');
  return 2;
 }catch(error){
  if(error&&error.code==='ENOENT')console.error('file not found: '+String(args[0]));
  else console.error(JSON.stringify({ok:false,error:String(error?.message??error)}));
  return 1;
 }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=main(process.argv.slice(2));
