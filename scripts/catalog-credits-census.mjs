#!/usr/bin/env node
// AIR-962 (ADR 0244 D8b-pre): the OFFLINE full-credits parity census of the Catalog Enrichment C1 plan against the stored canonical Film credits, and its sanitized evidence contract.
// It is the single census AIR-817 (D8b) later executes and AIR-897 (X2, observation envelope section 3) consumes; there is no second sweep.
//
// What it measures, per canonical Film (redirect sources excluded): the CURRENT C1 `credits` plan (the persisted `expected_json` chunk rows of `catalog_enrichment_state`, superseded slots
// excluded) against `film_person_credit`, as the full supported (person_id, role) set (never a UI cap, never "one slot complete"), with redirects resolved through `person_redirect`.
// Typed absence and plan gaps are reported apart from "no plan yet" and "plan incomplete"; a result that cannot be trusted is `unknown`, never a guess.
//
// SAFE BY CONSTRUCTION. Nothing in `src/` imports this file (it is not bundled and no route, Workflow or scheduled path reaches it). The engine talks to a reader it is GIVEN; every statement it
// issues is one pinned SELECT/WITH text (`assertReadOnly` refuses anything else before it leaves the process). The reader delivered here opens a LOCAL sqlite replica read-only. The production
// reader is scripts/catalog-credits-census-production.mjs (dormant: merging it authorizes nothing). `--status` pins THIS file and THESE statements only; the production operator pins the adapter.
//
//   node scripts/catalog-credits-census.mjs --status                     the pinned statements, their digest and the operator digest (no database)
//   node scripts/catalog-credits-census.mjs --sqlite FILE --estimate     the pre-read and the statement budget of a run (read-only)
//   node scripts/catalog-credits-census.mjs --sqlite FILE [--page-size N] [--report-file NEW_FILE]   the census over a local replica; prints the sanitized report
//
// Observation levels. A reader without a snapshot is `observed` at best: a page is accepted only when two collects of it are identical row for row (keys, plan rows, credit rows, anchor facts and the person_redirect rows used),
// every row is checked to belong to the requested Films and to be unique by its real key, and the cohort count (Films at or below the pinned high water that are not redirect sources) must be equal at the start, in the Films read and
// at the end; equal counts do NOT prove equal membership there. Only the local-replica CLI, which refuses WAL/journal files and hashes the bytes at the start and the end, runs at `immutable_replica` and may report `consistent`.
// Anything short of a complete, unmoved, fully accounted read is `unknown` or `stop`, stated; nothing is certified from a read that could not be bound.
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {CHUNK_SIZE,expectedDigest,namespaceOf,Plan} from '../src/catalog-enrichment-plan.js';
import {renderSql} from './d1-adapter.mjs';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/catalog-credits-census.mjs');
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const operatorSha256=(bytes=fs.readFileSync(OPERATOR_PATH))=>sha256(bytes);
export const CENSUS_VERSION=2;
export const PAGE_SIZE=100;
export const PAGE_SIZE_CAP=200;
export const MAX_PAGE_ATTEMPTS=2;       // a page whose two collects differ is collected again once; still different it is `moved_unresolved`. A bounded retry never turns unproved coverage into proof
export const FIELD_BYTES=65536;         // a stored expected_json/gaps_json/film_json fact longer than this is NOT transferred (SQL guard) and stops the run: typed stop, never truncation
export const MAX_RESPONSE_BYTES=4<<20;  // serialized UTF-8 bytes of one statement's answer, checked on receipt; over it the run stops (a client-side bound: it does not stop the database from reading)
export const ID_BATCH=500;              // person ids per person_redirect statement
export const REDIRECT_HOPS=4;           // person_redirect chain hops followed per page; a chain still redirecting after that makes the Film `unknown`
const ROLES=['director','actor'];
const GAP_NAME=/^[a-z][a-z0-9_]{0,59}$/;

export class CensusStop extends Error{constructor(reason,details={}){super(reason);this.name='CensusStop';this.reason=reason;this.details=details;}}

