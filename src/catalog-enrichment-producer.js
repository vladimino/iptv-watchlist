// AIR-605 (card C1; ADR 0211 as amended by ADR 0219). The PRODUCER STEP: one Film's due enrichment work, from its anchors to its receipted units and its state rows. DORMANT: nothing in the Worker imports it; without a control
// row in `active` every call answers `not_active` before any request. It never creates, merges or redirects a Film and never writes a claim, an alias or `canonical_identity`.
//   anchors -> applicable sources -> (one request round per applicable source, in parallel) -> decideCore / localization / credits (pure planner) -> receipted units (fill-only, add-only, every guard inside the batch) -> state.
// Every state write asserts the lease and the control generation; the units additionally assert the anchor set, the plan epoch and the metadata lock. A stale plan therefore writes nothing and is replanned.
import {writeFilmTmdbDetail,writeFilmTvCountries,missingSchema} from './film-tmdb-detail.js';
import {ensureReleaseRow,releaseAnchor,releaseReady,writeFilmRelease} from './film-release.js';
import {database,failed,many,one} from './film-person-authority.js';
import {Plan} from './catalog-enrichment-plan.js';
import {readControl,emitUpgradeStatement} from './catalog-enrichment-store.js';
import {runUnit as runUnitRaw,unitKeys} from './catalog-enrichment-units.js';
import {mutateFilm} from './canonical-mutations.js';
import {aliasGaps,sourceNameAliases} from './canonical-person-mutation-producer.js';
import {fetchLetterboxd,fetchTmdb,fetchTmdbEnglishCredits,fetchTmdbTv,fetchWikidata} from './catalog-enrichment-sources.js';
import {DEAD_SCHEME,deadTmdbDue,followDeadTmdbId} from './catalog-enrichment-dead-tmdb.js';
import {linkFilmCreditNames,readTvLinkAnchor} from './canonical-person-name-link.js';
import {needsEnglishNames,withEnglishNames} from './domain/person-name-link.js';
import {staleTmdbCredits} from './catalog-enrichment-credit-removal.js';
import {nativeKeyOf,readPersonSchema} from './canonical-person-key.js';
import {readProvenance,confidenceOf,storedValue,valueDigest,addCounts as addProvenance,emptyCounts as emptyProvenanceCounts} from './film-metadata-provenance.js';
import {readTitleSource,classifyStoredOriginalTitleG2} from './title-source-carrier.js';

export const CODE_VERSION='c1-2';
export const REPAIR_WAKE_LIMIT=20;
const STOPPED_PAGE_PARK_MS=24*3600000;
export const REPAIR_WAKE_MIN_AGE_MS=15*60000;
const CORE_FIELDS=Plan.CORE_FIELDS;
const db=env=>{const handle=database(env);if(!handle)throw failed('film_person_unavailable');return handle;};
const parse=text=>{if(text==null)return null;try{return JSON.parse(text);}catch{return null;}};
const json=value=>value==null?null:JSON.stringify(value);
// The guard of every state-row effect: the lease and the control generation, and (once the context names the Film) the RESOLVED IDENTITY (the Film exists and is not redirected) and, after the anchor check, the Film's PLAN EPOCH
// the plan was read at. A row publication or state update of a plan that an anchor change, a merge or a re-arm has since superseded therefore applies nothing, exactly as its canonical units do.
const guardSql=ctx=>{
 const lease=Plan.leaseGuard(ctx.leaseId,ctx.now),control=Plan.controlGuard(ctx.generation);
 let sql=`${lease.sql} AND ${control.sql}`;const params=[...lease.params,...control.params];
 if(ctx.filmId){sql+=' AND EXISTS (SELECT 1 FROM film WHERE id=?) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)';params.push(ctx.filmId,ctx.filmId);}
 // the ANCHOR SET the plan was read at (the trusted tmdb and letterboxd claims of the Film and their uniqueness): an anchor change commits independently of its inbox event, so a plan whose anchors changed after it was read must
 // not publish its rows as current even while that event is still pending
 if(ctx.anchorGuard){sql+=` AND ${ctx.anchorGuard.sql}`;params.push(...ctx.anchorGuard.params);}
 if(ctx.filmId&&Number.isInteger(ctx.planEpoch)){sql+=" AND EXISTS (SELECT 1 FROM catalog_enrichment_state pf WHERE pf.film_id=? AND pf.part='film' AND pf.source='*' AND pf.slot=0 AND pf.plan_epoch=?)";params.push(ctx.filmId,ctx.planEpoch);}
 // ADR 0214 decisions 11 and 12 (AIR-633): the provenance mode and revision the core plan was read under. A core completion carries it, so a plan made under one policy never settles after the control moved (a stale policy keeps the part due and
 // replanned); schema absent has no control row and is unchanged.
 if(ctx.provenanceGuard){sql+=` AND ${ctx.provenanceGuard.sql}`;params.push(...ctx.provenanceGuard.params);}
 // AIR-814: the credit-namespace premise of a local settlement (which namespaces the Film's credits are in), re-checked at COMMIT
 if(ctx.creditsGuard){sql+=` AND ${ctx.creditsGuard.sql}`;params.push(...ctx.creditsGuard.params);}
 // AIR-933: Film revision witness for a durable G2 coverage claim (title/carrier/standing read together with this revision)
 if(ctx.filmRevisionGuard){sql+=` AND ${ctx.filmRevisionGuard.sql}`;params.push(...ctx.filmRevisionGuard.params);}
 return {sql,params};
};
const sha=value=>Plan.digestOf(value);
// The refusals of a batch whose guards no longer hold (a stale plan) or whose authority fence moved: retryable by a replan, never a failure of the Film and never a crash of the run.
export const STALE_CODES=new Set(['film_person_precondition','film_person_fence','film_person_revision_conflict','operation_key_moved','operation_key_in_flight','localization_inputs_moved','film_person_redirect']);
// ---- failure evidence (AIR-816) ----
// A throw caught around one Film is logged by STAGE and CLASS (fixed vocabularies), the error name and an internal code; never the message, which can carry a statement, a payload or an id of another domain. `program_error` is a
// fault of our own code (a TypeError, a ReferenceError ...): it repeats on every attempt and no backoff repairs it. The D1 rule is the one of the orchestration classifier (src/catalog-enrichment-workflow.js).
export const FILM_STAGES=Object.freeze(['read','plan','fetch','outcomes','core','localization','credits']);
const PROGRAM_ERRORS=new Set(['TypeError','ReferenceError','RangeError','SyntaxError']);
const SAFE_NAME=/^[A-Za-z][A-Za-z0-9_]{0,59}$/;
export function filmFailure(error,stage){
 const part=(value,key)=>{try{return value&&typeof value==='object'?value[key]:undefined;}catch{return undefined;}};
 const safe=value=>typeof value==='string'&&SAFE_NAME.test(value)?value:null;
 const text=[part(error,'message'),part(part(error,'cause'),'message')].filter(value=>typeof value==='string').join(' ');
 const name=safe(part(error,'name'));
 return {stage:FILM_STAGES.includes(stage)?stage:'unknown',name,code:safe(part(error,'code')),class:PROGRAM_ERRORS.has(name)?'program_error':/overloaded/i.test(text)?'d1_overloaded':/D1_|\bD1\b|SQLITE|database/i.test(text)?'d1_error':'other'};
}
// AIR-1013: the run report of the link step of one Film: counts only. `state` is the linker's own, or `no_tmdb_credits` when the TMDB answer gave no readable credit list.
function nameLinkCounts(result){
 const count=name=>result?.[name].length||0;
 return {state:result?.state||'no_tmdb_credits',linked:count('linked'),claimed:count('claimed'),already:count('already'),ambiguous:count('ambiguous'),conflicts:count('conflicts'),failed:count('failed'),deferred:count('deferred')};
}

export function logFilmFailure(filmId,failure,extra={}){
 try{console.warn(JSON.stringify({event:'catalog_enrichment_film_failed',filmId:/^film:[A-Za-z0-9:_-]{1,80}$/.test(String(filmId))?filmId:null,...failure,...extra}));}catch{/* logging never changes the outcome */}
}
async function runUnit(env,spec){
 try{return await runUnitRaw(env,spec);}
 catch(error){
  if(STALE_CODES.has(error?.code))return {state:'stale',code:error.code};
  throw error;
 }
}

// AIR-1194: which Person units of one chunk may run at the same time. Two records that are one human (the same current holder, a role sibling, a claimed native key) write the same holder, and its batch fences would refuse the second
// writer (safe, but a lost pass), so they share a LANE and run one after another. One read for the whole chunk. -> waves of at most `width` ids, one per lane, in lane order
async function personWaves(env,ids,width){
 if(width<2||ids.length<2)return ids.map(id=>[id]);
 // the two role records of one native identity (ADR 0242), by the leaf's own key of an id; the writer hook stays with the writers
 const roleRecords=id=>{const key=nativeKeyOf(id);return key?['actor','director'].map(role=>'person:'+(key.scheme==='tmdb_person'?'tmdb_':'')+role+'/'+key.value):[id];};
 const records=[...new Set(ids.flatMap(roleRecords))],keys=ids.map(nativeKeyOf).filter(item=>item?.scheme==='tmdb_person').map(item=>item.value);
 let rows;
 try{rows=await many(db(env),"SELECT record_id,person_id,NULL AS claim FROM person_record WHERE record_id IN (SELECT value FROM json_each(?)) UNION ALL SELECT NULL,person_id,value FROM person_key_claim WHERE scheme='tmdb_person' AND value IN (SELECT value FROM json_each(?))",[JSON.stringify(records),JSON.stringify(keys)]);}
 catch(error){
  if(!/no such table/i.test(String(error?.cause?.message||error?.message||error)))throw error;
  rows=[]; // before the Person schema there is no holder: only role siblings share a row of identity
 }
 const held=new Map(rows.filter(row=>row.record_id).map(row=>[row.record_id,row.person_id])),claimed=new Map(rows.filter(row=>row.claim!=null).map(row=>[String(row.claim),row.person_id]));
 const lanes=new Map();
 for(const id of ids){
  const native=nativeKeyOf(id);
  const lane=held.get(id)??roleRecords(id).map(record=>held.get(record)).find(holder=>holder!==undefined)??(native?.scheme==='tmdb_person'?claimed.get(String(native.value)):undefined)??(native?native.scheme+'/'+native.value:id);
  if(!lanes.has(lane))lanes.set(lane,[]);
  lanes.get(lane).push(id);
 }
 const queues=[...lanes.values()],waves=[];
 while(queues.some(queue=>queue.length))waves.push(queues.filter(queue=>queue.length).slice(0,width).map(queue=>queue.shift()));
 return waves;
}

// ---- state rows ----
const COLUMNS='film_id,part,source,slot,status,reason,cohort,anchor,source_version,refresh_epoch,plan_epoch,failures,transport_streak,failure_class,failure_signature,code_version,response_digest,pending_since,retry_at,due_since,expected_json,gaps_json,conflicts_json,hints_json,film_json,updated_at';
export const rowView=row=>row&&{filmId:row.film_id,part:row.part,source:row.source,slot:Number(row.slot),status:row.status,reason:row.reason,cohort:row.cohort,anchor:row.anchor,sourceVersion:row.source_version,refreshEpoch:Number(row.refresh_epoch),planEpoch:Number(row.plan_epoch),failures:Number(row.failures),transportStreak:Number(row.transport_streak),failureClass:row.failure_class,failureSignature:row.failure_signature,codeVersion:row.code_version,responseDigest:row.response_digest,pendingSince:row.pending_since,retryAt:row.retry_at,dueSince:row.due_since,expected:parse(row.expected_json),gaps:parse(row.gaps_json),conflicts:parse(row.conflicts_json),hints:parse(row.hints_json),film:parse(row.film_json),updatedAt:row.updated_at};
export async function readRows(env,filmId){return (await many(db(env),`SELECT ${COLUMNS} FROM catalog_enrichment_state WHERE film_id=?`,[filmId])).map(rowView);}
const key=row=>[row.part,row.source,row.slot??0].join('|');
// Insert a missing row or update the one the plan read, guarded by lease and control; an update is also matched on the row's `refresh_epoch` (an older plan changes nothing).
// ADR 0335: the refresh mark and the `not found` anchor live until the part settles.
const unmarkedRefresh=film=>{if(!film)return film;const {refresh:_refresh,notFound:_notFound,...rest}=film;return rest;}; // an anchor correction reopens a part as first work again
const SETTLED_PART=new Set(['complete','complete_with_gaps','not_applicable']);
function rowStatement(ctx,row,{expectEpoch=null}={}){
 if(row.part!=='film'&&SETTLED_PART.has(row.status)&&(row.film?.refresh!==undefined||row.film?.notFound!==undefined))row={...row,film:unmarkedRefresh(row.film)};
 const guard=guardSql(ctx);
 const values=[row.filmId,row.part,row.source,row.slot??0,row.status,row.reason??null,row.cohort||'live',row.anchor??null,row.sourceVersion??null,row.refreshEpoch??0,row.planEpoch??0,row.failures??0,row.transportStreak??0,row.failureClass??null,row.failureSignature??null,CODE_VERSION,row.responseDigest??null,row.pendingSince??null,row.retryAt??null,row.dueSince||ctx.now,json(row.expected),json(row.gaps),json(row.conflicts),json(row.hints),json(row.film),ctx.now];
 const update='status=excluded.status,reason=excluded.reason,anchor=excluded.anchor,source_version=excluded.source_version,refresh_epoch=excluded.refresh_epoch,plan_epoch=excluded.plan_epoch,failures=excluded.failures,transport_streak=excluded.transport_streak,failure_class=excluded.failure_class,failure_signature=excluded.failure_signature,code_version=excluded.code_version,response_digest=excluded.response_digest,pending_since=excluded.pending_since,retry_at=excluded.retry_at,expected_json=excluded.expected_json,gaps_json=excluded.gaps_json,conflicts_json=excluded.conflicts_json,hints_json=excluded.hints_json,film_json=excluded.film_json,updated_at=excluded.updated_at';
 const epoch=expectEpoch===null?'':row.part==='film'?` AND catalog_enrichment_state.plan_epoch=?`:` AND catalog_enrichment_state.refresh_epoch=?`;
 const statement=`INSERT INTO catalog_enrichment_state (${COLUMNS}) SELECT ${values.map(()=>'?').join(',')} WHERE ${guard.sql} ON CONFLICT(film_id,part,source,slot) DO UPDATE SET ${update} WHERE ${guard.sql}${epoch}`;
 return [statement,[...values,...guard.params,...guard.params,...(expectEpoch===null?[]:[expectEpoch])]];
}
async function putRow(env,ctx,row,options){
 const [statement,params]=rowStatement(ctx,row,options);
 await db(env).prepare(statement).bind(...params).run();
}
// ATOMIC publication of several rows: one D1 batch is one transaction, so a published plan is wholly there or wholly absent (never a prefix).
async function putRowsAtomic(env,ctx,rows,extra=[]){
 const handle=db(env);
 await handle.batch([...rows.map(row=>rowStatement(ctx,row)),...extra].map(([statement,params])=>handle.prepare(statement).bind(...params)));
}

