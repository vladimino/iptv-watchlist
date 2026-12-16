#!/usr/bin/env node
// AIR-962 (ADR 0244 D8b-pre): the OFFLINE full-credits parity census of the Catalog Enrichment C1 plan against the stored canonical Film credits, and its sanitized evidence contract.
// It is the single census AIR-817 (D8b) later executes and AIR-897 (X2, observation envelope section 3) consumes; there is no second sweep.
//
// What it measures, per canonical Film (redirect sources excluded): the CURRENT C1 `credits` plan (the persisted `expected_json` chunk rows of `catalog_enrichment_state`, superseded slots
// excluded) against `film_person_credit`, as the full supported (person_id, role) set (never a UI cap, never "one slot complete"), with redirects resolved through `person_redirect`.
// Typed absence and plan gaps are reported apart from "no plan yet" and "plan incomplete"; a result that cannot be trusted is `unknown`, never a guess.
//
// SAFE BY CONSTRUCTION. Nothing in `src/` imports this file (it is not bundled and no route, Workflow or scheduled path reaches it). The engine talks to a reader it is GIVEN; every statement it
// issues is one pinned SELECT/WITH text (`assertReadOnly` refuses anything else before it leaves the process). The only reader delivered here opens a LOCAL sqlite replica read-only. There is NO
// production reader in this delivery: a production run is a separate, operation-specific authorization that names the statement digest and the operator digest printed by `--status`.
//
//   node scripts/catalog-credits-census.mjs --status                     the pinned statements, their digest and the operator digest (no database)
//   node scripts/catalog-credits-census.mjs --sqlite FILE --estimate     the pre-read and the statement budget of a run (read-only)
//   node scripts/catalog-credits-census.mjs --sqlite FILE [--page-size N] [--report-file NEW_FILE]   the census over a local replica; prints the sanitized report
//
// Not atomic: the result is PAGE-CONSISTENT and dated. Every page is bracketed by a per-Film witness (canonical revision, credits-plan rows, credit count); a Film that moved is re-read within a
// bounded allowance and otherwise counted `moved_unresolved`. The authority marker is read at the start and the end. Anything short of a complete, unmoved read is `unknown` or `stop`, stated.
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {CHUNK_SIZE,expectedDigest,namespaceOf} from '../src/catalog-enrichment-plan.js';
import {renderSql} from './d1-adapter.mjs';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/catalog-credits-census.mjs');
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const operatorSha256=(bytes=fs.readFileSync(OPERATOR_PATH))=>sha256(bytes);
export const CENSUS_VERSION=1;
export const PAGE_SIZE=100;
export const PAGE_SIZE_CAP=200;
export const MOVED_ALLOWANCE=0.05;      // share of the population a run may re-read, and may see drift in, before the snapshot is `unknown` (an owner-tunable provisional bound, not a product limit)
export const REDIRECT_HOPS=4;           // person_redirect chain hops followed per page; a chain still redirecting after that makes the Film `unknown`
const ROLES=['director','actor'];
const GAP_NAME=/^[a-z][a-z0-9_]{0,59}$/;

export class CensusStop extends Error{constructor(reason,details={}){super(reason);this.name='CensusStop';this.reason=reason;this.details=details;}}