// ---- the pinned statements: the ONLY text this operator sends. Parameters are bound, never interpolated. ----
const FILM_NOT_REDIRECTED="NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)";
const BYTES=column=>`length(CAST(${column} AS BLOB))`;                    // UTF-8 bytes, not characters: SQLite length(TEXT) counts characters
const GUARD=column=>`CASE WHEN ${BYTES(column)}>${FIELD_BYTES} THEN NULL ELSE ${column} END`;
export const READ_STATEMENTS=Object.freeze({
 marker:"SELECT mode,cutover,generation FROM film_person_authority WHERE id=1",
 catchup:"SELECT closed_at,last_residual FROM catalog_enrichment_catchup WHERE id=1",
 pre:"SELECT (SELECT MAX(id) FROM film) AS high_water,(SELECT COUNT(*) FROM film_redirect) AS film_redirects",
 // the cohort: canonical Films (not redirect sources) at or below the pinned high water, counted at the start and again at the end; Films above it are counted apart. No timestamp or revision is used to classify a Film.
 cohort:`SELECT (SELECT COUNT(*) FROM film f WHERE f.id<=? AND ${FILM_NOT_REDIRECTED}) AS cohort,(SELECT COUNT(*) FROM film f WHERE f.id>? AND ${FILM_NOT_REDIRECTED}) AS beyond`,
 keys:`SELECT f.id AS id FROM film f WHERE f.id>? AND f.id<=? AND ${FILM_NOT_REDIRECTED} ORDER BY f.id LIMIT ?`,
 state:`SELECT film_id,part,source,slot,status,reason,source_version,refresh_epoch,plan_epoch,anchor,${GUARD('expected_json')} AS expected_json,${BYTES('expected_json')} AS expected_bytes,${GUARD('gaps_json')} AS gaps_json,${BYTES('gaps_json')} AS gaps_bytes,${GUARD("json_extract(film_json,'$.applicable')")} AS applicable_json,${BYTES("json_extract(film_json,'$.applicable')")} AS applicable_bytes,${GUARD("json_extract(film_json,'$.anchors')")} AS anchors_json,${BYTES("json_extract(film_json,'$.anchors')")} AS anchors_bytes,json_extract(film_json,'$.anchorDigest') AS anchor_digest FROM catalog_enrichment_state WHERE film_id IN (SELECT value FROM json_each(?)) AND part IN ('film','credits') ORDER BY film_id,part,source,slot LIMIT ?`,
 credits:"SELECT film_id,person_id,role FROM film_person_credit WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id,role,person_id LIMIT ?",
 // the producer's own anchor facts (catalog-enrichment-producer.js, anchorRows): every trusted tmdb/letterboxd row of the Film with its other-owner and standing-retirement flags, fed to the same pure Plan.computeAnchors
 anchors:"SELECT e.film_id AS film_id,e.scheme AS scheme,e.value AS value,e.trusted AS trusted,e.conflicting AS conflicting,EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme=e.scheme AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AS other_owner,EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE e.scheme='tmdb' AND r.film_id=e.film_id AND r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)) AS retired FROM film_external_id e WHERE e.film_id IN (SELECT value FROM json_each(?)) AND e.scheme IN ('letterboxd','tmdb') AND e.trusted=1 ORDER BY e.film_id,e.scheme,e.value LIMIT ?",
 redirects:"SELECT from_id,to_person_id FROM person_redirect WHERE from_id IN (SELECT value FROM json_each(?)) ORDER BY from_id"
});
export const statementsDigest=()=>sha256(JSON.stringify(Object.entries(READ_STATEMENTS)));
const SELECT_ONLY=/^\s*(SELECT|WITH)\b/i;
export function assertReadOnly(sql){
 const text=String(sql);
 const bare=text.replace(/'(?:[^']|'')*'/g,"''").trim().replace(/;$/,'');
 if(!SELECT_ONLY.test(bare)||bare.includes(';')||/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX)\b/i.test(bare))throw new CensusStop('statement_not_read_only',{});
 return text;
}
// Per-page row caps (a statement never returns more than cap+1 rows, and a page over a cap STOPS the run instead of truncating): proportional to the page size. Provisional safety bounds, owner-tunable at authorization.
export const pageCaps=pageSize=>({state:pageSize*40,credits:pageSize*50,anchors:pageSize*8,personIds:pageSize*100});
// An upper bound of the statements a run may send, a function of the cohort size and the page size only: it caps REQUESTS; rows and ids per page are capped separately by `pageCaps`.
export function statementBudget(cohort,pageSize=PAGE_SIZE){
 const caps=pageCaps(pageSize),pages=Math.max(1,Math.ceil(cohort/pageSize))+1;
 const redirectMax=(REDIRECT_HOPS+1)*Math.ceil(caps.personIds/ID_BATCH);
 const perCollect=3+redirectMax;                                       // state, credits, anchors, redirect batches
 const perAttempt=2+2*perCollect;                                      // keys twice, the data twice (double collect)
 const perPage=perAttempt*MAX_PAGE_ATTEMPTS;
 return {pages,perPage,perAttempt,redirectBatchesMax:redirectMax,maxAttempts:MAX_PAGE_ATTEMPTS,caps,maxStatements:6+pages*perPage};
}

// ---- closed vocabularies: only these names may become a report key; anything else is a typed `other` ----
const SOURCES_OK=['letterboxd','tmdb'];
const TYPED_NA=['other_credit_source','source_not_applicable','credits_namespace_not_applicable'];   // producer outcomes that settle a credits row with no plan
const GAP_OTHER_NAMESPACE='credits_other_namespace';
const GAPS_OK=['name_only_credit','directors_not_recognized',GAP_OTHER_NAMESPACE];
const SLOT_STATUSES=['complete','due','deferred_repair','needs_attention'];
const PENDING=['active','due','deferred_repair','needs_attention'];
const PENDING_ORDER=['needs_attention','deferred_repair','due','active'];
const isSuperseded=row=>row.status==='not_applicable'&&row.reason==='superseded_plan';

// ---- pure per-Film classification ----
const parseJson=text=>{if(text==null)return {ok:true,value:null};try{return {ok:true,value:JSON.parse(text)};}catch{return {ok:false,value:null};}};
// The gap list the producer copies to EACH slot (:547/:553): validated against the closed vocabulary; one canonical form per slot so the copies can be reconciled. Names never leave this function except to be counted.
function normalizeGaps(text){
 const parsed=parseJson(text);
 if(!parsed.ok||(parsed.value!==null&&!Array.isArray(parsed.value)))return null;
 const entries=[];
 for(const entry of parsed.value||[]){
  const name=typeof entry==='string'?entry:entry&&typeof entry==='object'&&!Array.isArray(entry)?entry.gap:undefined;
  if(typeof name!=='string')return null;
  entries.push([GAPS_OK.includes(name)?name:'other_gap',typeof entry==='object'&&entry.name!=null?String(entry.name):null]);
 }
 entries.sort((a,b)=>JSON.stringify(a)<JSON.stringify(b)?-1:1);
 return entries;
}
const mapGaps=entries=>({names:[...new Set(entries.map(entry=>entry[0]))].sort(),nameOnly:entries.filter(entry=>entry[0]==='name_only_credit').length});