// ATOMIC publication of core completions together with the Film outcome projection (AIR-633): one D1 batch is one transaction, every statement carries the SAME guard (lease, control generation, identity, anchor set, plan epoch and the
// provenance mode and revision), and each is matched on its own expected epoch. The core parts and the owner-review lists therefore either all persist or none does, and a moved fence publishes nothing.
async function putAtomicGuarded(env,ctx,entries){
 if(!entries.length)return;
 const handle=db(env);
 await handle.batch(entries.map(({row,expectEpoch})=>{const [statement,params]=rowStatement(ctx,row,{expectEpoch});return handle.prepare(statement).bind(...params);}));
}

// ---- reading what a plan needs ----
// ADR 0214 decision 5 / AIR-633: the provenance MODE and, from `hold`/`enforce`, the standing, attributing source and bound language of every stored field, read with the SAME helpers the writer uses (one comparator, no second reading of
// the rules). Schema absent or mode `off` -> {mode:'off'} (today's planning). An unreadable control row fails the step closed, like the writer.
async function readStanding(handle,filmId,metadata,locked){
 const prov=await readProvenance(handle,filmId);
 if(!prov||prov.mode==='off')return {mode:'off',revision:prov?.revision??null,fields:{}};
 const fields={};
 for(const field of CORE_FIELDS){
  const value=storedValue(metadata,field),raw=prov.fields[field]||null;
  const stand=confidenceOf(raw,value,prov.anchors.digest,locked);
  const bound=!!raw&&value!==null&&raw.value_digest===valueDigest(value);
  fields[field]={name:stand.name,source:bound?raw.source:null,language:bound?raw.language??null:null};
 }
 return {mode:prov.mode,revision:prov.revision,fields};
}
async function readContext(env,filmId){
 const handle=db(env);
 const film=await one(handle,'SELECT id,contract_version FROM film WHERE id=?',[filmId]);
 if(!film)return null;
 if(await one(handle,'SELECT 1 AS x FROM film_redirect WHERE from_id=?',[filmId]))return {redirected:true};
 const anchorRows=await many(handle,`SELECT e.scheme,e.value,e.trusted,e.conflicting,EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme=e.scheme AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AS other_owner,EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE e.scheme='tmdb' AND r.film_id=e.film_id AND r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)) AS retired FROM film_external_id e WHERE e.film_id=? AND e.scheme IN ('tmdb','tmdb_tv','letterboxd') AND e.trusted=1`,[filmId]);
 const anchors=Plan.computeAnchors(anchorRows.map(row=>({scheme:row.scheme,value:row.value,trusted:row.trusted,conflicting:row.conflicting,otherOwner:!!row.other_owner,retired:!!row.retired})));
 const metadata=await one(handle,'SELECT year,runtime,synopsis,poster,url,genres_json FROM film_metadata WHERE film_id=?',[filmId]);
 const stored={year:metadata?.year??null,runtime:metadata?.runtime??null,synopsis:metadata?.synopsis??null,poster:metadata?.poster??null,url:metadata?.url??null,genres:parse(metadata?.genres_json)||[]};
 const locked=!!await one(handle,"SELECT 1 AS x FROM film_dimension WHERE film_id=? AND dimension='metadata' AND (status='reviewed' OR COALESCE(authority,'')='owner')",[filmId]);
 const credits=await many(handle,'SELECT person_id,role FROM film_person_credit WHERE film_id=?',[filmId]);
 return {film:{id:film.id,contractVersion:Number(film.contract_version)},anchors,stored,locked,credits,provenance:await readStanding(handle,filmId,metadata,locked),rows:await readRows(env,filmId)};
}
const lockGuard=filmId=>({sql:"NOT EXISTS (SELECT 1 FROM film_dimension WHERE film_id=? AND dimension='metadata' AND (status='reviewed' OR COALESCE(authority,'')='owner'))",params:[filmId]});