// ---- the pinned statements: the ONLY text this operator sends. Parameters are bound, never interpolated. ----
export const READ_STATEMENTS=Object.freeze({
 marker:"SELECT mode,cutover,generation FROM film_person_authority WHERE id=1",
 catchup:"SELECT closed_at,last_residual FROM catalog_enrichment_catchup WHERE id=1",
 pre:"SELECT (SELECT COUNT(*) FROM film_redirect) AS film_redirects,(SELECT COUNT(*) FROM person_redirect) AS person_redirects,(SELECT MAX(id) FROM film) AS high_water,(SELECT COUNT(*) FROM film f WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)) AS eligible",
 closing:"SELECT (SELECT COUNT(*) FROM person_redirect) AS person_redirects,(SELECT COUNT(*) FROM film f WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)) AS eligible",
 keys:"SELECT f.id AS id FROM film f WHERE f.id>? AND f.id<=? AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) ORDER BY f.id LIMIT ?",
 witness:"SELECT j.value AS film_id,(SELECT revision FROM canonical_revision WHERE kind='film' AND id=j.value) AS revision,(SELECT COUNT(*)||'/'||COALESCE(MAX(updated_at),'')||'/'||COALESCE(SUM(plan_epoch+refresh_epoch),0) FROM catalog_enrichment_state WHERE film_id=j.value AND part IN ('film','credits')) AS plan,(SELECT COUNT(*) FROM film_person_credit WHERE film_id=j.value) AS credits FROM json_each(?) j ORDER BY j.value",
 state:"SELECT film_id,part,source,slot,status,reason,source_version,refresh_epoch,plan_epoch,expected_json,gaps_json FROM catalog_enrichment_state WHERE film_id IN (SELECT value FROM json_each(?)) AND part IN ('film','credits') ORDER BY film_id,part,source,slot",
 credits:"SELECT film_id,person_id,role FROM film_person_credit WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id,role,person_id",
 redirects:"SELECT from_id,to_person_id FROM person_redirect WHERE from_id IN (SELECT value FROM json_each(?))"
});
export const statementsDigest=()=>sha256(JSON.stringify(Object.entries(READ_STATEMENTS)));
const SELECT_ONLY=/^\s*(SELECT|WITH)\b/i;
export function assertReadOnly(sql){
 const text=String(sql);
 const bare=text.replace(/'(?:[^']|'')*'/g,"''").trim().replace(/;$/,'');
 if(!SELECT_ONLY.test(bare)||bare.includes(';')||/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX)\b/i.test(bare))throw new CensusStop('statement_not_read_only',{});
 return text;
}
// An upper bound of the statements a run may send, a function of the population and the page size only (the statement budget a run enforces and an authorization can name).
export function statementBudget(eligible,pageSize=PAGE_SIZE){
 const pages=Math.max(1,Math.ceil(eligible/pageSize))+1;
 const perPage=3+1+(REDIRECT_HOPS+1)+2;                               // keys, witness before, state, credits, redirect rounds, witness after (+1 spare)
 const rereadPages=Math.ceil(Math.ceil(eligible*MOVED_ALLOWANCE)/pageSize)+1;
 return {pages,perPage,rereadPages,maxStatements:2+2+1+1+pages*perPage+rereadPages*perPage};
}

// ---- pure per-Film classification ----
const parseJson=text=>{if(text==null)return {ok:true,value:null};try{return {ok:true,value:JSON.parse(text)};}catch{return {ok:false,value:null};}};
const gapNames=(slotRows)=>{
 const names=new Set();
 for(const row of slotRows){
  const parsed=parseJson(row.gaps_json);
  if(!parsed.ok||!Array.isArray(parsed.value))continue;
  for(const entry of parsed.value){const name=typeof entry==='string'?entry:entry&&typeof entry==='object'?entry.gap:null;names.add(typeof name==='string'&&GAP_NAME.test(name)?name:'other');}
 }
 return [...names].sort();
};
const gapMultiplicity=(slotRows,name)=>{let total=0;for(const row of slotRows){const parsed=parseJson(row.gaps_json);if(parsed.ok&&Array.isArray(parsed.value))total+=parsed.value.filter(entry=>(typeof entry==='string'?entry:entry?.gap)===name).length;}return total;};