// Judge the credits plan of ONE Film from the rows read. Pure; async only for the SHA-256 of the plan.
// input: {filmRow:{status,reason,applicable_json,anchors_json}|null, slots:[credits state rows], credits:[{person_id,role}], anchors:[{scheme,value}] (trusted, non-conflicting external ids), resolve:(personId)=>{id,unresolved}}
// -> {klass, reason, source, gaps, nameOnly, plan, pairs}
export async function classifyFilm({filmRow,slots,credits,anchors=[],resolve}){
 const out={klass:null,reason:null,source:null,gaps:[],nameOnly:0,plan:null,pairs:null};
 const done=(klass,reason=null)=>{out.klass=klass;out.reason=reason;return out;};
 if(filmRow&&filmRow.status==='identity_disagreement')return done('identity_conflict');
 if(!slots.length)return done('no_plan');
 const live=slots.filter(row=>!isSuperseded(row));
 out.plan={superseded:slots.length-live.length,slotsLive:live.length};
 if(!live.length)return done('plan_incomplete','only_superseded');
 if(live.some(row=>!SOURCES_OK.includes(row.source)))return done('plan_incomplete','source_not_credit_source');
 const withPlan=live.filter(row=>row.expected_json!=null&&row.status!=='not_applicable');
 // ---- no expected set anywhere: pending work, a typed outcome, or a defect, never merged ----
 if(!withPlan.length){
  const pending=live.filter(row=>PENDING.includes(row.status));
  if(pending.length)return done('pending_no_expected',PENDING_ORDER.find(status=>pending.some(row=>row.status===status)));
  const kinds=live.map(row=>row.status==='not_applicable'&&TYPED_NA.includes(row.reason)?'na':row.status==='complete_with_gaps'&&row.reason===GAP_OTHER_NAMESPACE?'gap':'untyped');
  if(kinds.includes('untyped'))return done('plan_incomplete','untyped_outcome');
  const typed=live.map(row=>normalizeGaps(row.gaps_json));
  if(typed.includes(null))return done('plan_incomplete','gaps_malformed');
  const names=new Set(typed.flatMap(entries=>mapGaps(entries).names));
  out.gaps=[...names].sort();
  if(kinds.includes('gap'))return done('typed_gap',GAP_OTHER_NAMESPACE);
  return done('no_credit_source',TYPED_NA.filter(reason=>live.some(row=>row.reason===reason)).join('+'));
 }
 // ---- an expected set exists: it must be one coherent plan ----
 const sources=new Set(withPlan.map(row=>row.source));
 if(sources.size!==1)return done('plan_incomplete','multiple_sources');
 const source=[...sources][0];out.source=source;
 const rest=live.filter(row=>!withPlan.includes(row));
 if(rest.some(row=>row.source===source))return done('plan_incomplete','live_row_without_expected_set');
 let siblingPending=false;
 for(const row of rest){
  if(row.status==='not_applicable'&&TYPED_NA.includes(row.reason))continue;      // the other credit source, settled
  if(PENDING.includes(row.status)){siblingPending=true;continue;}
  return done('plan_incomplete','contradictory_rows');                           // a complete or typed-gap row of ANOTHER source beside a plan
 }
 const parsed=withPlan.map(row=>({row,expected:parseJson(row.expected_json)}));
 if(parsed.some(entry=>!entry.expected.ok||!entry.expected.value||typeof entry.expected.value!=='object'||!Array.isArray(entry.expected.value.items)))return done('plan_incomplete','expected_unreadable');
 if(withPlan.some(row=>!SLOT_STATUSES.includes(row.status)))return done('plan_incomplete','slot_status_unexpected');
 const ordered=parsed.sort((a,b)=>a.row.slot-b.row.slot);
 const digests=new Set(ordered.map(entry=>entry.expected.value.digest)),totals=new Set(ordered.map(entry=>entry.expected.value.total));
 if(digests.size!==1||totals.size!==1)return done('plan_incomplete','slots_disagree');
 const total=[...totals][0],digest=[...digests][0];
 if(!Number.isInteger(total)||total<1||ordered.length!==total||ordered.some((entry,index)=>entry.row.slot!==index))return done('plan_incomplete','slots_not_contiguous');
 if(ordered.some((entry,index)=>entry.expected.value.items.length>CHUNK_SIZE||(index<total-1&&entry.expected.value.items.length!==CHUNK_SIZE)))return done('plan_incomplete','chunk_shape');
 const items=[];
 for(const entry of ordered)for(const item of entry.expected.value.items){
  if(!Array.isArray(item)||typeof item[0]!=='string'||!ROLES.includes(item[1]))return done('plan_incomplete','expected_item_invalid');
  items.push({personId:item[0],role:item[1]});
 }
 if(new Set(items.map(item=>item.personId+'|'+item.role)).size!==items.length)return done('plan_incomplete','expected_duplicate_pair');
 if(items.some(item=>namespaceOf(item.personId)!==(source==='tmdb'?'tmdb':'letterboxd')))return done('plan_incomplete','expected_namespace_mismatch');
 if(await expectedDigest(items)!==digest)return done('plan_incomplete','digest_mismatch');
 const versions=new Set(withPlan.map(row=>row.source_version??null));
 if(versions.size>1)return done('plan_incomplete','source_version_mixed');
 // the gap list is copied to every slot: reconcile the copies and count ONCE per plan
 const copies=ordered.map(entry=>normalizeGaps(entry.row.gaps_json));
 if(copies.includes(null))return done('plan_incomplete','gaps_malformed');
 if(new Set(copies.map(entries=>JSON.stringify(entries))).size>1)return done('plan_incomplete','gaps_diverge');
 const gapInfo=mapGaps(copies[0]);out.gaps=gapInfo.names;out.nameOnly=gapInfo.nameOnly;
 const epochs=new Set(withPlan.map(row=>row.refresh_epoch));
 const pending=withPlan.filter(row=>row.status!=='complete').length;
 out.plan={...out.plan,source,total,expectedPairs:items.length,digestVerified:true,sourceVersionPresent:[...versions][0]!=null,refreshEpochMixed:epochs.size>1,pendingSlots:pending};
 // ---- the pair comparison, through person_redirect (a chain longer than the hop cap is unknown, never a guess) ----
 let unresolved=false,redirected=0;
 const norm=personId=>{const hit=resolve(personId);if(hit.unresolved)unresolved=true;if(hit.id!==personId)redirected++;return hit.id;};
 const expected=new Set(items.map(item=>norm(item.personId)+'|'+item.role));
 const actual=new Set(credits.map(row=>norm(row.person_id)+'|'+row.role));
 if(unresolved)return done('unknown','redirect_unresolved');
 const wanted=source==='tmdb'?'tmdb':'letterboxd',spaceOf=key=>namespaceOf(key.split('|')[0]);
 const missing=[...expected].filter(key=>!actual.has(key)),extra=[...actual].filter(key=>!expected.has(key));
 const byRole=(list,role)=>list.filter(key=>key.endsWith('|'+role)).length;
 out.pairs={expected:expected.size,actual:actual.size,matched:expected.size-missing.length,missing:missing.length,extra:extra.length,
  missingByRole:{director:byRole(missing,'director'),actor:byRole(missing,'actor')},extraByRole:{director:byRole(extra,'director'),actor:byRole(extra,'actor')},
  extraSameNamespace:extra.filter(key=>spaceOf(key)===wanted).length,extraOtherNamespace:extra.filter(key=>spaceOf(key)!==wanted).length,redirected};
 // ---- currentness: a coherent plan is not by itself a CURRENT plan. The anchors and the applicable sources are re-derived with the producer's own pure Plan.computeAnchors / applicableSources over the bounded facts read; ----
 // ---- a predicate that cannot be proved from those facts is `plan_unproven`, never `plan_current`. No version/epoch relation is invented. ----
 if(pending)return done('plan_resumable','slot_pending');
 if(!filmRow)return done('plan_unproven','film_row_absent');
 if(filmRow.reason==='check_anchors')return done('plan_unproven','anchor_check_pending');          // the producer keeps this marker until the rows are re-planned
 if(filmRow.status!=='active')return done('plan_unproven','film_row_not_active');
 const applicable=parseJson(filmRow.applicable_json),recorded=parseJson(filmRow.anchors_json);
 if(!applicable.ok||!Array.isArray(applicable.value)||!recorded.ok||!recorded.value||typeof recorded.value!=='object')return done('plan_unproven','anchor_facts_not_recorded');
 if(!applicable.value.includes(source))return done('plan_stale','source_not_applicable_now');
 const slotAnchors=new Set(withPlan.map(row=>row.anchor??null));
 if(slotAnchors.size!==1||[...slotAnchors][0]==null)return done('plan_unproven','plan_anchor_not_recorded');
 const planAnchor=String([...slotAnchors][0]);
 const rows=anchors.map(row=>({scheme:row.scheme,value:row.value,trusted:row.trusted,conflicting:row.conflicting,otherOwner:!!Number(row.other_owner),retired:!!Number(row.retired)}));
 const now=Plan.computeAnchors(rows),applicableNow=Plan.applicableSources(now);
 if(!now[source]){
  const mine=rows.filter(row=>row.scheme===source&&Number(row.trusted)===1);
  return done('plan_stale',!mine.length?'anchor_removed':mine.some(row=>row.retired)?'anchor_retired':mine.some(row=>row.otherOwner)?'anchor_other_owner':'anchor_not_held');
 }
 if(String(now[source].value)!==planAnchor)return done('plan_stale','anchor_changed');
 if(String(recorded.value[source]??'')!==planAnchor)return done('plan_unproven','anchor_record_differs');
 if(typeof filmRow.anchor_digest!=='string'||!filmRow.anchor_digest)return done('plan_unproven','anchor_digest_not_recorded');
 if(filmRow.anchor_digest!==await Plan.anchorDigest(now))return done('plan_stale','anchor_set_changed');
 if([...applicable.value].sort().join()!==[...applicableNow].sort().join())return done('plan_stale','applicability_changed');
 if(Plan.creditSource(credits.map(row=>row.person_id),applicableNow,{publishedSource:source}).source!==source)return done('plan_unproven','credit_source_not_rederivable');   // ADR 0269 Decision 4: mixed extras keep the published plan source
 if(!out.plan.sourceVersionPresent)return done('plan_unproven','source_version_absent');
 if(siblingPending)return done('plan_unproven','sibling_pending');
 return done('plan_current');
}