// ---- the step ----
// Processes ONE Film. ctx: {leaseId, generation, now, tools, fetchImpl, coordinator, env}. -> {state:'not_active'|'absent'|'blocked'|'done', ...}
// `budget` (optional): {canStart:()=>boolean}, the resource-bounded drainer's own answer to "does the remaining statement budget cover one more unit group plus the finalize-and-successor reserve". It is asked before EVERY unit
// group of a Film (core, a localization row, each Person, each credits chunk): a Film spans as many steps and instances as it needs, progress is durable per unit, and nothing here caps credits or Films.
// `sources` (optional): the three fetchers, defaulting to the real ones (a test seam; `fetchTmdbTv` is read by the name link alone, ADR 0283; the shared Russian-first observation of ADR 0224 is produced by `fetchTmdb` and `fetchLetterboxd`).
const REAL_SOURCES=Object.freeze({fetchLetterboxd,fetchTmdb,fetchTmdbEnglishCredits,fetchTmdbTv,fetchWikidata});
// AIR-1013 (ADR 0276): the pairs one Film step writes at most. A new claim is about 35 D1 statements, a pair with a merge about 100. The statement budget is the working bound (`canWrite` stops before a batch and keeps the written
// pairs); this limit only caps a step that runs without a tight budget. The rest are returned as deferred, keep the Film due and are written by its next steps.
export const NAME_LINK_LIMIT=50;
// `parts` (an ADDRESSED pick) restricts the units this step may run to those parts; every other due row stays due for the ordinary service. Anchor planning always runs.
// `firstCore` (Watchlist first-core outstanding, no usable core): a transport outcome uses afterOutcome `immediate` even when this pick is ordinary live, so a follow-up Wikidata pick cannot apply 15 min · 2^(streak−1). A successful TMDB observation may fill while Letterboxd is pending transport, without waiting 72 h.
// `progress` (optional): an object whose `stage` always names the stage the step is in (FILM_STAGES), so the caller of a step that threw can say where.
export async function processFilm(env,{filmId,leaseId,generation,now,tools,fetchImpl=fetch,coordinator=null,budget=null,sources=REAL_SOURCES,parts:onlyParts=null,firstCore=false,coreTurn=false,progress={},deadIds={left:1}}){
 progress.stage='read';
 const canStart=units=>!budget||budget.canStart(units);
 // AIR-1194: how many Person units may be in flight; 1 (the default, and a paced or overloaded run) is the sequential path
 const unitWidth=()=>Math.max(1,Number(budget?.unitWidth?.())||1);
 const partial=(report,reason='budget')=>({state:'partial',report:{...report,partial:reason}});
 // The WRITE BOUNDARY: before every group of canonical writes the drainer is asked (1) whether the remaining statement budget covers it and (2) whether a progressing EPG publication holds the writes. Fetching, anchor checks and the planning rows above
 // this boundary are not held; a held boundary stops the Film here with everything persisted so far, and the Film resumes from D1 when the hold ends.
 // A Film that stopped at a held boundary is flagged (`writeWaitSince` in its Film row): the next run asks the hold question BEFORE fetching, so waiting for a publication costs a cheap local check, never a repeated upstream probe.
 const writeWait={filmRow:null,known:null};
 const markWait=async on=>{
  const {filmRow:row,known:state}=writeWait;
  if(!row||!state||(!!state.writeWaitSince)===on)return;
  if(on)state.writeWaitSince=now;else delete state.writeWaitSince;
  await putRow(env,ctx,{...row,film:state},{expectEpoch:row.planEpoch});
 };
 const mayWrite=async units=>{
  if(!canStart(units))return 'budget';
  if(budget&&typeof budget.writesHeld==='function'&&await budget.writesHeld()){await markWait(true);return 'held';}
  await markWait(false); // writes can progress again: the wait is over
  return null;
 };
 const control=await readControl(env);
 if(control.state!=='active'||control.generation!==generation)return {state:'not_active'};
 const ctx={leaseId,generation,now,filmId};
 const context=await readContext(env,filmId);
 if(!context)return {state:'absent'};
 if(context.redirected)return {state:'redirected'};
 progress.stage='plan';
 const report={written:[],units:[],transport:[],failed:[],disagreement:null,gaps:[],conflicts:[],hints:[],provenance:emptyProvenanceCounts()};
 const applicable=Plan.applicableSources(context.anchors);
 const digest=await Plan.anchorDigest(context.anchors);
 const byKey=new Map(context.rows.map(row=>[key(row),row]));
 // a successful fetch resets `transportStreak` BEFORE the canonical write; a later throw counts from the streak this step found, so repeated write failures accumulate
 progress.streak=Math.max(0,...context.rows.filter(row=>['due','deferred_repair'].includes(row.status)||(row.part==='film'&&row.reason==='check_anchors')).map(row=>Number(row.transportStreak)||0));
 let filmRow=byKey.get('film|*|0');
 if(!filmRow)return {state:'not_admitted'};
 const known=filmRow.film||{};
 // The anchor check (decision 3b): a changed digest raises the plan epoch. An anchor VALUE change of a source that stays applicable is an identity correction: every row is invalidated, the agreement and a disagreement
 // are lifted, and credits this producer wrote are held for the owner; values written under the old anchor stay and are listed.
 if(known.anchorDigest!==digest){
  const previous=known.anchors||{};
  const nowAnchors={letterboxd:context.anchors.letterboxd?.value??null,tmdb:context.anchors.tmdb?.value??null};
  const corrected=['letterboxd','tmdb'].some(scheme=>previous[scheme]&&nowAnchors[scheme]&&previous[scheme]!==nowAnchors[scheme]);
  const next={...known,anchorDigest:digest,anchors:nowAnchors,anchorCheckedAt:now,applicable};
  delete next.supersededKept; // the finding belongs to the OLD anchor set: invalidated here, re-derived by the next settled evaluation under the new one
  if(corrected){
   next.agreedAnchorDigest=null;next.disagreement=null;
   // ADR 0305: a dead movie id replaced by its proven successor is the same work, so credits written under it are not held for the owner
   const sameWork=!!previous.tmdb&&!!await one(db(env),'SELECT 1 AS x FROM film_external_id WHERE film_id=? AND scheme=? AND value=?',[filmId,DEAD_SCHEME,previous.tmdb])&&previous.letterboxd===nowAnchors.letterboxd;
   const superseded=context.rows.filter(row=>row.part==='credits'&&row.status!=='not_applicable'&&row.film?.wroteCredits);
   next.writtenUnderSupersededAnchor=[...(known.writtenUnderSupersededAnchor||[]),...(known.writtenFields||[]).map(field=>({field,anchor:previous}))];
   for(const row of context.rows.filter(item=>item.part!=='film'&&item.part!=='release')){
    const held=!sameWork&&row.part==='credits'&&row.film?.wroteCredits;
    await putRow(env,ctx,{...row,film:unmarkedRefresh(row.film),status:held?'needs_attention':'due',reason:held?'superseded_credits':null,failures:0,transportStreak:0,pendingSince:null,retryAt:null,expected:null,refreshEpoch:row.refreshEpoch+1},{expectEpoch:row.refreshEpoch});
   }
   void superseded;
  }
  // ADR 0214 decisions 7, 10 and 12 (AIR-633): in enforce a SOURCE-SET change (a source added or removed, with no same-scheme value correction) makes every automatic field's whole-set digest superseded, so the surviving core parts are
  // re-confirmed under the new anchors: ONLY the core rows reopen (due, one more refresh epoch). Settled credits and localization are untouched. A first admission has no earlier digest and reopens nothing.
  if(!corrected&&known.anchorDigest&&context.provenance.mode==='enforce'){
   for(const row of context.rows.filter(item=>item.part==='core'&&item.status!=='not_applicable'))await putRow(env,ctx,{...row,film:unmarkedRefresh(row.film),status:'due',reason:null,failures:0,transportStreak:0,pendingSince:null,retryAt:null,refreshEpoch:row.refreshEpoch+1},{expectEpoch:row.refreshEpoch});
  }
  // the marker stays until the second pass has created or reopened the rows: a Film whose rows do not exist yet must stay in the queue
  filmRow={...filmRow,status:corrected?'active':filmRow.status,reason:'check_anchors',retryAt:null,planEpoch:filmRow.planEpoch+1,film:next};
  await putRow(env,ctx,filmRow,{expectEpoch:filmRow.planEpoch-1});
  return {state:'replan',reason:corrected?'identity_corrected':'anchors_changed'};
 }
 // the anchors are unchanged: the pending anchor-check marker of an admission or an anchor signal is settled
 // The marker is cleared only AFTER the applicable rows exist (below), in the same pass: a crash between planning and publication leaves the Film marked, so a catch-up pass that closed meanwhile still finds it due.
 const clearMarker=filmRow.reason==='check_anchors';
 // from here on every state-row effect is fenced by the plan epoch this plan was read at
 ctx.planEpoch=filmRow.planEpoch;
 ctx.anchorGuard=Plan.anchorSetGuard(filmId,context.anchors);
 if(!filmRow.film)filmRow={...filmRow,film:known};
 writeWait.filmRow=filmRow;writeWait.known=filmRow.film;
 if(filmRow.status==='identity_disagreement')return {state:'blocked',reason:'identity_disagreement'};
 // the rows of the applicable sources; a missing one is created due, a removed source becomes not_applicable (its earlier writes remain)
 const need=[];
 // the cohort is only the historical index key: `live` for new rows
 const cohort='live';
 for(const source of Plan.SOURCES){
  const isApplicable=applicable.includes(source);
  const parts=source==='wikidata'?['localization']:['core','credits','localization'];
  for(const part of parts){
   const row=byKey.get([part,source,0].join('|'));
   // ADR 0328: Letterboxd is the only credit source of a series; its TMDB credits row records that as a typed outcome
   if(isApplicable&&source==='tmdb'&&part==='credits'&&context.anchors.tv){
    const typed={filmId,part,source,slot:0,planEpoch:0,refreshEpoch:0,cohort,dueSince:now,...row,status:'not_applicable',reason:'tv_credits_from_letterboxd',retryAt:null,expected:null};
    if(!row)need.push(typed);
    else if(row.status!=='not_applicable'||row.reason!==typed.reason){await putRow(env,ctx,typed,{expectEpoch:row.refreshEpoch});byKey.set(key(typed),typed);}
    continue;
   }
   if(isApplicable&&!row)need.push({filmId,part,source,slot:0,status:'due',planEpoch:0,refreshEpoch:0,anchor:source==='letterboxd'?context.anchors.letterboxd.value:context.anchors.tmdb.value,dueSince:now,cohort});
   else if(!isApplicable&&row&&row.status!=='not_applicable')await putRow(env,ctx,{...row,status:'not_applicable',reason:'source_not_applicable'},{expectEpoch:row.refreshEpoch});
   // a source that is applicable NOW but was recorded `not_applicable` (source level) under older anchors is reopened (due, one more refresh epoch); a genuinely inapplicable source stays a typed outcome
   else if(isApplicable&&row&&row.status==='not_applicable'&&row.reason==='source_not_applicable'){ // only the SOURCE-level outcome written above; a part-level typed outcome (no typed title coverage) is a verdict, not missing work
    const reopened={...row,status:'due',reason:null,failures:0,transportStreak:0,pendingSince:null,retryAt:null,expected:null,refreshEpoch:row.refreshEpoch+1,dueSince:now};
    await putRow(env,ctx,reopened,{expectEpoch:row.refreshEpoch});byKey.set(key(reopened),reopened);
   }
  }
 }
 for(const row of need){await putRow(env,ctx,row);byKey.set(key(row),row);}
 if(clearMarker){filmRow={...filmRow,reason:null,retryAt:null,transportStreak:0};await putRow(env,ctx,filmRow,{expectEpoch:filmRow.planEpoch});writeWait.filmRow=filmRow;}
 const rowOf=(part,source,slot=0)=>byKey.get([part,source,slot].join('|'));
 // ADR 0321 decision 5: the release part, apart from the queue parts (its row is never due).
 const releaseOn=await releaseReady(env);
 const releaseId=releaseOn?await releaseAnchor(env,filmId,context.anchors):null;
 if(releaseOn)await ensureReleaseRow(env,{filmId,anchor:releaseId,row:rowOf('release','tmdb'),leaseId,generation,now});
 // A failed or held write leaves the part to its own recheck and never stops the step.
 const captureRelease=async(anchor,release)=>{
  if(!releaseOn||!anchor||!release)return null;
  const stop=await mayWrite();if(stop)return stop;
  try{await writeFilmRelease(env,{filmId,anchor,release,leaseId,generation,now});}
  catch(error){logFilmFailure(filmId,filmFailure(error,'core'),{part:'release'});}
  return null;
 };
 // The sources that have due work now. A row whose retry is in the future is not asked again; it counts as pending (transport) for the precedence rule.
 const dueNow=()=>[...byKey.values()].filter(row=>row.part!=='film'&&(!onlyParts||onlyParts.includes(row.part))&&applicable.includes(row.source)&&['due','deferred_repair'].includes(row.status)&&(!row.retryAt||row.retryAt<=now));
 let dueRows=dueNow();
 // ADR 0335: the TMDB rows this step works itself; the drainer compares the others with this step's answer
 const processed=new Set([...byKey.values()].filter(row=>row.source==='tmdb'&&row.part!=='film'&&['due','deferred_repair'].includes(row.status)).map(row=>row.part+'|'+row.slot));
 // A credits chunk row that already holds its persisted expected set is RESUMED from D1: completing persisted units never makes an upstream request.
 // A PUBLISHED credits plan: every slot 0..total-1 of ONE source holds the same expected-set digest and the same total. A partial or mixed set of chunk rows (a crash, an old slot) is NOT a plan and is never resumed:
 // it is replaced by a fresh fetch. Only the due rows of a published plan are resumed from D1.
 const publishedPlan=source=>{
  const rows=[...byKey.values()].filter(row=>row.part==='credits'&&row.source===source&&row.status!=='not_applicable'&&row.expected&&Array.isArray(row.expected.items));
  if(!rows.length)return null;
  const total=rows[0].expected.total,digest=rows[0].expected.digest;
  if(!Number.isInteger(total)||total<1||rows.length!==total||!rows.every(row=>row.expected.total===total&&row.expected.digest===digest))return null;
  const slots=new Set(rows.map(row=>row.slot));
  for(let i=0;i<total;i++)if(!slots.has(i))return null;
  return {total,digest,rows:rows.sort((a,b)=>a.slot-b.slot)};
 };
 const plans=Object.fromEntries(Plan.SOURCES.map(source=>[source,publishedPlan(source)]));
 // AIR-817 (ADR 0269 Decision 4): credit choice is LOCAL and made BEFORE any fetch. Mixed occupancy is visible, not a write freeze: applicable anchors and any published C1 expected set choose the source; extras of the other namespace stay. A single namespace whose source is not applicable still writes nothing. Only the credits rows of THIS step change; held and needs_attention rows are never rewritten; no row is created.
 const publishedSource=['letterboxd','tmdb'].find(source=>plans[source]&&applicable.includes(source))||null;
 // ADR 0269 amendment 2026-12-24: Letterboxd is kept once it has ANSWERED with credits for this Film (a published plan, resumed without waiting; credits this producer wrote, also after a re-arm drops the plan; or settled rows), so it
 // needs no refetch and the choice never moves back. A held row of a superseded anchor is no such evidence. A TMDB list verified empty hands the credits back to Letterboxd.
 const lbRows=[...byKey.values()].filter(row=>row.part==='credits'&&row.source==='letterboxd'&&row.reason!=='superseded_plan');
 const lbStored=applicable.includes('letterboxd')&&context.credits.some(item=>Plan.namespaceOf(item.person_id)==='letterboxd');
 // a settled row with no stored Letterboxd credit (an empty list) is no answer
 const lbSettled=row=>(lbStored&&['complete','complete_with_gaps'].includes(row.status)&&row.reason!=='credits_other_namespace')||(row.status==='due'&&row.reason==='name_link_pending');
 const letterboxdKept=!lbRows.some(row=>row.status==='needs_attention'&&!Plan.notFoundStopped(row))&&(!!plans.letterboxd||lbRows.some(row=>row.film?.wroteCredits)||(lbRows.length>0&&lbRows.every(lbSettled)));
 const tmdbEmpty=[...byKey.values()].some(row=>row.part==='credits'&&row.source==='tmdb'&&row.status==='complete_with_gaps'&&row.reason==='tmdb_no_credits');
 const creditChoice=Plan.creditSource(context.credits.map(item=>item.person_id),applicable,{publishedSource,letterboxdKept,tmdbEmpty});
 const choice=context.anchors.tv?{...creditChoice,source:applicable.includes('letterboxd')?'letterboxd':null}:creditChoice;
 let gapSettled=0;
 if(choice.source&&(!onlyParts||onlyParts.includes('credits'))){
  // A row the earlier preference typed `other_credit_source` reopens when its source is now the chosen one. No scan finds it: the Film is picked through its own due rows (for the earlier choice, the Letterboxd credits row).
  const occupancy=[...byKey.values()].filter(row=>row.part==='credits'&&row.source===choice.source&&((row.status==='complete_with_gaps'&&row.reason==='credits_other_namespace')||(row.status==='not_applicable'&&['other_credit_source','credits_namespace_not_applicable'].includes(row.reason))));
  for(const row of occupancy){
   const next={...row,status:'due',reason:null,gaps:null,failures:0,transportStreak:0,pendingSince:null,retryAt:null,dueSince:now};
   await putRow(env,ctx,next,{expectEpoch:row.refreshEpoch});byKey.set(key(row),next);
  }
  if(occupancy.length)dueRows=dueNow();
 }
 {
  const actionable=dueRows.filter(row=>row.part==='credits');
  const spaces=new Set(context.credits.map(item=>Plan.namespaceOf(item.person_id)).filter(Boolean));
  if(actionable.length&&!choice.source&&spaces.size>=1){
   const both=spaces.size>1;
   const [outcomeStatus,outcomeReason]=both?['complete_with_gaps',choice.gap]:['not_applicable','credits_namespace_not_applicable'];
   // the premise at COMMIT: both namespaces present, or only the one that was read
   const present=namespace=>`EXISTS (SELECT 1 FROM film_person_credit q WHERE q.film_id=? AND ${namespace==='tmdb'?"(q.person_id GLOB 'person:tmdb_actor/*' OR q.person_id GLOB 'person:tmdb_director/*')":"(q.person_id GLOB 'person:actor/*' OR q.person_id GLOB 'person:director/*')"})`;
   const only=[...spaces][0];
   const premise=both?{sql:`${present('letterboxd')} AND ${present('tmdb')}`,params:[filmId,filmId]}:{sql:`${present(only)} AND NOT ${present(only==='tmdb'?'letterboxd':'tmdb')}`,params:[filmId,filmId]};
   const settleCtx={...ctx,creditsGuard:premise};
   for(const row of actionable)await putRow(env,settleCtx,{...row,status:outcomeStatus,reason:outcomeReason,gaps:both?[choice.gap]:row.gaps,failures:0,transportStreak:0,pendingSince:null,retryAt:null},{expectEpoch:row.refreshEpoch});
   // what the guarded writes actually did is read back: a moved premise, epoch or fence changed nothing, and the Film is simply planned again from what is stored now
   const after=new Map((await readRows(env,filmId)).map(row=>[key(row),row]));
   const settled=actionable.filter(row=>after.get(key(row))?.status===outcomeStatus&&after.get(key(row))?.reason===outcomeReason);
   for(const row of actionable)if(after.has(key(row)))byKey.set(key(row),after.get(key(row)));
   if(settled.length<actionable.length)return {state:'replan',reason:'credits_moved'};
   gapSettled=settled.length;
   dueRows=dueRows.filter(row=>!settled.includes(row));
   report.gaps.push(both?choice.gap:'credits_namespace_not_applicable');
  }
 }
 report.gapSettled=gapSettled;
 // AIR-1013 (ADR 0276, and ADR 0283 for a Film admitted as TMDB TV): under Letterboxd credits, or TMDB credits on a Film that already stores Letterboxd ones, on a Film with a trusted TMDB id the same step links the two sources' Persons, and needs BOTH complete lists. Unwritten credits are still completed from D1 alone;
 // once the link of a plan is pending (`nameLink` of the Film row) its credits are all stored, and its rows are fetched again.
 let linking=false;
 // The link state of the Film, `{key, failures, transportStreak, pendingSince}` under `nameLink` of the Film row while the link is pending: one owner, so no other path that rewrites a credits row can reset or hide it.
 // what the TMDB list of the link answers for: the movie anchor, else the lone trusted TV id (never an enrichment source)
 let linkTarget=context.anchors.tmdb&&!context.anchors.tv?{scheme:'tmdb',id:context.anchors.tmdb.value}:null;
 const linkKey=digestOfPlan=>digestOfPlan+'|'+(linkTarget?.scheme==='tmdb_tv'?'tv:':'')+linkTarget?.id;
 if((choice.source==='letterboxd'||(choice.source==='tmdb'&&(lbStored||!!known.nameLink)&&applicable.includes('letterboxd')))&&dueRows.some(row=>row.part==='credits'&&row.source===choice.source)){
  if(!linkTarget){const tv=await readTvLinkAnchor(db(env),filmId);if(tv)linkTarget={scheme:'tmdb_tv',id:tv};}
  if(linkTarget){const schema=await readPersonSchema(env);linking=schema.verdict==='ready'&&schema.mode==='canonical';}
 }
 // AIR-1013: a plan persisted before the names were kept (two-element items) cannot name a Person, so it is replaced by a fresh fetch and never resumed.
 const namesKept=plan=>plan.rows.every(row=>row.expected.items.every(item=>item.length>2));
 const resumeRows=dueRows.filter(row=>row.part==='credits'&&!row.expected?.prune&&plans[row.source]&&plans[row.source].rows.includes(row)&&namesKept(plans[row.source])&&!(linking&&known.nameLink?.key===linkKey(plans[row.source].digest)));
 const otherCreditRow=item=>item.part==='credits'&&choice.source&&item.source!==choice.source&&(['due','deferred_repair'].includes(item.status)||(item.status==='complete_with_gaps'&&item.reason==='credits_other_namespace'));
 const typeOtherCreditSource=async()=>{
  if(!(choice.source&&(!onlyParts||onlyParts.includes('credits'))))return;
  for(const row of [...byKey.values()].filter(otherCreditRow))await putRow(env,ctx,{...row,status:'not_applicable',reason:'other_credit_source',retryAt:null},{expectEpoch:row.refreshEpoch});
 };
 // ADR 0269 Decision 4: a due credits sibling of the non-chosen source must not become an upstream request. Leave the row due until typeOtherCreditSource, which is epoch- and identity-fenced (after fetch, or on idle when nothing is fetched).
 const toFetch=[...new Set(dueRows.filter(row=>!resumeRows.includes(row)&&!(choice.source&&row.part==='credits'&&row.source!==choice.source)).map(row=>row.source))];
 // AIR-1036: while the Film still needs an agreement, a Letterboxd request always brings the TMDB core with it, even a TMDB core row parked below: one answer alone cannot agree. A TMDB row backing off for its own failure is left alone.
 if(!!context.anchors.letterboxd&&known.agreedAnchorDigest!==digest&&toFetch.includes('letterboxd')&&!toFetch.includes('tmdb')&&(!onlyParts||onlyParts.includes('core'))&&['due','deferred_repair'].includes(rowOf('core','tmdb')?.status)&&!rowOf('core','tmdb').failureClass)toFetch.push('tmdb');
 // A recorded Letterboxd agreement is required for credits writes. A published plan must not skip that check: without a fetch the gate stays closed, pending_since is never set, and the due credits rows remain immediately runnable.
 const agreementNeeded=!!context.anchors.letterboxd&&known.agreedAnchorDigest!==digest;
 if(agreementNeeded&&choice.source==='letterboxd'&&dueRows.some(row=>row.part==='credits')){
  const lbBackoff=[...byKey.values()].some(row=>row.source==='letterboxd'&&row.part!=='film'&&row.retryAt&&row.retryAt>now);
  if(!lbBackoff&&!toFetch.includes('letterboxd'))toFetch.push('letterboxd');
 }
 // TMDB credits beside stored Letterboxd ones ask the page too, for the link: its failure holds back no TMDB write.
 const lbWaitUntil=[...byKey.values()].filter(row=>row.source==='letterboxd'&&row.part!=='film'&&row.retryAt&&row.retryAt>now).map(row=>row.retryAt).sort().pop()||null;
 if(linking&&choice.source==='tmdb'&&!lbWaitUntil&&!toFetch.includes('letterboxd'))toFetch.push('letterboxd');
 if(!toFetch.length&&!resumeRows.length){
  await typeOtherCreditSource();
  return {state:'idle',gapSettled};
 }
 // waiting for a progressing publication: recheck the hold before any upstream request, so the wait repeats no probe
 if(toFetch.length&&(known.writeWaitSince||budget?.holdSuspected)&&budget&&typeof budget.writesHeld==='function'&&await budget.writesHeld())return partial(report,'held');
 progress.stage='fetch';
 report.fetched=[...toFetch];
 const lbAnchor=context.anchors.letterboxd,tmdbAnchor=context.anchors.tmdb;
 // the movie-only paths (the dead-id successor, the replaced ids, the movie detail queue) never see a TV token
 const movieAnchor=context.anchors.tv?null:tmdbAnchor;
 // the movie ids of a Film corrected to TV stay as history (ADR 0057 retired rows; `tmdb_dead` of the owner correction), and its Letterboxd page may keep showing one
 const retiredMovieIds=async()=>(await many(db(env),"SELECT e.value FROM film_external_id e WHERE e.film_id=? AND (e.scheme=? OR (e.scheme='tmdb' AND EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq))))",[filmId,DEAD_SCHEME])).map(item=>String(item.value));
 const answers={};
 // Watchlist first-core: retry_at = now unless an upstream cooldown is later. Keyed on outstanding first-core (no usable core), not on this pick using parts:['core'] — an ordinary live re-pick of the same Film must not apply the 15 min · 2^(streak−1) ladder.
 const immediateCore=!!firstCore||!!(!coreTurn&&onlyParts&&onlyParts.length===1&&onlyParts[0]==='core');
 await Promise.all(toFetch.map(async source=>{
  try{
   if(source==='letterboxd')answers.letterboxd=await sources.fetchLetterboxd(env,{lid:lbAnchor.value,tmdbAnchor:tmdbAnchor?.value??null,
    replaced:context.anchors.tv?await retiredMovieIds():movieAnchor?(await many(db(env),'SELECT value FROM film_external_id WHERE film_id=? AND scheme=?',[filmId,DEAD_SCHEME])).map(row=>row.value):[],coordinator,fetchImpl,tools});
   else if(source==='tmdb')answers.tmdb=await sources.fetchTmdb(env,{id:tmdbAnchor.value,coordinator,fetchImpl});
   else answers.wikidata=await sources.fetchWikidata(env,{tmdbId:tmdbAnchor.value,coordinator,fetchImpl});
  }catch(error){
   // A throw after send() (a non-Response, a missing body reader) used to escape processFilm and take the 1/5/15 deferral. Classify it as transport so Watchlist first-core can retry on the next tick.
   // A fetcher answers every upstream outcome itself, so a throw here is a defect: it is logged, or it would look like an ordinary network error (AIR-816).
   logFilmFailure(filmId,filmFailure(error,'fetch'),{source});
   answers[source]={status:'transport',reason:'network_error',kind:'network'};
  }
 }));
 // outcomes onto every row of the source
 progress.stage='outcomes';
 const recovered=[];
 const priorTmdbFailure=rowOf('core','tmdb')?.failureSignature??null; // ADR 0305: what put the part in repair, read before this run's outcome
 for(const [source,answer] of Object.entries(answers)){
  const rows=[...byKey.values()].filter(row=>row.source===source&&row.part!=='film'&&(!onlyParts||onlyParts.includes(row.part))&&['due','deferred_repair'].includes(row.status));
  const outcome=answer.status==='ok'?{type:'success'}:answer.status==='transport'?{type:'transport',cooldownUntil:answer.cooldownUntil,immediate:immediateCore}:answer.status==='disagreement'?{type:'owner_required'}:{type:'repairable',signature:answer.reason,responseDigest:await sha({source,reason:answer.reason,status:answer.httpStatus??null})};
  if(answer.status==='transport')report.transport.push({source,reason:answer.reason,cooldown:answer.reason==='upstream_cooldown'});
  if(answer.status==='failed')report.failed.push({source,reason:answer.reason});
  // Success is classified PER APPLICABLE PART: a 200 whose translations or credits section is unreadable is not a recovery of that part, so its counter is preserved here and incremented by the section-specific outcome below
  // (repeated identical malformed responses therefore reach quarantine instead of sitting at one failure).
  const ok=answer.status==='ok';
  const readable={
   core:ok&&Plan.unresolvedFields(answer.observation).length===0,
   localization:answer.title?.status!=='unreadable',
   credits:answer.credits?.status!=='unreadable',
  };
  if(ok){
   if(readable.core)recovered.push(['core',source]);
   if(readable.localization)recovered.push(['localization',source]);
   if(answer.credits?.status==='ok')recovered.push(['credits',source]);
  }
  let notFoundEnded=false;
  for(const row of rows){
   if(ok&&!readable[row.part])continue;
   const next=Plan.afterOutcome(row,outcome,now);
   if(answer.status==='disagreement')next.status='due'; // the Film row carries the disagreement; the part rows stay due until the owner retries
   if(Plan.notFoundStopped(next))notFoundEnded=true;
   if(JSON.stringify(next)!==JSON.stringify(row)){await putRow(env,ctx,next,{expectEpoch:row.refreshEpoch});byKey.set(key(row),next);}
  }
  // ADR 0219, amendment of 2026-12-26: one answer covers every part of the source, so a part that has just stopped takes the source's other runnable parts with it, a pick restricted to some parts included.
  if(notFoundEnded)for(const row of [...byKey.values()].filter(item=>item.source===source&&item.part!=='film'&&['due','deferred_repair'].includes(item.status)&&!Plan.resumableChunk(item))){
   const next={...row,status:'needs_attention',reason:Plan.NOT_FOUND_STOPPED,failureClass:'repairable',failureSignature:'not_found',pendingSince:null,retryAt:null};
   await putRow(env,ctx,next,{expectEpoch:row.refreshEpoch});byKey.set(key(row),next);
  }
  // Agreement still open: a Letterboxd transport or repair outcome must land on the core row even when core is already settled, so the existing 72 h fallback clock can start and its retry_at can park credits. Status stays settled.
  if(source==='letterboxd'&&agreementNeeded&&answer.status!=='ok'&&answer.status!=='disagreement'){
   const core=rowOf('core','letterboxd');
   if(core&&!['due','deferred_repair'].includes(core.status)&&!Plan.notFoundStopped(core)){
    const next=Plan.afterOutcome(core,outcome,now);
    const kept={...next,status:core.status,reason:core.reason};
    if(JSON.stringify(kept)!==JSON.stringify(core)){await putRow(env,ctx,kept,{expectEpoch:core.refreshEpoch});byKey.set(key(core),kept);}
   }
  }
 }
 // SOURCE RECOVERY (ADR 0219 decision 7), classified per part and BOUNDED: a valid section of a source wakes only the deferred repairable items of THAT part and source in other Films, at most REPAIR_WAKE_LIMIT per success, and
 // only items whose last attempt is older than REPAIR_WAKE_MIN_AGE_MS, so repeated unrelated successes cannot create a hot loop; settled parts are untouched. An item that answers `not found` is never woken (amendment of 2026-12-26):
// another Film's success says nothing about an entity its source does not have.
 // One statement for the whole fetch round, not one per section. Each valid pair seeks the repair index and keeps its own oldest LIMIT, including held rows (a wake does not unhold them).
 if(recovered.length){
  const guard=guardSql(ctx),cutoff=new Date(Date.parse(now)-REPAIR_WAKE_MIN_AGE_MS).toISOString();
  const ordered=`SELECT rowid AS id FROM catalog_enrichment_state WHERE part=? AND source=? AND status='deferred_repair' AND failure_class='repairable' AND COALESCE(failure_signature,'')<>'not_found' AND retry_at IS NOT NULL AND retry_at>? AND film_id<>? AND updated_at<=? ORDER BY updated_at,rowid LIMIT ?`;
  const arms=recovered.map(()=>`SELECT id FROM (${ordered})`).join(' UNION ALL ');
  await db(env).prepare(`UPDATE catalog_enrichment_state SET retry_at=NULL,updated_at=? WHERE rowid IN (SELECT id FROM (${arms})) AND ${guard.sql}`)
   .bind(now,...recovered.flatMap(([part,source])=>[part,source,now,filmId,cutoff,REPAIR_WAKE_LIMIT]),...guard.params).run().catch(()=>{});
 }
 // ADR 0305: the trusted TMDB movie id answers 404 and the core part is already in deferred repair. A paced, bounded look for the successor record of the same work.
 if(deadTmdbDue({answer:answers.tmdb,row:rowOf('core','tmdb'),priorFailure:priorTmdbFailure,anchor:movieAnchor,state:filmRow.film?.deadTmdb,now})&&deadIds.left>0){
  const stop=await mayWrite();if(stop)return partial(report,stop);
  deadIds.left--;
  const found=await followDeadTmdbId(env,{filmId,tmdbId:tmdbAnchor.value,contractVersion:context.film.contractVersion,now,coordinator,fetchImpl,tools,
   guards:[Plan.anchorSetGuard(filmId,context.anchors),Plan.leaseGuard(leaseId,now),Plan.controlGuard(generation)],
   record:async deadTmdb=>{filmRow={...filmRow,film:{...filmRow.film,deadTmdb}};writeWait.filmRow=filmRow;writeWait.known=filmRow.film;await putRow(env,ctx,filmRow,{expectEpoch:filmRow.planEpoch});}});
  report.deadTmdb=found;
  if(found.moved)return {state:'replan',reason:'tmdb_successor',report};
 }
 // a page disagreement stops every source for this Film (decision 2): nothing is written
 const disagreement=Object.values(answers).find(answer=>answer.status==='disagreement');
 if(disagreement){
  report.disagreement={reasons:disagreement.reasons,hints:disagreement.hints};
  await putRow(env,ctx,{...filmRow,status:'identity_disagreement',planEpoch:filmRow.planEpoch,film:{...known,disagreement:{reasons:disagreement.reasons,at:now,source:'letterboxd'}}},{expectEpoch:filmRow.planEpoch});
  return {state:'blocked',reason:'identity_disagreement',report};
 }
 // ADR 0244 amendment: countries and characters of the answer already in hand. A failure or a held write leaves the Film queued for the background fill and never stops the step.
 if(answers.tmdb?.status==='ok'&&answers.tmdb.detail&&!await mayWrite()){
  try{
   if(context.anchors.tv)await writeFilmTvCountries(env,{filmId,tvToken:tmdbAnchor.value,countries:answers.tmdb.detail.countries,now});
   else await writeFilmTmdbDetail(env,{filmId,tmdbId:tmdbAnchor.value,detail:answers.tmdb.detail,now});
  }
  catch(error){if(!missingSchema(error))logFilmFailure(filmId,filmFailure(error,'core'),{part:'tmdb_detail'});}
 }
 if(answers.tmdb?.status==='ok'&&releaseId?.scheme===(context.anchors.tv?'tmdb_tv':'tmdb')){const stop=await captureRelease(releaseId,answers.tmdb.release);if(stop)return partial(report,stop);}
 progress.stage='core';
 const letterboxdAnswer=answers.letterboxd;
 let agreed=known.agreedAnchorDigest===digest;
 if(letterboxdAnswer?.status==='ok'&&letterboxdAnswer.agreed){agreed=true;if(known.agreedAnchorDigest!==digest){filmRow={...filmRow,film:{...(filmRow.film||{}),agreedAnchorDigest:digest,anchorCheckedAt:now}};await putRow(env,ctx,filmRow,{expectEpoch:filmRow.planEpoch});}}
 if(letterboxdAnswer?.hints?.length)report.hints.push(...letterboxdAnswer.hints);
 const hasLb=!!lbAnchor;
 const pendingSince=Object.fromEntries(['letterboxd','tmdb'].map(source=>[source,rowOf('core',source)?.pendingSince||null]));
 // a source with a future retry that was not asked this tick is pending transport (its pending_since decides the fallback), never a local failure
 const asAnswer=source=>{
  if(!applicable.includes(source))return undefined;
  const answer=answers[source];
  if(answer){return answer.status==='ok'?{status:'ok',fields:answer.fields,coverage:Object.fromEntries(Object.entries(answer.observation||{}).map(([name,item])=>[name,item?.coverage])),language:Object.fromEntries(Object.entries(answer.observation||{}).map(([name,item])=>[name,item?.language??null]))}:answer.status==='transport'?{status:'transport'}:{status:'failed'};}
  const row=rowOf('core',source);
  if(row&&['complete','complete_with_gaps'].includes(row.status)){
   // a settled source that is NOT asked now is not an absence; what it verified when it settled, under THIS anchor set, is retained in its core row and composes across independent retries (a changed anchor set or a reopen invalidates it)
   const note=row.film?.coverage;
   return {status:'ok',fields:{},...(note&&note.anchorDigest===digest&&Array.isArray(note.absent)?{coverage:Object.fromEntries(note.absent.map(name=>[name,'absent'])),retained:true}:{})};
  }
  return row?.pendingSince?{status:'transport'}:{status:'stopped'};
 };
 const coreAnswers={letterboxd:asAnswer('letterboxd'),tmdb:asAnswer('tmdb')};
 const stored=context.stored;
 const core=Plan.decideCore({applicable,hasLetterboxdAnchor:hasLb,agreed,disagreement:false,stored,answers:coreAnswers,pendingSince,now,firstCore});
 report.conflicts.push(...core.conflicts);
 // an id of the TMDB genre list with no entry in the reviewed mapping is a visible coverage GAP: the part completes with it, never as a silent partial genre set (ADR 0224)
 if(answers.tmdb?.status==='ok'&&(answers.tmdb.observation?.genres?.unmapped||[]).length&&!core.gaps.includes('genres_unmapped'))core.gaps.push('genres_unmapped');
 const metadataEligible=!context.locked&&dueRows.some(row=>row.part==='core');
 // A source settles its core row only when it was FETCHED this tick and its observation is complete coverage. An unfetched or failed source keeps its row, version and counters exactly as they were; an OK answer with an unreadable
 // or ambiguous field is repairable (below), never a settlement and never a version.
 const settles=source=>answers[source]?.status==='ok'&&Plan.unresolvedFields(answers[source].observation).length===0;
 // ADR 0214 decisions 5 and 10, ADR 0224 (AIR-633): what this fetch offers the one writer for a nonblank field. Only a DUE core part plans it (the fetch was made for it); the writer's comparator and language guards decide and count each one.
 const replacements=metadataEligible?Plan.planReplacements({provenance:context.provenance,applicable,hasLetterboxdAnchor:hasLb,agreed,stored,answers:coreAnswers,locked:context.locked,fills:core.writes}):{offers:{},pending:[],fillOverrides:{},supersededKept:[]};
 for(const [field,override] of Object.entries(replacements.fillOverrides))core.writes[field]={source:override.source,value:override.value};
 for(const [field,offer] of Object.entries(replacements.offers))core.writes[field]={source:offer.source,value:offer.value,offer:offer.mode};
 // ADR 0335 decision 3: a refresh offers no TMDB runtime over a Letterboxd one, attributed or (on a Film with a Letterboxd anchor) unattributed. A blank runtime is still filled.
 const runtimeSource=context.provenance.fields.runtime?.source??null;
 if(rowOf('core','tmdb')?.film?.refresh&&core.writes.runtime?.source==='tmdb'&&!Plan.blank(stored.runtime)&&(runtimeSource==='letterboxd'||(!runtimeSource&&hasLb)))delete core.writes.runtime;
 const writeFields=Object.keys(core.writes);
 report.provenance.offered=(report.provenance.offered||0)+Object.keys(replacements.offers).length;
 report.provenance.superseded_kept=(report.provenance.superseded_kept||0)+replacements.supersededKept.length;
 // A Russian upgrade that off or hold cannot make is recorded as ONE inbox signal (source_changed for the whole core part, held by the signal reader until the mode is enforce and by the control fence like every signal).
 // It is published INSIDE this plan's fence (lease, control generation, identity, anchor set, plan epoch, and the provenance mode and revision the plan read), so a stale fetch, a lost lease or a mode change publishes nothing; the signal
 // is read back, and when the publication does not hold the part is NOT settled (it stays due and is replanned). The digest binds the waiting values and the provenance revision: an identical observation re-arms nothing, a new Russian
 // value or a new mode era does. Schema absent: nothing can be held, nothing is published (fail closed).
 const emitUpgrade=async()=>{
  const waiting=replacements.pending.filter(item=>item.reason==='language_upgrade');
  if(!waiting.length||context.provenance.mode==='enforce'||context.provenance.revision===null)return true;
  const digestOfWaiting=await sha({upgrade:waiting.map(item=>[item.field,item.source,item.value]),mode:context.provenance.mode,revision:context.provenance.revision});
  const [statement,params]=emitUpgradeStatement({subject:filmId,digest:digestOfWaiting,at:now,guard:guardSql(ctx),mode:context.provenance.mode,revision:context.provenance.revision});
  await db(env).prepare(statement).bind(...params).run();
  const held=await one(db(env),"SELECT cause_digest FROM enrichment_signal WHERE kind='source_changed' AND subject=? AND source='' AND part='core'",[filmId]);
  if(held?.cause_digest!==digestOfWaiting)return false;
  report.provenance.upgrades_waiting=(report.provenance.upgrades_waiting||0)+waiting.length;
  return true;
 };
 // The owner-review lists of the Film row. In enforce `storedDiffers` is derived from what the writer ACTUALLY refused (`stored_differs`), never from a pre-comparator comparison (a successful replacement is not a refusal); off and hold keep
 // the planner's list. `supersededKept` is recomputed on every settled evaluation and CLEARED when the value was reconfirmed or replaced, or the source no longer settles it as absent.
 const provenanceGuard=context.provenance.revision===null?null:{sql:'EXISTS (SELECT 1 FROM film_metadata_provenance_control WHERE id=1 AND mode=? AND revision=?)',params:[context.provenance.mode,context.provenance.revision]};
 const coreCtx=provenanceGuard?{...ctx,provenanceGuard}:ctx;
 const coverageNote=(source,g2=null)=>({anchorDigest:digest,absent:Object.entries(answers[source]?.observation||{}).filter(([,item])=>item?.coverage==='absent').map(([name])=>name),...(g2?{originalTitle:g2}:{})});
 // The Film outcome projection (owner-review lists). In enforce `storedDiffers` is derived from what the writer ACTUALLY refused (`stored_differs`), never from a pre-comparator comparison. `supersededKept` is PRESERVED until it is genuinely
 // resolved: the writer actually replaced or adopted a value for the field in THIS write (its own `changes`), or the stored value no longer reads `superseded`. A planned offer that the writer refused, a stale no-op or a refused downgrade
 // resolves nothing. An anchor change invalidates the old-anchor finding at the anchor check. -> the Film row to publish, or null when there is nothing to record.
 const filmProjection=async(refused=[],changes=[])=>{
  const enforcing=context.provenance.mode==='enforce';
  const storedDiffers=enforcing?core.storedDiffers.filter(item=>refused.some(skip=>skip.field===item.field&&skip.reason==='stored_differs')):core.storedDiffers;
  const refreshed=(await readRows(env,filmId)).find(row=>row.part==='film');
  const prior=refreshed.film?.supersededKept||[];
  let supersededKept=prior;
  if(enforcing){
   const actually=field=>['replace:','adopt:'].some(prefix=>changes.includes(prefix+field));
   const resolved=field=>actually(field)||(context.provenance.fields[field]?.name??'unknown')!=='superseded';
   supersededKept=[...new Set([...prior.filter(field=>!resolved(field)),...replacements.supersededKept])];
  }
  if(!(core.fallbackFill.length||core.unconfirmedAgreement.length||storedDiffers.length||supersededKept.length||prior.length||(refreshed.film?.storedDiffers||[]).length))return null;
  const {supersededKept:_old,...rest}=refreshed.film||{};
  return {...refreshed,film:{...rest,fallbackFill:core.fallbackFill,unconfirmedAgreement:core.unconfirmedAgreement,storedDiffers,...(supersededKept.length?{supersededKept}:{}),writtenFields:[...new Set([...(refreshed.film?.writtenFields||[]),...report.written])]}};
 };
 // AIR-933 G2: when the identity-checked TMDB detail carries a verified non-blank original_title, pass it into the same receipted writeFilmFacts as film.originalTitle with source=tmdb plus value-bound titleProof (never movie.title, localization, EPG or LID).
 // The writer's ranked order (owner > dictionary > tmdb > …), reviewed/owner protection, same-value adoption/attestation and blank refusal decide; an absent/unreadable original is typed and clears nothing. Outside CORE_FIELDS, so a title attestation can open the writer even when every scalar is already filled.
 const tmdbOriginal=answers.tmdb?.status==='ok'?answers.tmdb.observation?.originalTitle:null;
 const originalTitleValue=tmdbOriginal?.coverage==='verified'&&typeof tmdbOriginal.value==='string'&&tmdbOriginal.value.trim()?tmdbOriginal.value.trim():null;
 const titleAttest=!!originalTitleValue;
 const titleProof=titleAttest&&tmdbAnchor?.value!=null&&String(tmdbAnchor.value)!==''?{field:'original_title',value:originalTitleValue,anchor:{scheme:'tmdb',value:String(tmdbAnchor.value)}}:null;
 // Durable G2 outcome from a single revision-bound read of stored title/carrier/standing (never from unit state or the mere presence of titleProof). Observation-only outcomes when TMDB has no verified original to offer.
 // Publication of every durable G2 coverage note re-asserts this Film revision; if the witness moved, the publish writes nothing and the part stays due for replan.
 const readTitleFacts=async()=>{
  const row=await one(db(env),"SELECT f.original_title AS original_title,d.status AS identity_status,d.authority AS identity_authority,d.provenance_json AS provenance_json,COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=f.id),0) AS revision FROM film f LEFT JOIN film_dimension d ON d.film_id=f.id AND d.dimension='identity' WHERE f.id=?",[filmId]);
  if(!row)return null;
  return {originalTitle:row.original_title??null,identityStatus:row.identity_status??null,identityAuthority:row.identity_authority??null,titleSource:readTitleSource({provenance_json:row.provenance_json}),revision:Number(row.revision||0)};
 };
 const filmRevisionGuard=revision=>({sql:`COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=?),0)=?`,params:[filmId,Number(revision)||0]});
 const g2FromStored=async({wrote=false}={})=>{
  const observation=answers.tmdb?.status==='ok'?tmdbOriginal:null;
  if(!titleAttest)return {g2:classifyStoredOriginalTitleG2({facts:null,observation,offeredValue:null}),facts:null};
  const facts=await readTitleFacts();
  const trustedTmdbId=tmdbAnchor?.value!=null?String(tmdbAnchor.value):null;
  return {g2:classifyStoredOriginalTitleG2({facts,observation,offeredValue:originalTitleValue,trustedTmdbId,wrote}),facts};
 };
 const titleDigest=originalTitleValue?await Plan.digestOf({originalTitle:originalTitleValue}):null;
 // (only while the refresh is acting: `off` and `observe` record no digest)
 const titleNote=source=>source==='tmdb'&&titleDigest&&env?.FILM_SOURCE_REFRESH==='on'&&context.provenance.mode==='enforce'?{originalTitleDigest:titleDigest}:{};
 const g2PublishCtx=(base,facts)=>facts&&Number.isFinite(facts.revision)?{...base,filmRevisionGuard:filmRevisionGuard(facts.revision)}:base;
 // Keep the classified {g2,facts} pair together for every later durable publish (never re-read a fresh revision under a stale outcome).
 let durableG2=null;
 if(metadataEligible&&(writeFields.length||titleAttest)){
  const sourceRow=rowOf('core',writeFields.length?core.writes[writeFields[0]].source:'tmdb')||rowOf('core',applicable.find(name=>answers[name]?.status==='ok')||applicable[0]);
  if(!sourceRow){/* a title attestation without a due core row cannot be fenced; leave the part due */}
  else{
  const sync=writeFields.length?CORE_FIELDS.every(field=>!Plan.blank(stored[field])||core.writes[field]):false;
  const anchorGuard=Plan.anchorSetGuard(filmId,context.anchors);
  // a blank fill keeps its blank guard; an offered replacement, adoption or absence is fenced by the Film revision of the writer instead (ADR 0214 decision 12)
  const guards=[...writeFields.filter(field=>!core.writes[field].offer).map(field=>Plan.blankFieldGuard(filmId,field)),anchorGuard,Plan.epochGuard(filmId,{part:'core',source:sourceRow.source,refreshEpoch:sourceRow.refreshEpoch,planEpoch:filmRow.planEpoch}),lockGuard(filmId),Plan.leaseGuard(leaseId,now),Plan.controlGuard(generation),...(provenanceGuard?[provenanceGuard]:[])];
  // ADR 0214 decision 4 and ADR 0224: every core write DECLARES, per field, the source, the anchor it relied on, its observation time, the agreement digest it holds and, from the typed observation, the language and basis that the written
  // value carries (the single conversion `Plan.declarationOf`; a field that carries no language declares none). The provenance writer of AIR-631 reads `metadata.declared`; a writer or a mode that does not know it ignores it and
  // the statements are unchanged.
  const declared=Object.fromEntries(writeFields.map(field=>{
   const source=core.writes[field].source,anchor=context.anchors[source];
   const typed=Plan.declarationOf(field,source,anchor,answers[source]?.observation?.[field]);
   // the typed observation's verified tag is declared as it is (any normalized two-letter tag, ADR 0224 P1-A); the provenance writer persists it where the schema holds it (migration 0053) and otherwise stores it as unknown
   const tag=!!(typed&&typed.language);
   return [field,{source,anchor:{scheme:source,value:anchor?.value??''},observedAt:now,agreedAnchorDigest:agreed?digest:null,...(tag?{language:typed.language,languageBasis:typed.languageBasis}:{})}];
  }));
  const filmFacts={contractVersion:context.film.contractVersion,...(titleAttest?{originalTitle:originalTitleValue,source:'tmdb',...(titleProof?{titleProof}:{})}:{})};
  const metadata=writeFields.length?{updatedAt:now,declared,...Object.fromEntries(writeFields.map(field=>[field,core.writes[field].value]))}:undefined;
  const input={id:filmId,at:now,film:filmFacts,...(metadata?{metadata}:{}),...(sync?{sync:{metadataAt:now}}:{}),requireExisting:true,guards,leaseId};
  {const stop=await mayWrite();if(stop)return partial(report,stop);}
  const unit=await runUnit(env,{kind:'facts',unitKey:unitKeys.core(filmId),input,now:()=>now});
  report.units.push({part:'core',state:unit.state});
  // ATTEMPTED (offered) is counted above; COMMITTED effects come from the writer's own counts of an applied batch, and a refusal-only or no-op plan reports the refusals its pre-plan computed. A settled replay counts nothing (no double counting).
  if(unit.state==='applied')addProvenance(report.provenance,unit.result?.provenance??unit.provenance);
  else if(unit.state==='noop')addProvenance(report.provenance,{refusals:unit.provenance?.refusals,source_absent:unit.provenance?.source_absent,provenance_mismatch:unit.provenance?.provenance_mismatch});
  if(['applied','noop','settled'].includes(unit.state)){
   // `written` names the VALUES that actually changed (a fill or a replacement; an adoption or an `agreed` audit moves provenance only); before provenance (off) a fill is its field
   const changed=unit.result?.changes;
   const skipped=unit.result?.skipped||unit.skipped||[];
   report.written.push(...(Array.isArray(changed)&&context.provenance.mode!=='off'?writeFields.filter(field=>changed.some(item=>['provenance:','replace:'].some(prefix=>String(item)===prefix+field))):unit.state==='applied'?writeFields.filter(field=>!core.writes[field].offer):[]));
   // the typed declarations of what was offered: the one explicit boundary to a provenance writer (AIR-631); each value is bound to the language and basis its observation carried
   report.declarations=writeFields.map(name=>({field:name,...declared[name]}));
   const wroteTitle=unit.state==='applied'&&Array.isArray(changed)&&changed.some(item=>item==='film'||item==='titleSource');
   durableG2=await g2FromStored({wrote:wroteTitle});
   const g2=durableG2.g2;
   if(g2)report.originalTitle=g2;
   if(!await emitUpgrade())return {state:'done',report:{...report,upgradeNotPublished:true}};
   const next=[...byKey.values()].filter(row=>row.part==='core'&&applicable.includes(row.source)&&settles(row.source));
   const entries=[];
   // Settle only when six-field core settles. Incomplete-core G2 is published once below (repairable path), never as a second unguarded due-row write.
   for(const row of next){
    const complete=core.complete||CORE_FIELDS.every(field=>!Plan.blank(stored[field])||core.writes[field]);
    entries.push({row:{...row,status:complete?(core.gaps.length?'complete_with_gaps':'complete'):row.status,gaps:core.gaps,conflicts:core.conflicts,hints:report.hints,sourceVersion:await Plan.coreVersion(row.source,row.anchor,answers[row.source]?.observation),failures:0,transportStreak:0,pendingSince:null,retryAt:null,film:{...(row.film||{}),...titleNote(row.source),fallbackFill:core.fallbackFill,unconfirmedAgreement:core.unconfirmedAgreement,coverage:coverageNote(row.source,row.source==='tmdb'?g2:null)}},expectEpoch:row.refreshEpoch});
   }
   // the core completions and the Film outcome projection are ONE guarded transaction: both persist, or the part stays due and replans (a moved provenance mode, Film revision witness for G2, a lost lease or a failed batch publishes neither)
   const projection=await filmProjection(skipped,Array.isArray(changed)?changed:[]);
   if(projection)entries.push({row:projection,expectEpoch:projection.planEpoch});
   await putAtomicGuarded(env,g2&&next.some(row=>row.source==='tmdb')?g2PublishCtx(coreCtx,durableG2.facts):coreCtx,entries);
  }
  }
 }else if(metadataEligible&&core.complete){
  // A refresh whose verified answer has nothing left to offer (every field settled, kept or pinned, and no TMDB original_title attestation owed) still COMPLETES the part and stores the comparable source version of what was verified: without it a reopened part
  // (a verified source change) would stay due for ever and a later equal observation could never be told from a change.
  if(!await emitUpgrade())return {state:'done',report:{...report,upgradeNotPublished:true}};
  durableG2=await g2FromStored({wrote:false});
  const g2=durableG2.g2;
  if(g2)report.originalTitle=g2;
  const entries=[];
  for(const row of [...byKey.values()].filter(item=>item.part==='core'&&applicable.includes(item.source)&&settles(item.source)&&['due','deferred_repair'].includes(item.status))){
   entries.push({row:{...row,status:core.gaps.length?'complete_with_gaps':'complete',gaps:core.gaps,conflicts:core.conflicts,hints:report.hints,sourceVersion:await Plan.coreVersion(row.source,row.anchor,answers[row.source].observation),failures:0,transportStreak:0,pendingSince:null,retryAt:null,film:{...(row.film||{}),...titleNote(row.source),fallbackFill:core.fallbackFill,unconfirmedAgreement:core.unconfirmedAgreement,coverage:coverageNote(row.source,row.source==='tmdb'?g2:null)}},expectEpoch:row.refreshEpoch});
  }
  const projection=await filmProjection([],[]);
  if(projection)entries.push({row:projection,expectEpoch:projection.planEpoch});
  await putAtomicGuarded(env,g2&&entries.some(item=>item.row.source==='tmdb')?g2PublishCtx(coreCtx,durableG2.facts):coreCtx,entries);
 }
 // An OK answer whose observation has an unreadable or ambiguous field: the sections that ARE valid may fill (above), but the source's core part is REPAIRABLE (it backs off and counts like any malformed section, with the existing
 // quarantine and recovery), never settled, never given a version and never a reason to clear its counters. Durable G2 for tmdb is published here once from the same {g2,facts} pair (never a stale outcome under a freshly re-read revision).
 for(const source of ['letterboxd','tmdb']){
  const row=rowOf('core',source);
  if(!row||!answers[source]||answers[source].status!=='ok'||settles(source)||!['due','deferred_repair'].includes(row.status))continue;
  const unresolved=Plan.unresolvedFields(answers[source].observation);
  let g2=null,g2Facts=null;
  if(source==='tmdb'){
   if(durableG2){g2=durableG2.g2;g2Facts=durableG2.facts;}
   else{durableG2=await g2FromStored({wrote:false});g2=durableG2.g2;g2Facts=durableG2.facts;if(g2)report.originalTitle=g2;}
  }
  await putRow(env,g2?g2PublishCtx(coreCtx,g2Facts):ctx,{...Plan.afterOutcome(row,{type:'repairable',signature:'incomplete_core_coverage',responseDigest:await sha({source,unresolved})},now),reason:'incomplete_core_coverage',...(g2?{film:{...(row.film||{}),coverage:coverageNote(source,g2)}}:{})},{expectEpoch:row.refreshEpoch});
 }
 progress.stage='localization';
 // ---- localization: each applicable source writes its OWN row, needing only its own anchor ----
 for(const source of Plan.SOURCES){
  if(onlyParts&&!onlyParts.includes('localization'))break; // a pick restricted to other parts leaves localization due for the ordinary service
  const row=rowOf('localization',source);
  const answer=answers[source];
  if(!row||!answer||answer.status!=='ok'||!['due','deferred_repair'].includes(row.status))continue;
  const title=answer.title;
  // a missing or malformed section is a REPAIRABLE failure: it backs off (1 h, 6 h, 24 h at the cap) and counts, never an immediate endless retry
  if(!title||title.status==='unreadable'){await putRow(env,ctx,{...Plan.afterOutcome(row,{type:'repairable',signature:'unreadable_translations',responseDigest:await sha({source,reason:'unreadable_translations'})},now),reason:'unreadable_translations'},{expectEpoch:row.refreshEpoch});continue;}
  // ADR 0279: the other distribution titles are written BEFORE the row can turn terminal, so "titles fetched" covers them. Aliases only, through the fenced Film writer (idempotent in content): the display title is not touched.
  if(answer.alternatives?.length){
   const stored=new Set((await many(database(env),"SELECT value FROM film_alias WHERE film_id=? AND kind='alternative_ru'",[filmId])).map(item=>item.value));
   const missing=answer.alternatives.filter(value=>!stored.has(value));
   if(missing.length){
    {const stop=await mayWrite();if(stop)return partial(report,stop);}
    const revision=Number((await one(database(env),"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[filmId]))?.revision??0);
    await mutateFilm(env,{id:filmId,expectedRevision:revision,at:now,requireExisting:true,film:{contractVersion:context.film.contractVersion,aliases:missing.map(value=>({kind:'alternative_ru',value,provenance:{source,anchor:row.anchor}}))},
     guards:[Plan.anchorSetGuard(filmId,context.anchors),Plan.epochGuard(filmId,{part:'localization',source,refreshEpoch:row.refreshEpoch,planEpoch:filmRow.planEpoch}),Plan.leaseGuard(leaseId,now),Plan.controlGuard(generation)]});
   }
  }
  if(title.status==='ambiguous'){await putRow(env,ctx,{...row,status:'needs_attention',reason:'ambiguous_translation',failureClass:'owner_required'},{expectEpoch:row.refreshEpoch});continue;}
  // unsupported coverage (the Letterboxd page has no typed title): the source cannot supply this part, which is neither a failure nor a verified absence
  if(title.status==='unsupported'){await putRow(env,ctx,{...row,status:'not_applicable',reason:'no_typed_title_in_source',failures:0,retryAt:null,pendingSince:null},{expectEpoch:row.refreshEpoch});continue;}
  if(title.status==='absent'){await putRow(env,ctx,{...row,status:'complete_with_gaps',reason:'no_russian_title',gaps:['no_russian_title'],sourceVersion:await Plan.localizationVersion(source,row.anchor,title),failures:0,retryAt:null,pendingSince:null},{expectEpoch:row.refreshEpoch});continue;}
  const sourceVersion=await Plan.localizationVersion(source,row.anchor,title);
  const input={id:filmId,at:now,film:{contractVersion:context.film.contractVersion},localization:{sources:[{source,value:title.value,sourceVersion,observedAt:now,provenance:{anchor:row.anchor}}]},requireExisting:true,leaseId,
   guards:[Plan.anchorSetGuard(filmId,context.anchors),Plan.epochGuard(filmId,{part:'localization',source,refreshEpoch:row.refreshEpoch,planEpoch:filmRow.planEpoch}),Plan.leaseGuard(leaseId,now),Plan.controlGuard(generation)]};
  {const stop=await mayWrite();if(stop)return partial(report,stop);}
  const unit=await runUnit(env,{kind:'facts',unitKey:unitKeys.localization(filmId,source),input,now:()=>now});
  report.units.push({part:'localization',source,state:unit.state});
  if(['applied','noop','settled'].includes(unit.state))await putRow(env,ctx,{...row,status:'complete',sourceVersion,failures:0,retryAt:null,pendingSince:null,reason:null},{expectEpoch:row.refreshEpoch});
 }
 progress.stage='credits';
 // ---- credits: one namespace per Film, the expected set paged into chunk rows, Persons first ----
 // only the chosen source's own due rows: a fetch made for another part never rewrites a held or settled credits plan because the other source's row is due
 const creditsDue=dueRows.some(row=>row.part==='credits'&&row.source===choice.source);
 // a complete response whose credits section is unreadable is repairable too: it backs off and is rechecked, never read as "no credits"
 {const source=['letterboxd','tmdb'].find(name=>answers[name]?.status==='ok'&&answers[name].credits?.status==='unreadable');
  const row=source&&rowOf('credits',source);
  if(row&&['due','deferred_repair'].includes(row.status))await putRow(env,ctx,{...Plan.afterOutcome(row,{type:'repairable',signature:'unreadable_credits',responseDigest:await sha({source,reason:'unreadable_credits'})},now),reason:'unreadable_credits'},{expectEpoch:row.refreshEpoch});}
 // the credit source is fixed by the first plan and never reopened for another source: the other applicable sources have no credits to give
 await typeOtherCreditSource();
 if(creditsDue&&choice.source){
  // The expected set comes from a FRESH complete response, or - when persisted chunk rows already hold it - from D1 alone (a resume makes no upstream request).
  const fresh=answers[choice.source]?.status==='ok'&&answers[choice.source].credits.status==='ok'?answers[choice.source].credits.items:null;
  const persisted=plans[choice.source]?resumeRows.filter(row=>row.source===choice.source).sort((a,b)=>a.slot-b.slot):[];
  let expected=null,chunks=null,digestOfSet=null,creditsVersion=null;
  if(fresh){
   expected=Plan.expectedCredits(choice.source,fresh);
   if(answers[choice.source]?.credits?.directorsRecognized===false)expected.gaps.push({gap:'directors_not_recognized'});
   chunks=Plan.chunkCredits(expected.items);
   digestOfSet=await Plan.expectedDigest(expected.items);
   creditsVersion=await Plan.creditsVersion(choice.source,rowOf('credits',choice.source)?.anchor??null,answers[choice.source].credits);
  }else if(persisted.length){
   const planRows=plans[choice.source].rows;
   chunks=planRows.map(row=>({slot:row.slot,items:row.expected.items.map(([personId,role,name,originalName])=>({personId,role,roleId:personId.slice('person:'.length),name,originalName}))}));
   expected={items:chunks.flatMap(chunk=>chunk.items),gaps:(planRows.find(row=>row.gaps)?.gaps)||[]};
   digestOfSet=plans[choice.source].digest;
  }
  // ADR 0269 amendment 2026-12-24: a TMDB list is fetched by the verified TMDB id and waits for no Letterboxd agreement; a known disagreement has already stopped the step.
  const gateOpen=!hasLb||agreed||choice.source==='tmdb';
  if(expected&&gateOpen){
   // A verified empty expected set has no chunk slots, so the published-plan invariant total>=1 never holds and the due row would otherwise stay immediately runnable.
   if(!expected.items.length&&choice.source==='tmdb'&&hasLb){
    // ADR 0269 amendment 2026-12-24: a verified empty TMDB list on a Film with Letterboxd is typed and hands the credits back to Letterboxd (its row reopens). An unreadable list is not this case: it stays repairable.
    const current=await readRows(env,filmId);
    // the reopened Letterboxd row waits out a backoff its other parts already hold, so the fallback asks no failing page early
    const lbRetry=current.filter(item=>item.source==='letterboxd'&&item.part!=='film'&&item.retryAt>now).map(item=>item.retryAt).sort().pop()||null;
    for(const row of current.filter(item=>item.part==='credits')){
     if(row.source==='tmdb'&&['due','deferred_repair'].includes(row.status))await putRow(env,ctx,{...row,status:'complete_with_gaps',reason:'tmdb_no_credits',gaps:['tmdb_no_credits'],sourceVersion:creditsVersion??row.sourceVersion,failures:0,retryAt:null,pendingSince:null},{expectEpoch:row.refreshEpoch});
     if(row.source==='letterboxd'&&row.reason==='other_credit_source')await putRow(env,ctx,{...row,status:'due',reason:null,failures:0,transportStreak:0,pendingSince:null,retryAt:lbRetry,dueSince:now},{expectEpoch:row.refreshEpoch});
    }
    report.gaps.push('tmdb_no_credits');
   }else if(!expected.items.length){
    const gaps=(expected.gaps||[]).map(item=>item.gap||item);
    const status=gaps.length?'complete_with_gaps':'complete';
    for(const row of [...byKey.values()].filter(item=>item.part==='credits'&&item.source===choice.source&&['due','deferred_repair'].includes(item.status))){
     const settled={...row,status,reason:gaps[0]||null,gaps:gaps.length?gaps:null,sourceVersion:creditsVersion??row.sourceVersion,failures:0,retryAt:null,pendingSince:null};
     await putRow(env,ctx,settled,{expectEpoch:row.refreshEpoch});byKey.set(key(row),settled);
    }
    report.creditsComplete=true;
    if(gaps.length)report.gaps.push(...gaps);
   }else{
    const have=new Set((await many(db(env),'SELECT person_id,role FROM film_person_credit WHERE film_id=?',[filmId])).map(item=>item.person_id+'|'+item.role));
    const stored=new Map((await many(db(env),`SELECT id,role_id,contract_version FROM person WHERE id IN (SELECT value FROM json_each(?))`,[JSON.stringify(expected.items.map(item=>item.personId))])).map(item=>[item.id,item]));
    const people=new Set(stored.keys());
    // AIR-1013: an EXISTING Person without a name the source gives gets it from the same unit; `written` keeps a Person of several chunks to one unit.
    const namesOwed=await aliasGaps(db(env),[...stored.keys()]),written=new Set(),persisted=item=>[item.personId,item.role,item.name??null,item.originalName??null];
    const base=rowOf('credits',choice.source)||{filmId,part:'credits',source:choice.source,slot:0,planEpoch:0,refreshEpoch:0,dueSince:now,cohort:'live'};
    // AIR-1287 (ADR 0323): TMDB credits follow a fresh, complete TMDB list. A plan that may have something to remove marks every chunk until that chunk is settled, so that a step cut short fetches the list again instead of resuming from D1.
    const following=!!fresh&&choice.source==='tmdb';
    const persons=following&&(await readPersonSchema(env)).verdict!=='absent';
    const unlisted=()=>staleTmdbCredits(env,{filmId,expected:expected.items,persons});
    const owed=following&&(await unlisted()).length>0;
    const planOfChunk=chunk=>({digest:digestOfSet,total:chunks.length,items:chunk.items.map(persisted),...(owed?{prune:true}:{})});
    const unmarked=row=>{const {prune:_done,...plan}=row.expected;return {...row,expected:plan};};
    // AIR-1013: the last chunk row stays due until the link step below has settled it, so a step cut short (budget, hold, a crash) links on its next pass. The link's state and counters live in the Film row (`nameLink`), not in this row.
    const heldOpen=chunk=>(linking||owed)&&chunk===chunks[chunks.length-1];
    // The WHOLE expected set is published as durable chunk rows BEFORE the first unit, in ONE atomic batch together with the supersession of every old slot of another plan: a crash can never leave a prefix, and an old
    // slot can never be mixed into a new plan or silently omitted (the explicit completeness invariant is `total` slots with one digest, checked on resume).
    if(fresh){
     const stale=chunks.some(chunk=>{const stored=rowOf('credits',choice.source,chunk.slot);return !(stored&&stored.status==='complete'&&stored.expected?.digest===digestOfSet&&stored.expected?.total===chunks.length);});
     if(stale){
      const guard=guardSql(ctx);
      const rowsOut=chunks.map(chunk=>{const stored=rowOf('credits',choice.source,chunk.slot);return {...base,slot:chunk.slot,status:'due',reason:null,sourceVersion:creditsVersion??base.sourceVersion??null,expected:planOfChunk(chunk),gaps:expected.gaps.length?expected.gaps:null,refreshEpoch:stored?.refreshEpoch??base.refreshEpoch,failures:0,retryAt:null,pendingSince:null};});
      await putRowsAtomic(env,ctx,rowsOut,[[`UPDATE catalog_enrichment_state SET status='not_applicable',reason='superseded_plan',expected_json=NULL,updated_at=? WHERE film_id=? AND part='credits' AND source=? AND slot>=? AND ${guard.sql}`,[now,filmId,choice.source,chunks.length,...guard.params]]]);
     }
    }
    let allDone=true,lastRow=null;
    for(const chunk of chunks){
     const slotRow={...base,slot:chunk.slot,status:'due',reason:null,sourceVersion:creditsVersion??rowOf('credits',choice.source,chunk.slot)?.sourceVersion??base.sourceVersion??null,expected:planOfChunk(chunk),gaps:expected.gaps.length?expected.gaps:null,refreshEpoch:rowOf('credits',choice.source,chunk.slot)?.refreshEpoch??base.refreshEpoch};
     const missing=Plan.missingForChunk(chunk,{have,people});
     const unnamed=[...new Set(chunk.items.filter(item=>stored.has(item.personId)&&!written.has(item.personId)&&namesOwed(item.personId,sourceNameAliases(item)).length).map(item=>item.personId))];
     const settledRow=wrote=>{const row={...slotRow,status:'complete',reason:null,failures:0,transportStreak:0,failureClass:null,failureSignature:null,responseDigest:null,retryAt:null,pendingSince:null,...(wrote?{film:{wroteCredits:true}}:{})};if(!heldOpen(chunk))return unmarked(row);lastRow=row;return {...row,status:'due',reason:allDone?(linking?'name_link_pending':'credits_removal_pending'):null};};
     if(!missing.credits.length&&!unnamed.length){await putRow(env,ctx,settledRow(false));continue;}
     // the chunk row (with the persisted expected set and its epoch) is durable BEFORE its first unit: an interrupted Film resumes from it
     await putRow(env,ctx,slotRow);
     // every unit of the chunk asserts the anchor set, the Film's plan epoch and the chunk row's own epoch, the lease and the control generation
     const guards=[Plan.anchorSetGuard(filmId,context.anchors),Plan.epochGuard(filmId,{part:'credits',source:choice.source,slot:chunk.slot,refreshEpoch:slotRow.refreshEpoch,planEpoch:filmRow.planEpoch}),Plan.leaseGuard(leaseId,now),Plan.controlGuard(generation)];
     const personUnit=async personId=>{
      const item=chunk.items.find(entry=>entry.personId===personId),row=stored.get(personId);
      // an existing Person keeps its stored role id and contract version: the unit only adds its names
      const person={roleId:row?row.role_id:item.roleId,contractVersion:row?Number(row.contract_version):context.film.contractVersion,aliases:sourceNameAliases(item)};
      const unit=await runUnit(env,{kind:'person',unitKey:unitKeys.person(personId),input:{id:personId,at:now,person,guards},now:()=>now});
      report.units.push({part:'person',state:unit.state});
      if(!['applied','noop','settled'].includes(unit.state)){allDone=false;}
      else{people.add(personId);written.add(personId);}
     };
     // AIR-1194: the units of one wave write different Persons and each keeps its own receipt and fenced batch; a wave is gated as a whole and fully settled before anything else happens, so a failure never leaves a write in flight
     const owed=[...missing.persons,...unnamed];
     let width=unitWidth();
     const waves=await personWaves(env,owed,width);
     for(let at=0;at<waves.length;at++){
      width=Math.min(width,unitWidth()); // pressure seen meanwhile: the rest of the chunk goes one by one
      for(const wave of width<2?waves[at].map(id=>[id]):[waves[at]]){
       {const stop=await mayWrite(wave.length);if(stop)return partial(report,stop);}
       const failure=(await Promise.allSettled(wave.map(personUnit))).find(outcome=>outcome.status==='rejected');
       if(failure)throw failure.reason;
      }
     }
     // a name still owed keeps the chunk row due (it resumes from D1), but never holds the credits back
     const named=unnamed.every(personId=>written.has(personId));
     const chunkRow=wrote=>named?settledRow(wrote):{...slotRow,status:'due',failures:0,retryAt:null,pendingSince:null,...(wrote?{film:{wroteCredits:true}}:{})};
     if(!named)allDone=false;
     if(!missing.persons.every(personId=>people.has(personId))){allDone=false;continue;}
     if(!missing.credits.length){if(named)await putRow(env,ctx,chunkRow(false));continue;}
     {const stop=await mayWrite();if(stop)return partial(report,stop);}
     const unit=await runUnit(env,{kind:'credits',unitKey:unitKeys.credits(filmId,choice.source,chunk.slot),input:{id:filmId,at:now,credits:missing.credits.map(item=>({personId:item.personId,role:item.role})),guards},now:()=>now});
     report.units.push({part:'credits',slot:chunk.slot,state:unit.state});
     if(['applied','noop','settled'].includes(unit.state)){for(const item of missing.credits)have.add(item.personId+'|'+item.role);await putRow(env,ctx,chunkRow(true));}
     else allDone=false;
    }
    report.creditsComplete=allDone&&Plan.creditsComplete(chunks,have);
    if(expected.gaps.length)report.gaps.push(...expected.gaps.map(item=>item.gap));
    // ---- AIR-1287: the removal, after every expected pair of every chunk is stored ----
    if(owed&&lastRow&&report.creditsComplete){
     {const stop=await mayWrite();if(stop)return partial(report,stop);}
     const revision=Number((await one(db(env),"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[filmId]))?.revision??0);
     // compared again: a Person this step has just stored may have joined the holder of a stored credit
     const remove=await unlisted();
     if(remove.length){
      await mutateFilm(env,{id:filmId,expectedRevision:revision,at:now,requireExisting:true,film:{contractVersion:context.film.contractVersion},credits:{remove},
       guards:[Plan.anchorSetGuard(filmId,context.anchors),Plan.epochGuard(filmId,{part:'credits',source:choice.source,slot:lastRow.slot,refreshEpoch:lastRow.refreshEpoch,planEpoch:filmRow.planEpoch}),Plan.leaseGuard(leaseId,now),Plan.controlGuard(generation)]});
      report.creditsRemoved=remove.length;
      console.log(JSON.stringify({event:'c1_credits_removed',filmId,removed:remove.length}));
     }
     lastRow=unmarked(lastRow);
     if(!linking)await putRow(env,ctx,lastRow);
    }
    const linkRow=linking?lastRow:null;
    // ---- AIR-1013 (ADR 0276): the Letterboxd and TMDB Persons of this Film, linked once every expected credit is stored ----
    if(linkRow&&report.creditsComplete){
     // the Film row is re-read: other writes of this step have gone to it
     const saveLink=async state=>{
      const stored=(await readRows(env,filmId)).find(row=>row.part==='film');
      const {nameLink:_old,...rest}=stored.film||{};
      filmRow={...stored,film:state?{...rest,nameLink:state}:rest};writeWait.filmRow=filmRow;writeWait.known=filmRow.film;
      await putRow(env,ctx,filmRow,{expectEpoch:stored.planEpoch});
     };
     const before=known.nameLink?.key===linkKey(digestOfSet)?known.nameLink:{key:linkKey(digestOfSet),failures:0,transportStreak:0,pendingSince:null};
     const waiting={...linkRow,status:'due',reason:'name_link_pending'};
     // the state is stored before the link runs: a step cut from here on fetches both lists again
     await saveLink(before);
     // credits completed from D1 alone carry no Letterboxd list: the row is left for the next pass, which fetches
     if(!fresh)await putRow(env,ctx,waiting);
     else{
      {const stop=await mayWrite();if(stop)return partial(report,stop);}
      // A local stop (budget, publication hold, lost lease or control) is not a failure of the link (ADR 0219): it is remembered, asked before every batch and returned as `partial`, leaving the row due and its counters as they are.
      const lease=Plan.leaseGuard(leaseId,now),fence=Plan.controlGuard(generation);
      let stopped=null;
      const held=async()=>{const row=await one(db(env),'SELECT CASE WHEN '+lease.sql+' THEN 1 ELSE 0 END AS lease,CASE WHEN '+fence.sql+' THEN 1 ELSE 0 END AS control',[...lease.params,...fence.params]);return Number(row?.lease)!==1?'lease':Number(row.control)!==1?'control':null;};
      const localStop=async()=>stopped||=await mayWrite()||await held();
      const tv=linkTarget.scheme==='tmdb_tv';
      // under TMDB credits the Letterboxd list is the second answer of this step; it is absent while the page backs off
      const page=choice.source==='letterboxd'?null:answers.letterboxd;
      const lbList=choice.source==='letterboxd'?fresh:page?.status==='ok'&&page.credits?.status==='ok'?page.credits.items:null;
      // Under TMDB credits no unit of the expected set names the stored Letterboxd Persons, and a link names only the pairs it matches: a stored one without a name takes it from this page (fill-only), before the link moves its record.
      let namesLeft=false;
      if(choice.source==='tmdb'&&lbList){
       const listed=new Map(Plan.expectedCredits('letterboxd',lbList).items.map(item=>[item.personId+'|'+item.role,item]));
       const owed=context.credits.map(item=>listed.get(item.person_id+'|'+item.role)).filter(Boolean);
       const holders=new Map((await many(db(env),'SELECT id,role_id,contract_version FROM person WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(owed.map(item=>item.personId))])).map(item=>[item.id,item]));
       const owes=await aliasGaps(db(env),[...holders.keys()]);
       const guards=[Plan.anchorSetGuard(filmId,context.anchors),Plan.epochGuard(filmId,{part:'credits',source:choice.source,slot:linkRow.slot,refreshEpoch:linkRow.refreshEpoch,planEpoch:filmRow.planEpoch}),lease,fence];
       for(const item of new Map(owed.map(entry=>[entry.personId,entry])).values()){
        const row=holders.get(item.personId),names=sourceNameAliases(item);
        if(!row||!owes(item.personId,names).length)continue;
        {const stop=await localStop();if(stop)return partial(report,stop);}
        const unit=await runUnit(env,{kind:'person',unitKey:unitKeys.person(item.personId),input:{id:item.personId,at:now,person:{roleId:row.role_id,contractVersion:Number(row.contract_version),aliases:names},guards},now:()=>now});
        report.units.push({part:'person',state:unit.state});
        if(!['applied','noop','settled'].includes(unit.state))namesLeft=true;
       }
      }
      // a series detail already in hand carries the aggregate credits of ADR 0283
      let answer=tv&&answers.tmdb?.tvCredits?{...answers.tmdb,credits:answers.tmdb.tvCredits}:answers.tmdb;
      // the `en-US` answer that could not be had: the original names are still linked, and the link stays due for it
      let englishMissing=null;
      if(!answer){
       try{answer=await (tv?sources.fetchTmdbTv:sources.fetchTmdb)(env,{id:linkTarget.id,coordinator,fetchImpl});}
       catch(error){logFilmFailure(filmId,filmFailure(error,'fetch'),{source:'tmdb'});answer={status:'transport',reason:'network_error'};}
       report.fetched.push('tmdb');
       if(tv&&answer.status==='ok')await captureRelease(releaseId,answer.release);
      }
      // AIR-1311, only when switched on: an `original_name` without Latin letters is compared by the `en-US` name too. The extra request is made only for a Film that still has an unmatched Letterboxd name.
      if(env?.PERSON_NAME_LINK_ENGLISH==='on'&&lbList&&answer.status==='ok'&&answer.credits?.status==='ok'&&needsEnglishNames({letterboxd:lbList,tmdb:answer.credits.items})){
       // the series request without a language (`fetchTmdbTv`) already answers in English; a series detail in hand is Russian first
       const inEnglish=tv&&!answers.tmdb?.tvCredits;
       let english=inEnglish?answer:null;
       if(!english){
        try{english=await (tv?sources.fetchTmdbTv:sources.fetchTmdbEnglishCredits)(env,{id:linkTarget.id,coordinator,fetchImpl});}
        catch(error){logFilmFailure(filmId,filmFailure(error,'fetch'),{source:'tmdb'});english={status:'transport',reason:'network_error'};}
        report.fetched.push('tmdb');
       }
       if(english.status==='ok'&&english.credits?.status==='ok')answer={...answer,credits:{...answer.credits,items:withEnglishNames(answer.credits.items,english.credits.items)}};
       else englishMissing=english;
      }
      const result=lbList&&answer.status==='ok'&&answer.credits?.status==='ok'?await linkFilmCreditNames(env,{filmId,tmdbId:linkTarget.id,tmdbScheme:linkTarget.scheme,letterboxd:lbList,tmdb:answer.credits.items,at:now,limit:NAME_LINK_LIMIT,guards:[lease,fence],canWrite:async()=>!await localStop()}):null;
      report.nameLink=nameLinkCounts(result);
      if(result&&['linked','claimed','ambiguous','conflicts','failed'].some(name=>report.nameLink[name]))console.log(JSON.stringify({event:'c1_name_link',filmId,...report.nameLink}));
      // a batch refused by the fence itself arrives as a failed pair: ask again before counting it
      if(result?.failed.length)await localStop();
      if(stopped)return partial(report,stopped);
      // the ordinary outcome arithmetic (ADR 0219), over the link's OWN counters
      const settle=async(reason,outcome)=>{
       const next=Plan.afterOutcome({...waiting,failures:before.failures,transportStreak:before.transportStreak,pendingSince:before.pendingSince},outcome||{type:'repairable',signature:reason,responseDigest:await sha({source:'tmdb',reason})},now);
       await saveLink({key:before.key,failures:next.failures||0,transportStreak:next.transportStreak||0,pendingSince:next.pendingSince||null});
       await putRow(env,ctx,{...next,reason});
      };
      // pairs left over after progress are written at once; a step that leaves pairs without writing any backs off like a failure
      const progressed=!!result&&result.deferred.length>0&&result.linked.length+result.claimed.length>0;
      if(!lbList&&!page)await putRow(env,ctx,{...waiting,retryAt:lbWaitUntil});
      else if(!lbList&&page.status==='transport')await settle('name_link_pending',{type:'transport',cooldownUntil:page.cooldownUntil});
      else if(!lbList)await settle('name_link_no_letterboxd_credits');
      else if(answer.status==='transport')await settle('name_link_pending',{type:'transport',cooldownUntil:answer.cooldownUntil});
      else if(!result)await settle('name_link_no_tmdb_credits');
      // the TV id is outside the anchor set of the plan, so a change of it since the read is seen here: the row stays due and the next pass reads the anchor again
      else if(tv&&result.state==='unanchored')await putRow(env,ctx,waiting);
      else if(progressed)await putRow(env,ctx,waiting);
      else if(result.failed.length)await settle('name_link_failed');
      else if(result.deferred.length)await settle('name_link_no_progress');
      else if(namesLeft)await settle('name_link_failed');
      else if(englishMissing?.status==='transport')await settle('name_link_pending',{type:'transport',cooldownUntil:englishMissing.cooldownUntil});
      else if(englishMissing)await settle('name_link_failed');
      else{await saveLink(null);await putRow(env,ctx,linkRow);}
     }
    }
   }
  }
 }
 // Closed agreement gate (Letterboxd credits only): the credits stay due until agreement and must not remain immediately runnable. Park them on the Letterboxd retry already recorded by transport or repair; invent no new timeout.
 const creditsGateClosed=hasLb&&!agreed&&choice.source==='letterboxd';
 if(creditsDue&&choice.source&&creditsGateClosed){
  const parkUntil=[...byKey.values()].filter(row=>row.source==='letterboxd'&&row.part!=='film'&&row.retryAt&&row.retryAt>now).map(row=>row.retryAt).sort()[0]||null;
  if(parkUntil){
   for(const row of [...byKey.values()].filter(item=>item.part==='credits'&&['due','deferred_repair'].includes(item.status)&&(!item.retryAt||item.retryAt<=now))){
    const parked={...row,retryAt:parkUntil};
    await putRow(env,ctx,parked,{expectEpoch:row.refreshEpoch});byKey.set(key(row),parked);
   }
  }
 }
 // AIR-1036: a Letterboxd page that fails for itself (404, unreadable) holds the whole core while its own row backs off. The TMDB core row waits until the same time, so TMDB is not asked again every tick. ADR 0269 amendment 2026-12-24: a TRANSPORT failure parks it the same way, except for a Watchlist first core (next-tick retry): without the park the core turn re-asks TMDB forever.
 // The park changes `retry_at` only, so it starts from the STORED rows: the settle writes above do not update `byKey`, and writing back a stale copy would erase what they stored.
 if(hasLb&&!agreed&&!core.complete){
  const stored=await readRows(env,filmId);
  const [lbCore,tmdbCore]=['letterboxd','tmdb'].map(source=>stored.find(row=>row.part==='core'&&row.source===source));
  // ADR 0219, amendment of 2026-12-26: a page that stopped as `not found` has no retry time and will not confirm the agreement by waiting. The TMDB core waiting for it is not stopped (it did not fail): it is parked for a day at a time.
  const lbUntil=Plan.notFoundStopped(lbCore)?new Date(Date.parse(now)+STOPPED_PAGE_PARK_MS).toISOString():(lbCore?.failureClass==='repairable'||(!firstCore&&lbCore?.failureClass==='transport'))&&lbCore.retryAt>now?lbCore.retryAt:null;
  if(lbUntil&&['due','deferred_repair'].includes(tmdbCore?.status)&&(!tmdbCore.retryAt||tmdbCore.retryAt<=now)){
   await putRow(env,ctx,{...tmdbCore,retryAt:lbUntil},{expectEpoch:tmdbCore.refreshEpoch});
  }
 }
 return {state:'done',report,...(answers.tmdb?.status==='ok'&&tmdbAnchor?{tmdb:{token:tmdbAnchor.value,answer:answers.tmdb,processed}}:{})};
}