// Judge the credits plan of ONE Film from the rows read. Pure; async only for the SHA-256 of the plan.
// input: {filmRow:{status,plan_epoch}|null, slots:[credits state rows], credits:[{person_id,role}], resolve:(personId)=>{id,unresolved}}
// -> {klass, reason, source, gaps, plan:{...}|null, pairs:{expected,actual,matched,missing,extra,...}|null}
export async function classifyFilm({filmRow,slots,credits,resolve}){
 const out={klass:null,reason:null,source:null,gaps:[],gapNameOnly:0,plan:null,pairs:null};
 if(filmRow&&filmRow.status==='identity_disagreement'){out.klass='identity_conflict';return out;}
 if(!slots.length){out.klass='no_plan';return out;}
 const live=slots.filter(row=>!(row.status==='not_applicable'&&row.reason==='superseded_plan'));
 const superseded=slots.length-live.length;
 out.plan={superseded,slotsLive:live.length};
 if(!live.length){out.klass='plan_incomplete';out.reason='only_superseded';return out;}
 const planRows=live.filter(row=>row.status!=='not_applicable'&&row.expected_json!=null);
 const otherRows=live.filter(row=>!planRows.includes(row));
 out.gaps=gapNames(live);
 out.gapNameOnly=gapMultiplicity(live,'name_only_credit');
 if(!planRows.length){
  // typed absence of a plan: every live row is a settled outcome of the accepted credit-source rule (no expected set exists, none is invented)
  const reasons=new Set(otherRows.map(row=>row.reason||row.status));
  if(otherRows.every(row=>row.status==='not_applicable')){out.klass='no_credit_source';out.reason=[...reasons].sort().join('+')||'not_applicable';return out;}
  if(otherRows.some(row=>row.status==='complete_with_gaps'&&row.reason==='credits_other_namespace')){out.klass='typed_gap';out.reason='credits_other_namespace';return out;}
  out.klass='plan_incomplete';out.reason='live_rows_without_expected_set';return out;
 }
 const sources=new Set(planRows.map(row=>row.source));
 if(sources.size!==1){out.klass='plan_incomplete';out.reason='multiple_sources';return out;}
 const source=[...sources][0];out.source=source;
 const defect=reason=>{out.klass='plan_incomplete';out.reason=reason;return out;};
 const parsed=planRows.map(row=>({row,expected:parseJson(row.expected_json)}));
 if(parsed.some(entry=>!entry.expected.ok||!entry.expected.value||typeof entry.expected.value!=='object'||!Array.isArray(entry.expected.value.items)))return defect('expected_unreadable');
 const ordered=parsed.sort((a,b)=>a.row.slot-b.row.slot);
 const digests=new Set(ordered.map(entry=>entry.expected.value.digest)),totals=new Set(ordered.map(entry=>entry.expected.value.total));
 if(digests.size!==1||totals.size!==1)return defect('slots_disagree');
 const total=[...totals][0],digest=[...digests][0];
 if(!Number.isInteger(total)||total<1||ordered.length!==total||ordered.some((entry,index)=>entry.row.slot!==index))return defect('slots_not_contiguous');
 if(ordered.some((entry,index)=>entry.expected.value.items.length>CHUNK_SIZE||(index<total-1&&entry.expected.value.items.length!==CHUNK_SIZE)))return defect('chunk_shape');
 const items=[];
 for(const entry of ordered)for(const item of entry.expected.value.items){
  if(!Array.isArray(item)||typeof item[0]!=='string'||!ROLES.includes(item[1]))return defect('expected_item_invalid');
  items.push({personId:item[0],role:item[1]});
 }
 if(new Set(items.map(item=>item.personId+'|'+item.role)).size!==items.length)return defect('expected_duplicate_pair');
 if(items.some(item=>namespaceOf(item.personId)!==(source==='tmdb'?'tmdb':'letterboxd')))return defect('expected_namespace_mismatch');
 if(await expectedDigest(items)!==digest)return defect('digest_mismatch');
 const versions=new Set(planRows.map(row=>row.source_version??null));
 if(versions.size>1)return defect('source_version_mixed');
 const epochs=new Set(planRows.map(row=>row.refresh_epoch));
 const pending=planRows.filter(row=>row.status!=='complete').length;
 out.plan={...out.plan,source,total,expectedPairs:items.length,digestVerified:true,sourceVersionPresent:[...versions][0]!=null,refreshEpochMixed:epochs.size>1,pendingSlots:pending,filmPlanEpoch:filmRow?Number(filmRow.plan_epoch):null};
 // pair comparison: resolved through person_redirect (a chain longer than the hop cap makes the Film unknown, not a guess)
 let unresolved=false,redirected=0;
 const norm=personId=>{const hit=resolve(personId);if(hit.unresolved)unresolved=true;if(hit.id!==personId)redirected++;return hit.id;};
 const expected=new Set(items.map(item=>norm(item.personId)+'|'+item.role));
 const actual=new Set(credits.map(row=>norm(row.person_id)+'|'+row.role));
 if(unresolved){out.klass='unknown';out.reason='redirect_unresolved';return out;}
 const spaceOf=key=>namespaceOf(key.split('|')[0]);
 const wanted=source==='tmdb'?'tmdb':'letterboxd';
 const missing=[...expected].filter(key=>!actual.has(key)),extra=[...actual].filter(key=>!expected.has(key));
 const byRole=(list,role)=>list.filter(key=>key.endsWith('|'+role)).length;
 out.pairs={expected:expected.size,actual:actual.size,matched:expected.size-missing.length,missing:missing.length,extra:extra.length,
  missingByRole:{director:byRole(missing,'director'),actor:byRole(missing,'actor')},extraByRole:{director:byRole(extra,'director'),actor:byRole(extra,'actor')},
  extraSameNamespace:extra.filter(key=>spaceOf(key)===wanted).length,extraOtherNamespace:extra.filter(key=>spaceOf(key)!==wanted).length,redirected};
 out.klass=pending?'plan_stale':'plan_current';
 return out;
}