// ---- the aggregate (counts only; every key is a name from a closed vocabulary or a class this module defines) ----
const emptyPairs=()=>({films:0,expected:0,actual:0,matched:0,missing:0,extra:0,filmsExact:0,filmsWithMissing:0,filmsWithExtra:0,missingByRole:{director:0,actor:0},extraByRole:{director:0,actor:0},extraSameNamespace:0,extraOtherNamespace:0,redirected:0});
export function newAggregate(){return {byClass:{},byPlanClassSource:{},gaps:{},gapFilms:0,nameOnlyCredits:0,pairsByClass:{},planIdentity:{filmsWithPlan:0,digestVerified:0,sourceVersionPresent:0,refreshEpochMixed:0,totalSlotsHistogram:{},supersededSlotsExcluded:0,pendingSlotFilms:0}};}
const bump=(map,key,by=1)=>{map[key]=(map[key]||0)+by;};
export function addFilm(aggregate,result){
 bump(aggregate.byClass,result.klass);
 if(result.reason)bump(aggregate.byClass,result.klass+':'+result.reason);
 if(result.source)bump(aggregate.byPlanClassSource,result.klass+'/'+result.source);
 if(result.gaps.length){aggregate.gapFilms++;for(const name of result.gaps)bump(aggregate.gaps,name);}
 aggregate.nameOnlyCredits+=result.nameOnly;
 if(result.plan)aggregate.planIdentity.supersededSlotsExcluded+=result.plan.superseded||0;
 if(result.pairs){
  const plan=aggregate.planIdentity;plan.filmsWithPlan++;if(result.plan.digestVerified)plan.digestVerified++;if(result.plan.sourceVersionPresent)plan.sourceVersionPresent++;if(result.plan.refreshEpochMixed)plan.refreshEpochMixed++;if(result.plan.pendingSlots)plan.pendingSlotFilms++;
  bump(plan.totalSlotsHistogram,String(result.plan.total));
  const slot=aggregate.pairsByClass[result.klass+'/'+result.source]??=emptyPairs(),p=result.pairs;
  slot.films++;for(const key of ['expected','actual','matched','missing','extra','extraSameNamespace','extraOtherNamespace','redirected'])slot[key]+=p[key];
  for(const role of ROLES){slot.missingByRole[role]+=p.missingByRole[role];slot.extraByRole[role]+=p.extraByRole[role];}
  if(!p.missing&&!p.extra)slot.filmsExact++;if(p.missing)slot.filmsWithMissing++;if(p.extra)slot.filmsWithExtra++;
 }
}

// ---- the engine ----
const groupBy=(rows,field)=>{const grouped=new Map();for(const row of rows){const list=grouped.get(row[field]);if(list)list.push(row);else grouped.set(row[field],[row]);}return grouped;};
export async function runCensus({read,now=()=>new Date().toISOString(),pageSize=PAGE_SIZE,maxStatements=null,maxResponseBytes=MAX_RESPONSE_BYTES,snapshotLevel='observed',hooks={}}){
 if(!Number.isInteger(pageSize)||pageSize<1||pageSize>PAGE_SIZE_CAP)throw new CensusStop('page_size_out_of_range',{pageSize});
 if(maxStatements!==null&&(!Number.isInteger(maxStatements)||maxStatements<1))throw new CensusStop('max_statements_invalid',{maxStatements});
 if(!Number.isInteger(maxResponseBytes)||maxResponseBytes<1)throw new CensusStop('max_response_bytes_invalid',{maxResponseBytes});
 if(snapshotLevel!=='observed'&&snapshotLevel!=='immutable_replica')throw new CensusStop('snapshot_level_invalid',{snapshotLevel});
 const caps=pageCaps(pageSize);
 const counters={statements:0,rowsReturned:0,bytesReturned:0,rowsRead:0,rowsReadMeasured:0,byKind:{}};
 let budget=maxStatements??Infinity;               // an authorization's cap applies from the FIRST statement; the computed budget can only lower it once the cohort is known
 const query=async(kind,params=[])=>{
  const sql=assertReadOnly(READ_STATEMENTS[kind]);
  if(counters.statements>=budget)throw new CensusStop('statement_budget_exceeded',{statements:counters.statements,budget});
  counters.statements++;counters.byKind[kind]=(counters.byKind[kind]||0)+1;
  const answer=await read(sql,params);
  const rows=Array.isArray(answer)?answer:answer?.results;
  if(!Array.isArray(rows))throw new CensusStop('read_malformed',{kind});
  counters.rowsReturned+=rows.length;
  const bytes=Buffer.byteLength(JSON.stringify(rows),'utf8');counters.bytesReturned+=bytes;
  if(bytes>maxResponseBytes)throw new CensusStop('response_bytes_exceeded',{kind,limit:maxResponseBytes});
  const meta=Array.isArray(answer)?null:answer.meta;
  if(meta){
   if(meta.changes>0||meta.rows_written>0)throw new CensusStop('read_reported_writes',{kind});
   // a measurement counts only when it is a real nonnegative number; null, '', negative, NaN or a string is NOT measured (never zero)
   if(typeof meta.rows_read==='number'&&Number.isFinite(meta.rows_read)&&meta.rows_read>=0){counters.rowsReadMeasured++;counters.rowsRead+=meta.rows_read;}
  }
  return rows;
 };
 // one retry of a failed statement; a second failure is a failed read (null), never an empty answer
 const guarded=async(kind,params)=>{try{return await query(kind,params);}catch(error){if(error instanceof CensusStop)throw error;try{return await query(kind,params);}catch(again){if(again instanceof CensusStop)throw again;return null;}}};
 const startedAt=now();
 // -- start: authority and the cohort (a closed or missing authority is a STOP before any page) --
 const markerStart=(await query('marker'))[0];
 if(!markerStart)throw new CensusStop('authority_marker_missing');
 if(markerStart.mode!=='d1'||markerStart.cutover!=='open')throw new CensusStop('authority_not_open',{mode:markerStart.mode,cutover:markerStart.cutover});
 const catchupRows=await query('catchup').catch(error=>{if(error instanceof CensusStop)throw error;return null;});
 const catchup=catchupRows==null?{state:'unknown',lastResidual:null}:!catchupRows.length?{state:'absent',lastResidual:null}:{state:catchupRows[0].closed_at?'closed':'open',lastResidual:catchupRows[0].last_residual==null?null:Number(catchupRows[0].last_residual)};
 const pre=(await query('pre'))[0];
 if(!pre)throw new CensusStop('read_malformed',{kind:'pre'});
 const highWater=pre.high_water==null?'':String(pre.high_water);
 const cohortAt=async()=>{const row=(await query('cohort',[highWater,highWater]))[0];if(!row)throw new CensusStop('read_malformed',{kind:'cohort'});return {cohort:Number(row.cohort),beyond:Number(row.beyond)};};
 const start=await cohortAt();
 budget=Math.min(statementBudget(start.cohort,pageSize).maxStatements,maxStatements??Infinity);
 const aggregate=newAggregate();
 const acct={pages:0,cohortSeen:0,classified:0,unstableRetries:0,movedUnresolved:0,readFailed:0,unknownFilms:0,halted:false};
 const ownership=(rows,ids,kind,keyOf)=>{const seen=new Set();for(const row of rows){if(!ids.has(row.film_id))throw new CensusStop('row_ownership_violation',{kind});const key=keyOf(row);if(seen.has(key))throw new CensusStop('row_duplicate',{kind});seen.add(key);}};
 // -- the data of one page, collected once: plan rows, credit rows, trusted anchors and the person_redirect rows those need (a bounded number of rounds, in bounded batches) --
 async function collectData(ids){
  const param=JSON.stringify(ids),idSet=new Set(ids);
  const state=await guarded('state',[param,caps.state+1]),credits=await guarded('credits',[param,caps.credits+1]),anchors=await guarded('anchors',[param,caps.anchors+1]);
  if(!state||!credits||!anchors)return null;
  for(const [kind,rows,cap] of [['state',state,caps.state],['credits',credits,caps.credits],['anchors',anchors,caps.anchors]])if(rows.length>cap)throw new CensusStop('page_row_cap_exceeded',{kind,cap});
  // the requested membership and the uniqueness of the real keys are validated, not just the counts
  ownership(state,idSet,'state',row=>[row.film_id,row.part,row.source,row.slot].join('\u0000'));
  for(const row of state){
   if(row.part!=='film'&&row.part!=='credits')throw new CensusStop('row_ownership_violation',{kind:'state_part'});
   for(const field of ['expected_bytes','gaps_bytes','applicable_bytes','anchors_bytes'])if(row[field]!=null&&Number(row[field])>FIELD_BYTES)throw new CensusStop('payload_field_too_large',{field,limit:FIELD_BYTES});
  }
  ownership(credits,idSet,'credits',row=>[row.film_id,row.person_id,row.role].join('\u0000'));
  ownership(anchors,idSet,'anchors',row=>[row.film_id,row.scheme,row.value].join('\u0000'));
  const needed=new Set(credits.map(row=>row.person_id));
  for(const row of state)if(row.part==='credits'&&row.expected_json){const parsed=parseJson(row.expected_json);if(parsed.ok&&parsed.value&&Array.isArray(parsed.value.items))for(const item of parsed.value.items)if(Array.isArray(item)&&typeof item[0]==='string')needed.add(item[0]);}
  if(needed.size>caps.personIds)throw new CensusStop('page_row_cap_exceeded',{kind:'person_ids',cap:caps.personIds});
  const redirects=[];let frontier=[...needed].sort();const seen=new Set(frontier);
  for(let hop=0;hop<=REDIRECT_HOPS&&frontier.length;hop++){      // one round more than the cap, so a chain of exactly the cap length is seen to END
   const next=[];
   for(let at=0;at<frontier.length;at+=ID_BATCH){
    const batch=frontier.slice(at,at+ID_BATCH),rows=await guarded('redirects',[JSON.stringify(batch)]);
    if(!rows)return null;
    const asked=new Set(batch),from=new Set();
    for(const row of rows){if(!asked.has(row.from_id)||from.has(row.from_id))throw new CensusStop('row_ownership_violation',{kind:'redirects'});from.add(row.from_id);redirects.push([row.from_id,row.to_person_id]);if(!seen.has(row.to_person_id)){seen.add(row.to_person_id);next.push(row.to_person_id);}}
   }
   frontier=next.sort();
  }
  return {state,credits,anchors,redirects,unexplored:frontier};
 }
 async function collectPage(cursor,attempt){
  const keys=await guarded('keys',[cursor,highWater,pageSize]);
  if(!keys)return {failed:true};
  if(keys.length>pageSize)throw new CensusStop('page_row_cap_exceeded',{kind:'keys',cap:pageSize});
  let last=cursor;
  for(const row of keys){if(typeof row.id!=='string'||row.id<=last||row.id>highWater)throw new CensusStop('keys_not_monotonic');last=row.id;}
  if(hooks.afterKeys)await hooks.afterKeys({page:acct.pages+1,attempt,ids:keys.map(row=>row.id)});
  const ids=keys.map(row=>row.id);
  const data=ids.length?await collectData(ids):{state:[],credits:[],anchors:[],redirects:[],unexplored:[]};
  if(!data)return {failed:true};
  return {keys,ids,data,fingerprint:JSON.stringify([ids,data])};
 }
 // a page is accepted only when two collects of it are IDENTICAL row for row (keys, plan rows, credit rows, anchors and the redirect rows used). This is an OBSERVATIONAL witness, not a snapshot
 async function readStablePage(cursor){
  let lastA=null;
  for(let attempt=1;attempt<=MAX_PAGE_ATTEMPTS;attempt++){
   const a=await collectPage(cursor,attempt);if(a.failed)return {failed:true};
   const b=await collectPage(cursor,attempt);if(b.failed)return {failed:true};
   if(a.fingerprint===b.fingerprint)return {ok:true,...a};
   acct.unstableRetries++;lastA=a;
  }
  return {unstable:true,...lastA};
 }
 const classify=async(page)=>{
  const {state,credits,anchors,redirects,unexplored}=page.data;
  const map=new Map(redirects),open=new Set(unexplored);
  const resolve=personId=>{let id=personId,hops=0;while(map.has(id)){if(++hops>REDIRECT_HOPS)return {id,unresolved:true};id=map.get(id);}return {id,unresolved:open.has(id)};};
  const states=groupBy(state,'film_id'),stored=groupBy(credits,'film_id'),ext=groupBy(anchors,'film_id');
  for(const id of page.ids){
   const mine=states.get(id)||[];
   const result=await classifyFilm({filmRow:mine.find(row=>row.part==='film')||null,slots:mine.filter(row=>row.part==='credits'),credits:stored.get(id)||[],anchors:ext.get(id)||[],resolve});
   addFilm(aggregate,result);acct.classified++;if(result.klass==='unknown')acct.unknownFilms++;
  }
 };
 let cursor='',complete=false;
 for(;;){
  const page=await readStablePage(cursor);
  if(page.failed){acct.readFailed++;break;}
  if(page.unstable){acct.movedUnresolved+=Math.max(1,page.ids.length);acct.halted=true;break;}   // an unstable page gives no reliable cursor: the walk stops here and the coverage is unaccounted, never guessed
  if(!page.keys.length){complete=true;break;}
  acct.pages++;acct.cohortSeen+=page.ids.length;
  cursor=page.ids[page.ids.length-1];
  await classify(page);
 }
 // the closing read runs for EVERY run, an empty one included (unless a failed read already ended the walk)
 const end=await cohortAt();
 const markerEnd=(await query('marker'))[0]||null;
 const reasons=[];
 if(!markerEnd||markerEnd.mode!==markerStart.mode||markerEnd.cutover!==markerStart.cutover||Number(markerEnd.generation)!==Number(markerStart.generation))reasons.push('marker_changed');
 if(acct.readFailed)reasons.push('read_failed');
 if(acct.movedUnresolved)reasons.push('moved_unresolved');
 if(acct.unknownFilms)reasons.push('films_unknown');
 // coverage: the cohort at the start, the Films read (each key once, in order, in range) and the cohort at the end must be the SAME number. Equal counts do NOT prove equal membership on a reader that is not a snapshot (see `snapshot.coverageIdentity`)
 if(!complete||acct.cohortSeen!==start.cohort||end.cohort!==start.cohort)reasons.push('coverage_unaccounted');
 const immutable=snapshotLevel==='immutable_replica';
 const verdict=reasons.includes('marker_changed')?'stop':reasons.length?'unknown':immutable?'consistent':'observed';
 const measuredAll=counters.statements>0&&counters.rowsReadMeasured===counters.statements;
 return {
  censusVersion:CENSUS_VERSION,readAt:startedAt,finishedAt:now(),level:'L0-offline-or-authorized-read-only',
  // `consistent` only on a verified immutable replica; `observed` is the strongest a reader without a snapshot can earn: two identical collects per page and equal counts, NOT an atomic or identity-proven snapshot
  verdict,reasons,
  snapshot:{level:snapshotLevel,atomic:immutable,witness:'double_collect_of_compared_rows',coverageIdentity:immutable?'proven_by_immutable_replica':'count_only_membership_not_proven',highWaterPinned:highWater!=='',marker:{start:{mode:markerStart.mode,cutover:markerStart.cutover,generation:Number(markerStart.generation)},end:markerEnd&&{mode:markerEnd.mode,cutover:markerEnd.cutover,generation:Number(markerEnd.generation)}},catchup},
  accounting:{filmRedirectSourcesExcluded:Number(pre.film_redirects),cohortAtStart:start.cohort,cohortAtEnd:end.cohort,filmsRead:acct.cohortSeen,classified:acct.classified,movedUnresolved:acct.movedUnresolved,unstablePageRetries:acct.unstableRetries,walkHalted:acct.halted,readFailed:acct.readFailed,pages:acct.pages,
   beyondHighWater:{atStart:start.beyond,atEnd:end.beyond}},
  cost:{statements:counters.statements,statementBudget:budget,byKind:counters.byKind,rowsReturned:counters.rowsReturned,bytesReturned:counters.bytesReturned,
   rowsRead:measuredAll?counters.rowsRead:null,rowsReadAvailable:measuredAll,rowsReadMeasuredStatements:counters.rowsReadMeasured,rowsReadMeasuredLowerBound:counters.rowsReadMeasured&&!measuredAll?counters.rowsRead:null,
   pageSize,caps,limits:{fieldBytes:FIELD_BYTES,responseBytesPerStatement:maxResponseBytes},statementsDigest:statementsDigest()},
  classes:aggregate.byClass,classesBySource:aggregate.byPlanClassSource,gaps:{films:aggregate.gapFilms,byName:aggregate.gaps,nameOnlyCredits:aggregate.nameOnlyCredits},
  planIdentity:aggregate.planIdentity,pairs:aggregate.pairsByClass,
  // what the report does NOT claim, so a reader cannot round it up
  claims:{liveParity:false,retirementReady:false,currentness:'plan_current is proven against the producer\'s own anchor derivation (trusted, non-conflicting, singly owned, not retired) over the facts read, the recorded anchor digest and applicable sources, and the stored credit namespaces; a predicate that cannot be proved is plan_unproven. An anchor signal no consumer has processed yet is not visible to a read-only census.',scope:'Counts of the current C1 credits plan against film_person_credit for the Films read. Only an immutable replica verdict is `consistent`; any other reader is at most `observed`. Not a production census unless run under an authorization that names the statement and operator digests.'}
 };
}