// ---- the aggregate (counts only) ----
const emptyPairs=()=>({films:0,expected:0,actual:0,matched:0,missing:0,extra:0,filmsExact:0,filmsWithMissing:0,filmsWithExtra:0,missingByRole:{director:0,actor:0},extraByRole:{director:0,actor:0},extraSameNamespace:0,extraOtherNamespace:0,redirected:0});
export function newAggregate(){return {byClass:{},byPlanClassSource:{},gaps:{},gapFilms:0,nameOnlyCredits:0,pairsByClass:{},planIdentity:{filmsWithPlan:0,digestVerified:0,sourceVersionPresent:0,refreshEpochMixed:0,totalSlotsHistogram:{},supersededSlotsExcluded:0,pendingSlotFilms:0}};}
const bump=(map,key,by=1)=>{map[key]=(map[key]||0)+by;};
export function addFilm(aggregate,result){
 bump(aggregate.byClass,result.klass);
 if(result.reason)bump(aggregate.byClass,result.klass+':'+result.reason);
 if(result.source)bump(aggregate.byPlanClassSource,result.klass+'/'+result.source);
 if(result.gaps.length){aggregate.gapFilms++;for(const name of result.gaps)bump(aggregate.gaps,name);}
 aggregate.nameOnlyCredits+=result.gapNameOnly;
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
export async function runCensus({read,now=()=>new Date().toISOString(),pageSize=PAGE_SIZE,hooks={}}){
 if(!Number.isInteger(pageSize)||pageSize<1||pageSize>PAGE_SIZE_CAP)throw new CensusStop('page_size_out_of_range',{pageSize});
 const counters={statements:0,rowsReturned:0,rowsRead:0,byKind:{}};
 let budget=Infinity;
 const query=async(kind,params=[])=>{
  const sql=assertReadOnly(READ_STATEMENTS[kind]);
  if(counters.statements>=budget)throw new CensusStop('statement_budget_exceeded',{statements:counters.statements,budget});
  counters.statements++;counters.byKind[kind]=(counters.byKind[kind]||0)+1;
  const answer=await read(sql,params);
  const rows=Array.isArray(answer)?answer:answer?.results;
  if(!Array.isArray(rows))throw new CensusStop('read_malformed',{kind});
  counters.rowsReturned+=rows.length;
  const meta=Array.isArray(answer)?null:answer.meta;
  if(meta){if(meta.changes>0||meta.rows_written>0)throw new CensusStop('read_reported_writes',{kind});counters.rowsRead+=Number(meta.rows_read)||0;}
  return rows;
 };
 const guarded=async(kind,params)=>{try{return await query(kind,params);}catch(error){if(error instanceof CensusStop)throw error;try{return await query(kind,params);}catch(again){if(again instanceof CensusStop)throw again;return null;}}};
 const startedAt=now();
 // -- start: authority and the population (a failed or closed authority is a STOP before any page) --
 const markerStart=(await query('marker'))[0];
 if(!markerStart)throw new CensusStop('authority_marker_missing');
 if(markerStart.mode!=='d1'||markerStart.cutover!=='open')throw new CensusStop('authority_not_open',{mode:markerStart.mode,cutover:markerStart.cutover});
 const catchupRows=await query('catchup').catch(()=>null);
 const catchup=catchupRows==null?'unknown':!catchupRows.length?'absent':catchupRows[0].closed_at?'closed':'open';
 const pre=(await query('pre'))[0];
 const eligible0=Number(pre.eligible),highWater=pre.high_water;
 const plan=statementBudget(eligible0,pageSize);budget=plan.maxStatements;
 const allowance=Math.ceil(eligible0*MOVED_ALLOWANCE);
 const aggregate=newAggregate();
 const acct={inScope:0,keysRead:0,pages:0,movedRead:0,movedResolved:0,movedUnresolved:0,readFailed:0,unknownFilms:0,redirectsResolved:0};
 if(highWater==null||eligible0===0){
  return finish();
 }
 // one page of Films -> classified results, or null for a failed read. `reread` marks the bounded second attempt.
 async function readPage(ids,reread){
  const param=[JSON.stringify(ids)];
  const before=await guarded('witness',param);
  const stateRows=await guarded('state',param),creditRows=await guarded('credits',param);
  if(!before||!stateRows||!creditRows)return {failed:true};
  // person_redirect: the ids this page needs, then the targets, a bounded number of rounds
  const needed=new Set([...creditRows.map(row=>row.person_id)]);
  const expectedIds=[];
  for(const row of stateRows)if(row.part==='credits'&&row.expected_json){const parsed=parseJson(row.expected_json);if(parsed.ok&&parsed.value&&Array.isArray(parsed.value.items))for(const item of parsed.value.items)if(Array.isArray(item)&&typeof item[0]==='string')expectedIds.push(item[0]);}
  for(const id of expectedIds)needed.add(id);
  const map=new Map();let frontier=[...needed].sort();const seen=new Set(frontier);
  for(let hop=0;hop<=REDIRECT_HOPS&&frontier.length;hop++){      // one round more than the cap, so a chain of exactly the cap length is seen to END
   const rows=await guarded('redirects',[JSON.stringify(frontier)]);
   if(!rows)return {failed:true};
   frontier=[];
   for(const row of rows){map.set(row.from_id,row.to_person_id);if(!seen.has(row.to_person_id)){seen.add(row.to_person_id);frontier.push(row.to_person_id);}}
   frontier.sort();
  }
  const after=await guarded('witness',param);
  if(!after)return {failed:true};
  const unexplored=new Set(frontier);                                  // ids reached but never looked up: a chain that ends there is NOT known to end
  const key=row=>row.revision+'|'+row.plan+'|'+row.credits;
  const beforeBy=new Map(before.map(row=>[row.film_id,key(row)])),afterBy=new Map(after.map(row=>[row.film_id,key(row)]));
  const moved=new Set(ids.filter(id=>beforeBy.get(id)!==afterBy.get(id)));
  const resolve=personId=>{let id=personId,hops=0;while(map.has(id)){if(++hops>REDIRECT_HOPS)return {id,unresolved:true};id=map.get(id);}return {id,unresolved:unexplored.has(id)};};
  const byFilm=(rows,field)=>{const grouped=new Map();for(const row of rows){const list=grouped.get(row[field]);if(list)list.push(row);else grouped.set(row[field],[row]);}return grouped;};
  const states=byFilm(stateRows,'film_id'),credits=byFilm(creditRows,'film_id');
  const results=new Map();
  for(const id of ids){
   if(moved.has(id))continue;
   const mine=states.get(id)||[];
   const filmRow=mine.find(row=>row.part==='film')||null;
   results.set(id,await classifyFilm({filmRow,slots:mine.filter(row=>row.part==='credits'),credits:credits.get(id)||[],resolve}));
  }
  return {failed:false,results,moved:[...moved]};
 }
 let cursor='';
 const redirectsAtStart=Number(pre.person_redirects);
 for(;;){
  const keys=await guarded('keys',[cursor,highWater,pageSize]);
  if(!keys){acct.readFailed+=pageSize;break;}                       // the key page itself is unreadable: the run cannot continue, and says so
  if(!keys.length)break;
  const ids=keys.map(row=>row.id);cursor=ids[ids.length-1];acct.pages++;acct.keysRead+=ids.length;
  if(hooks.afterKeys)await hooks.afterKeys({page:acct.pages,ids});
  let page=await readPage(ids,false);
  if(page.failed){acct.readFailed+=ids.length;continue;}
  let pending=page.moved;
  for(const [id,result] of page.results){addFilm(aggregate,result);acct.inScope++;if(result.klass==='unknown')acct.unknownFilms++;}
  if(pending.length){
   acct.movedRead+=pending.length;
   if(acct.movedRead>allowance){acct.movedUnresolved+=pending.length;}
   else{
    const again=await readPage(pending,true);
    if(again.failed){acct.readFailed+=pending.length;}
    else{
     for(const [id,result] of again.results){addFilm(aggregate,result);acct.inScope++;acct.movedResolved++;if(result.klass==='unknown')acct.unknownFilms++;}
     acct.movedUnresolved+=again.moved.length;
    }
   }
  }
 }
 const closing=(await query('closing'))[0];
 return finish(closing,redirectsAtStart);
 async function finish(closing=null,redirectsAtStart=0){
  const markerEnd=(await query('marker'))[0]||null;
  const drift=closing?Math.max(Math.abs(acct.keysRead-eligible0),Math.abs(Number(closing.eligible)-eligible0)):0;
  const reasons=[];
  if(!markerEnd||markerEnd.mode!==markerStart.mode||markerEnd.cutover!==markerStart.cutover||Number(markerEnd.generation)!==Number(markerStart.generation))reasons.push('marker_changed');
  if(acct.readFailed)reasons.push('read_failed');
  if(acct.movedUnresolved)reasons.push('moved_unresolved');
  if(acct.unknownFilms)reasons.push('films_unknown');
  if(drift>allowance)reasons.push('population_drift_exceeded');
  if(closing&&Number(closing.person_redirects)!==redirectsAtStart)reasons.push('person_redirects_changed');
  const stop=reasons.includes('marker_changed');
  const verdict=stop?'stop':reasons.length?'unknown':'consistent';
  const classified=Object.entries(aggregate.byClass).filter(([name])=>!name.includes(':')).reduce((sum,[,count])=>sum+count,0);
  return {
   censusVersion:CENSUS_VERSION,readAt:startedAt,finishedAt:now(),level:'L0-offline-or-authorized-read-only',
   verdict,reasons,
   // a consistent verdict is page-level and dated, never one atomic snapshot; the marker and the D6 catch-up state it was read under are stated
   snapshot:{kind:'page_consistent',atomic:false,highWaterPinned:highWater!=null,marker:{start:{mode:markerStart.mode,cutover:markerStart.cutover,generation:Number(markerStart.generation)},end:markerEnd&&{mode:markerEnd.mode,cutover:markerEnd.cutover,generation:Number(markerEnd.generation)}},catchup,
    personRedirects:{start:redirectsAtStart,end:closing?Number(closing.person_redirects):null}},
   accounting:{filmRedirectSourcesExcluded:Number(pre.film_redirects),eligibleAtPreRead:eligible0,eligibleAtEnd:closing?Number(closing.eligible):null,keysRead:acct.keysRead,pages:acct.pages,classified,
    movedFilms:acct.movedRead,movedResolvedByReread:acct.movedResolved,movedUnresolved:acct.movedUnresolved,readFailed:acct.readFailed,populationDrift:drift,movedAndDriftAllowance:allowance},
   cost:{statements:counters.statements,statementBudget:plan.maxStatements,byKind:counters.byKind,rowsReturned:counters.rowsReturned,rowsReadReported:counters.rowsRead,pageSize,statementsDigest:statementsDigest()},
   classes:aggregate.byClass,classesBySource:aggregate.byPlanClassSource,gaps:{films:aggregate.gapFilms,byName:aggregate.gaps,nameOnlyCredits:aggregate.nameOnlyCredits},
   planIdentity:aggregate.planIdentity,pairs:aggregate.pairsByClass,
   // what the report does NOT claim, so a reader cannot round it up
   claims:{liveParity:false,retirementReady:false,scope:'Counts of the current C1 credits plan against film_person_credit for the Films read. A consistent verdict is page-level and dated; it is not an atomic snapshot, not a production census unless run under an authorization that names the statement and operator digests.'}
  };
 }
}

// ---- the local replica reader (the only reader delivered here) ----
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
 const out={mode:null,sqlite:null,pageSize:PAGE_SIZE,reportFile:null};
 for(let index=0;index<argv.length;index++){
  const arg=argv[index];
  if(arg==='--status'||arg==='--estimate')out.mode=arg.slice(2);
  else if(arg==='--sqlite')out.sqlite=argv[++index];
  else if(arg==='--page-size')out.pageSize=Number(argv[++index]);
  else if(arg==='--report-file')out.reportFile=argv[++index];
  else throw new CensusStop('unknown_argument',{argument:arg});
 }
 if(!out.mode)out.mode='run';
 if(out.mode!=='status'&&!out.sqlite)throw new CensusStop('local_replica_required',{});
 return out;
}
export async function main(argv=process.argv.slice(2),write=text=>process.stdout.write(text)){
 const args=parseArgs(argv);
 if(args.mode==='status'){write(JSON.stringify({censusVersion:CENSUS_VERSION,operatorSha256:operatorSha256(),statementsDigest:statementsDigest(),statements:READ_STATEMENTS,production:'no production reader is delivered; a production run needs its own operation-specific authorization naming both digests'},null,1)+'\n');return 0;}
 const read=sqliteReplicaReader(args.sqlite);
 if(args.mode==='estimate'){
  const pre=read(READ_STATEMENTS.pre)[0],budget=statementBudget(Number(pre.eligible),args.pageSize);
  write(JSON.stringify({eligible:Number(pre.eligible),filmRedirects:Number(pre.film_redirects),personRedirects:Number(pre.person_redirects),pageSize:args.pageSize,budget},null,1)+'\n');return 0;
 }
 const report=await runCensus({read,pageSize:args.pageSize});
 const text=JSON.stringify(report,null,1)+'\n';
 if(args.reportFile){if(fs.existsSync(args.reportFile))throw new CensusStop('report_file_exists');fs.writeFileSync(args.reportFile,text,{flag:'wx',mode:0o600});}
 write(text);
 return report.verdict==='consistent'?0:2;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().then(code=>{process.exitCode=code;},error=>{process.stderr.write((error instanceof CensusStop?'STOP '+error.reason+' '+JSON.stringify(error.details):String(error.stack||error))+'\n');process.exitCode=3;});
}