// ---- the local replica reader (the only reader delivered here) ----
// The replica is a snapshot only if it is a standalone, non-WAL file that no process changes during the run: a WAL/journal sidecar or a WAL-mode header is refused (hashing the main file cannot witness a WAL), and the bytes are hashed at the start and the end.
const SIDECARS=['-wal','-shm','-journal'];
export function verifyReplica(file){
 if(!fs.existsSync(file))throw new CensusStop('replica_missing');
 for(const suffix of SIDECARS)if(fs.existsSync(file+suffix))throw new CensusStop('replica_not_standalone',{sidecar:suffix});
 const fd=fs.openSync(file,'r'),head=Buffer.alloc(100);
 try{fs.readSync(fd,head,0,100,0);}finally{fs.closeSync(fd);}
 if(head.subarray(0,16).toString('latin1')!=='SQLite format 3\u0000')throw new CensusStop('replica_not_sqlite');
 if(head[18]===2||head[19]===2)throw new CensusStop('replica_wal_mode');
 return sha256(fs.readFileSync(file));
}
export function sqliteReplicaReader(file){
 if(!fs.existsSync(file))throw new CensusStop('replica_missing');
 return (sql,params=[])=>{
  const rendered=renderSql(assertReadOnly(sql),params);
  const result=spawnSync('sqlite3',['-readonly','-json','-bail',file],{input:rendered+';',encoding:'utf8',maxBuffer:1<<28});
  if(result.status!==0)throw new Error('sqlite read failed: '+String(result.stderr).slice(0,200));
  const text=String(result.stdout).trim();
  return text?JSON.parse(text):[];
 };
}

// ---- CLI ----
export function parseArgs(argv){
 const out={mode:null,sqlite:null,pageSize:PAGE_SIZE,maxStatements:null,reportFile:null};
 for(let index=0;index<argv.length;index++){
  const arg=argv[index];
  if(arg==='--status'||arg==='--estimate')out.mode=arg.slice(2);
  else if(arg==='--sqlite')out.sqlite=argv[++index];
  else if(arg==='--page-size')out.pageSize=Number(argv[++index]);
  else if(arg==='--max-statements')out.maxStatements=Number(argv[++index]);
  else if(arg==='--report-file')out.reportFile=argv[++index];
  else throw new CensusStop('unknown_argument',{argument:arg});
 }
 if(!out.mode)out.mode='run';
 if(out.mode!=='status'&&!out.sqlite)throw new CensusStop('local_replica_required',{});
 return out;
}
export async function main(argv=process.argv.slice(2),write=text=>process.stdout.write(text)){
 const args=parseArgs(argv);
 if(args.mode==='status'){write(JSON.stringify({censusVersion:CENSUS_VERSION,operatorSha256:operatorSha256(),statementsDigest:statementsDigest(),statements:READ_STATEMENTS,production:'a production run uses scripts/catalog-credits-census-production.mjs. These two digests pin THIS file and THESE statements only; the production operator pins the adapter separately. Merging neither operator authorizes a live census.'},null,1)+'\n');return 0;}
 const read=sqliteReplicaReader(args.sqlite);
 if(args.mode==='estimate'){
  const pre=read(READ_STATEMENTS.pre)[0],hw=pre.high_water==null?'':String(pre.high_water);
  const cohort=read(READ_STATEMENTS.cohort,[hw,hw])[0];
  write(JSON.stringify({cohort:Number(cohort.cohort),filmRedirects:Number(pre.film_redirects),pageSize:args.pageSize,budget:statementBudget(Number(cohort.cohort),args.pageSize)},null,1)+'\n');return 0;
 }
 // the local replica is pinned by its bytes: a replica that changed during the run is not a snapshot
 const replicaStart=verifyReplica(args.sqlite);
 const report=await runCensus({read,pageSize:args.pageSize,maxStatements:args.maxStatements,snapshotLevel:'immutable_replica'});
 let replicaEnd=null,sidecarAfter=false;
 try{replicaEnd=verifyReplica(args.sqlite);}catch(error){if(!(error instanceof CensusStop))throw error;sidecarAfter=true;}
 report.snapshot.replica={sha256Start:replicaStart,unchangedDuringRun:!sidecarAfter&&replicaStart===replicaEnd,standaloneNonWal:true};
 if(sidecarAfter||replicaStart!==replicaEnd){report.reasons.push('replica_changed');report.verdict='stop';report.snapshot.level='observed';report.snapshot.atomic=false;report.snapshot.coverageIdentity='count_only_membership_not_proven';}
 const text=JSON.stringify(report,null,1)+'\n';
 if(args.reportFile){if(fs.existsSync(args.reportFile))throw new CensusStop('report_file_exists');fs.writeFileSync(args.reportFile,text,{flag:'wx',mode:0o600});}
 write(text);
 return report.verdict==='consistent'?0:2;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().then(code=>{process.exitCode=code;},error=>{process.stderr.write((error instanceof CensusStop?'STOP '+error.reason+' '+JSON.stringify(error.details):String(error.stack||error))+'\n');process.exitCode=3;});
}
