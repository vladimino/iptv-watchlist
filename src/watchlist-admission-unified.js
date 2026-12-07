// AIR-826 / ADR 0241 (Accepted), slice S5a. The WATCHLIST LID-first adoption of the unified admission: a Watchlist source
// reference (the Letterboxd id the snapshot named, with the film slug of that snapshot member) plus the accepted page/TMDB
// proof of that very reference, admitted through the S2 coordinator (the unified fenced commit) instead of the older
// one-key writer. DORMANT: nothing imports this module from a Worker route, job, cron, producer, Workflow or Admin action, it
// is not bundled, it writes nothing at import and it makes NO request of its own: the bounded source check is injected by the
// caller and stays disabled until a later, separately authorized slice wires this route (the cutover named at the end of this
// header). It adds no table, queue, scheduler, flag, schema, cache or receipt of its own, and it has no dependency on the
// reverse (TMDB-first) route: the lid is known first, exactly as the Watchlist step has always known it.
//
// WHERE IT PLUGS IN. It is the bounded `acquire` of S2's LID-first hold (`admitUnified(env, {lid, acquire})`): the hold
// reserves `admission:lid:<lid>`, this module's check of the original reference runs inside it, the hold is then released and
// S2 reserves lid then tmdb and commits ONCE — the Film (or the one existing owner), BOTH verified claims, the page-check
// evidence row and the applied tail of both receipts in a single fenced batch. Ownership, mint, attach, conflict, the ledger
// veto and the claim predicates stay with S2's commit (re-asserted in its batch); this module decides nothing about a Film.
//
// THE CHECK CONTRACT (injected; in the future wiring it is the existing bounded page/TMDB check of the Watchlist step):
//   check(ctx) -> {state:'verified', tmdb, title, year, filmPath, shortCode?, sourceCode?, proofDigest?, commonRoot?, observedAt?}
//               | {state:'refused', policy:'video'|'adult'|'tv'|'import_refused', digest}
//               | {state:'unresolved'|'pending'|'conflict', reason, stop?}
//               | throws (a transport-class failure; a SYSTEMIC admission error propagates)
// `ctx` is S2's hold attempt ({requestId, attempt}), used only to bind a typed refusal row to THIS hold's own attempt.
// The digest that roots the evidence is `commonRoot` when the checker produced one, else `proofDigest`; either way it must be
// the 64-hex digest of THIS check. A slug, a title or a year alone is never proof: the adapter re-verifies the answer against
// the source reference before anything is handed to S2 — the film path is the snapshot slug's page, a short code the page
// presents IS the lid, a source code the checker names IS the lid, and the movie id is a movie id. A contradiction is a
// `conflict` answer class, never a value replaced by the adapter.
//
// WHAT IT NEVER DOES. It never mints from an unresolved, refused or conflicting answer (S2 refuses those before any write, and
// a typed refusal is only recorded as S3c evidence under the hold's own attempt — never permission to mint, never a Film, never
// absence); it never writes the Watchlist ledger, a snapshot, a member or a slot (membership authority, the occurrence, the
// `letterboxd_slot.closed_at` SLA clock and the ADR 0232 pin/ack contract belong to the Watchlist domain and are carried
// through untouched in `source`); it never settles a Watchlist row by itself — `watchlistSettlementOf` only MAPS the S2 outcome
// onto the vocabulary the Watchlist step already consumes (`resolved` with the existing `identity:<tmdb>` form, or `pending`
// with the ADR 0207 retry class, so a refusal or a conflict stays pending by its source reference); it never waits on purpose
// (no timer, no poll, no loop — a live reservation surfaces as S2's `wait`); and it never touches EPG, availability or any
// downstream domain.
//
// THE FENCE (per source, composed by the wiring slice; the same contract as the other S5 adoptions): `admitWatchlistItem`
// refuses `old_writer_not_fenced` BEFORE any check or Film read unless `options.fenceOldWriter()` resolves to exactly `true`
// — a missing, false, non-true or throwing fence all fail closed. There is no flag, control row or default here and no global
// toggle that could activate Diary or rated archive with this source; the admission marker `d1` pin every batch asserts is
// enforced beneath the fence. The composing (cutover) slice supplies the proof that the older one-key writer refuses the
// `watchlist_admission` route, so exactly one writer serves this source.
import {SYSTEMIC,admitUnified,keyOfScheme} from './film-admission-unified.js';
import {PAGE_CHECK_ROUTES,planIdentityEvidence} from './identity-evidence.js';
import {recordRefusal as recordTypedRefusal} from './identity-evidence-refusal.js';

export const WATCHLIST_ROUTE='watchlist_admission';
export const WATCHLIST_RULE_VERSION='watchlist-lid-admission-v1';
// The only explicit policy refusals a checker may name (the closed set the refusal writer's transport classifier uses); anything
// else is an unresolved answer, never a typed refusal row. A refusal is never inferred from page text.
export const REFUSAL_POLICIES=Object.freeze(['video','adult','tv','import_refused']);
// The retry classes of ADR 0207 decision 4b (the same names and reasons as the existing Diary/Watchlist classifier):
// transport and not_now spend no source attempt; gone and definite are charged by the caller's own attempt policy.
const TRANSPORT_REASONS=new Set(['forbidden','challenge','rate_limited','timeout','network_error','upstream_5xx','tmdb_unavailable','upstream_cooldown','transport','check_failed']);
const NOT_NOW_REASONS=new Set(['deferred','unavailable','admission_closed','admission_unavailable','in_flight','admission_skipped','admission_held','diary_cap','epoch_fenced','persist_failed','owner_requeued','entry_changed','checking','ownership_changed','wait','redirect','unknown','release_uncertain']);
const GONE_REASONS=new Set(['not_found']);
export const RETRY_CLASSES=Object.freeze({transport:'transport',not_now:'not_now',gone:'gone',definite:'definite'});

const TMDB=/^[1-9]\d{0,11}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const SLUG=/^[a-z0-9-]{1,200}$/;
const HEX64=/^[0-9a-f]{64}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const clockOf=now=>typeof now==='function'?now:()=>now||new Date().toISOString();

// Pure. The ADR 0207 decision 4b class of one answer reason.
export function classifyWatchlistReason(reason){
 const value=String(reason||'');
 if(TRANSPORT_REASONS.has(value))return 'transport';
 if(NOT_NOW_REASONS.has(value))return 'not_now';
 if(GONE_REASONS.has(value))return 'gone';
 return 'definite';
}
const unresolved=(reason,extra={})=>({state:'unresolved',reason,retry:classifyWatchlistReason(reason),...extra});
const conflict=(reason,extra={})=>({state:'conflict',reason,retry:'definite',...extra});

// The Watchlist source reference this adapter carries through untouched: the lid, the snapshot slug and the occurrence fields
// the Watchlist ledger owns (first-seen snapshot/version and queue time). Nothing here is rewritten, re-stamped or used as a
// clock: the SLA clock and the pin belong to the Watchlist domain (ADR 0232), and a pending row keeps its occurrence verbatim.
export function watchlistSourceOf(item){
 if(!plain(item))return null;
 return {lid:typeof item.lid==='string'?item.lid:null,slug:typeof item.slug==='string'?item.slug:null,
  firstSeenSnapshotId:item.firstSeenSnapshotId??null,firstSeenVersion:item.firstSeenVersion??null,queuedAt:item.queuedAt??null};
}

// Pure. One check answer against the source reference -> its typed state:
//   {state:'verified', tmdb, lid, slug, title, year, proofDigest, observedAt}
//   {state:'refused', policy, digest, reason:'policy_<policy>', retry:'definite'}
//   {state:'unresolved'|'conflict', reason, retry, stop?}
// A verified answer that contradicts the reference (another page than the snapshot slug's, another short code, another named
// source code) is a conflict; a malformed one is unresolved. Neither is ever repaired into a proof.
export function classifyWatchlistCheck(item,check,{now}={}){
 const source=watchlistSourceOf(item);
 if(!source||typeof source.lid!=='string'||!LID.test(source.lid))return unresolved('invalid_lid');
 if(typeof source.slug!=='string'||!SLUG.test(source.slug))return unresolved('slug_missing');
 if(!plain(check))return unresolved('check_unreadable');
 if(check.state==='refused'){
  if(!REFUSAL_POLICIES.includes(check.policy))return unresolved('refusal_policy_unknown');
  if(typeof check.digest!=='string'||!HEX64.test(check.digest))return unresolved('refusal_digest_missing');
  return {state:'refused',policy:check.policy,digest:check.digest,reason:'policy_'+check.policy,retry:'definite'};
 }
 if(check.state==='conflict')return conflict(typeof check.reason==='string'&&check.reason?check.reason:'conflict');
 if(check.state!=='verified'){
  const reason=typeof check.reason==='string'&&check.reason?check.reason:'unresolved';
  return unresolved(reason,{...(check.stop===true?{stop:true}:{})});
 }
 const tmdb=typeof check.tmdb==='number'?String(check.tmdb):check.tmdb;
 if(typeof tmdb!=='string'||!TMDB.test(tmdb))return unresolved('tmdb_invalid');
 if(check.filmPath!=='/film/'+source.slug+'/')return conflict('slug_mismatch');
 if(check.shortCode!==undefined&&check.shortCode!==null&&check.shortCode!==source.lid)return conflict('shortlink_mismatch');
 if(check.sourceCode!==undefined&&check.sourceCode!==null&&check.sourceCode!==source.lid)return conflict('source_code_mismatch');
 if(typeof check.title!=='string'||!check.title.trim())return unresolved('title_missing');
 if(check.year!==null&&check.year!==undefined&&!Number.isInteger(check.year))return conflict('page_year_inconsistent');
 const proofDigest=typeof check.commonRoot==='string'&&HEX64.test(check.commonRoot)?check.commonRoot:check.proofDigest;
 if(typeof proofDigest!=='string'||!HEX64.test(proofDigest))return unresolved('proof_digest_missing');
 return {state:'verified',tmdb,lid:source.lid,slug:source.slug,title:check.title.trim(),year:Number.isInteger(check.year)?check.year:null,
  proofDigest,observedAt:typeof check.observedAt==='string'&&check.observedAt?check.observedAt:clockOf(now)()};
}

// The positive page check of a verified Watchlist relation: exactly the `same_work(letterboxd_lid, tmdb_movie)` row S2's
// commit accepts, rooted in THIS check's digest, on the one page-check route this source records under.
export async function watchlistEvidence(verified){
 if(!verified||verified.state!=='verified')throw Object.assign(new Error('watchlist_not_verified'),{code:'film_person_invalid'});
 if(!PAGE_CHECK_ROUTES.includes(WATCHLIST_ROUTE))throw Object.assign(new Error('watchlist_route_not_allowed'),{code:'film_person_invalid'});
 return planIdentityEvidence({subject:{kind:'letterboxd_lid',value:verified.lid},relation:'same_work',object:{kind:'tmdb_movie',value:verified.tmdb},polarity:'asserts',route:WATCHLIST_ROUTE,method:'page_check',sourceRoot:verified.proofDigest,
  sourceRef:'watchlist:'+WATCHLIST_RULE_VERSION,observedAt:verified.observedAt});
}

const clockOfValue=now=>typeof now==='function'?now:()=>now||new Date().toISOString();

// The `acquire` of S2's LID-first hold for ONE Watchlist reference. options:
//   item        {lid, slug, firstSeenSnapshotId?, firstSeenVersion?, queuedAt?} (the source reference; carried, never rewritten)
//   check       the injected bounded check (above); absence fails closed before any call
//   env?, coverageEpoch?   only to record a typed refusal under the hold's own attempt (without them a refusal is returned unrecorded)
//   recordRefusal?         the refusal writer (injected in tests); now?
// -> `async acquire(ctx)`; ctx is S2's attempt context ({requestId, attempt}).
export function createWatchlistAcquire(options={}){
 const item=options.item,clock=clockOfValue(options.now);
 const source=watchlistSourceOf(item);
 return async function acquire(ctx){
  const stop=(reason,extra={})=>({ok:false,reason,retry:classifyWatchlistReason(reason),...extra});
  if(!source||typeof source.lid!=='string'||!LID.test(source.lid))return stop('invalid_lid');
  if(typeof source.slug!=='string'||!SLUG.test(source.slug))return stop('slug_missing');
  if(typeof options.check!=='function')return stop('check_not_provided');
  let answer;
  try{answer=await options.check(ctx);}
  catch(error){
   if(error&&SYSTEMIC.has(String(error?.code)))throw error;
   return stop('check_failed');
  }
  let seen;
  try{seen=classifyWatchlistCheck(item,answer,{now:clock});}
  catch(error){
   if(error&&SYSTEMIC.has(String(error?.code)))throw error;
   return stop('check_failed');
  }
  if(seen.state==='verified'){
   const evidence=await watchlistEvidence(seen);
   return {ok:true,pair:{tmdb:seen.tmdb,lid:seen.lid,kind:'page_check',proofDigest:seen.proofDigest,sourceCode:seen.lid,title:seen.title,year:seen.year},evidence};
  }
  if(seen.state==='refused')return refusal(seen,ctx);
  const {state,...rest}=seen;
  return stop(seen.reason,{...rest,outcome:state});
 };
 // A typed refusal is EVIDENCE, recorded only through the refusal writer under THIS hold's own attempt; the item stays pending
 // by its source reference and nothing is minted. Without an env, a coverage epoch or the attempt, the refusal is returned
 // unrecorded (never inferred, never stored under a foreign attempt).
 async function refusal(seen,ctx){
  const base={outcome:'refused',answerClass:'refused',policy:seen.policy};
  if(!options.env||typeof options.coverageEpoch!=='string'||!plain(ctx)||typeof ctx.requestId!=='string'||!Number.isInteger(ctx.attempt))
   return {ok:false,reason:seen.reason,retry:'definite',...base,refusalRecorded:false,refusalNotRecorded:'no_attempt_or_epoch'};
  const write=typeof options.recordRefusal==='function'?options.recordRefusal:recordTypedRefusal;
  try{
   const out=await write(options.env,{proposition:{scheme:'letterboxd_lid',id:source.lid},answerClass:'refused',digest:seen.digest,ruleVersion:WATCHLIST_RULE_VERSION,observedAt:clock(),route:WATCHLIST_ROUTE,sourceScope:options.coverageEpoch,
    mark:{operationKey:keyOfScheme('lid',source.lid),requestId:ctx.requestId,attempt:ctx.attempt},now:clock});
   return {ok:false,reason:seen.reason,retry:'definite',...base,refusalRecorded:out?.state==='recorded',...(out?.state==='recorded'?{}:{refusalNotRecorded:out?.reason||out?.state||'unknown'})};
  }catch(error){
   if(error&&SYSTEMIC.has(String(error?.code)))throw error;
   return {ok:false,reason:seen.reason,retry:'definite',...base,refusalRecorded:false,refusalNotRecorded:String(error?.code||'unclassified')};
  }
 }
}

// Pure. The Watchlist settlement vocabulary for one S2 outcome: what the future wiring may write into the Watchlist ledger
// (with that row's own token guard, in its own batch — this module never writes the ledger). A committed admission, an attach
// and a complete `present` resolve the row (`identity:<tmdb>`, the form the step already stores; never a lid-only form, which
// this route never produces). EVERY other outcome — conflict, typed refusal, wait, redirect, an unavailable source, an
// uncertain or failed attempt — stays `pending` by the source reference, with the ADR 0207 retry class to charge (or not)
// under the caller's existing attempt policy; the retained pair/evidence handoff rides along so a retry never re-checks the
// source for a pair already acquired.
export function watchlistSettlementOf(outcome,{lid=null,tmdb=null,source=null}={}){
 const base={lid,outcome:outcome?.outcome??null,source,...(outcome?.pendingPair?{pendingPair:outcome.pendingPair,pendingEvidence:outcome.pendingEvidence??null}:{})};
 const pending=(reason,retry,extra={})=>({...base,state:'pending',terminal:false,reason:reason??null,retry,...extra});
 if(!outcome||typeof outcome!=='object')return pending('unresolved','not_now');
 if(outcome.outcome==='admitted'||outcome.outcome==='attached'||outcome.outcome==='present')
  return {...base,state:'resolved',terminal:true,filmId:outcome.id??null,resolvedBy:tmdb?'identity:'+tmdb:'identity:verified'};
 if(outcome.outcome==='conflict')return pending(outcome.reason??'conflict','definite');
 if(outcome.outcome==='refused')return pending(outcome.reason??'refused','definite');
 if(outcome.outcome==='wait')return pending('in_flight','not_now',{...(outcome.dueAt?{retryAt:outcome.dueAt}:{})});
 if(outcome.outcome==='redirect')return pending('redirect','not_now');
 if(outcome.outcome==='source_unavailable'){
  const detail=plain(outcome.detail)?outcome.detail:null;
  return pending(outcome.reason??'source_unavailable',detail?.retry||classifyWatchlistReason(outcome.reason),{...(detail?.outcome?{answerOutcome:detail.outcome}:{}),...(detail?.refusalRecorded!==undefined?{refusalRecorded:detail.refusalRecorded,refusalNotRecorded:detail.refusalNotRecorded??null,policy:detail.policy??null}:{})});
 }
 if(outcome.outcome==='history_exhausted')return pending('history_exhausted','definite');
 if(outcome.outcome==='unknown'||outcome.outcome==='failed')return pending(outcome.reason??outcome.outcome,'not_now');
 return pending(outcome.reason??'deferred','not_now');
}

// ONE Watchlist reference through the unified commit, LID-first. options: {fenceOldWriter, check, env?, coverageEpoch?,
// recordRefusal?, now?, policy?} — `fenceOldWriter` is REQUIRED and exact-true (see the header: per source, composed by the
// wiring slice; anything else refuses `old_writer_not_fenced` before any check or Film read); env/coverageEpoch only bind a
// typed refusal, as in `createWatchlistAcquire`. -> the S2 outcome plus
// `source` (the reference carried through) and `settlement` (above). A per-Film refusal is an outcome, never a throw; the
// marker, the fence and the database throw exactly as S2 throws (SYSTEMIC), with the retained pair on the error.
export async function admitWatchlistItem(env,item,options={}){
 const source=watchlistSourceOf(item);
 let fenced=false;
 try{fenced=typeof options.fenceOldWriter==='function'&&await options.fenceOldWriter()===true;}catch{fenced=false;}
 if(!fenced){
  const out={outcome:'refused',terminal:false,tmdb:null,lid:source?.lid??null,reason:'old_writer_not_fenced'};
  return {...out,source,settlement:watchlistSettlementOf(out,{lid:source?.lid??null,source})};
 }
 let seenTmdb=null;
 const check=typeof options.check==='function'?async ctx=>{const got=await options.check(ctx);if(plain(got)&&got.state==='verified'&&got.tmdb!==undefined&&got.tmdb!==null)seenTmdb=String(got.tmdb);return got;}:options.check;
 const acquire=createWatchlistAcquire({item,check,...(options.env!==undefined?{env:options.env}:{}),...(options.coverageEpoch!==undefined?{coverageEpoch:options.coverageEpoch}:{}),...(options.recordRefusal!==undefined?{recordRefusal:options.recordRefusal}:{}),...(options.now!==undefined?{now:options.now}:{})});
 const out=await admitUnified(env,{lid:item?.lid,acquire,...(options.now!==undefined?{now:options.now}:{}),...(options.policy?{policy:options.policy}:{})});
 const tmdb=seenTmdb??out?.pendingPair?.tmdb??null;
 return {...out,source,settlement:watchlistSettlementOf(out,{lid:source?.lid??null,tmdb,source})};
}

// A pass over independent Watchlist references, in order: one Film's typed refusal, conflict or unavailable source never
// blocks the others (ADR 0228 per-Film isolation, as the Watchlist step has always isolated rows); a systemic failure (a
// closed or moved marker, a lost fence, an unavailable database) stops the pass with the current item's retained pair and
// every later item untouched. options.checkFor(item) supplies each item's bounded check. -> {results:[{index, ...outcome,
// source, settlement}], stopped:null|{index, code, pendingPair?, pendingEvidence?}}
export async function admitWatchlistItems(env,items,options={}){
 if(!Array.isArray(items))throw Object.assign(new Error('film_person_invalid'),{code:'film_person_invalid'});
 const results=[];
 for(let index=0;index<items.length;index++){
  const item=items[index];
  try{
   const check=typeof options.checkFor==='function'?options.checkFor(item):options.check;
   results.push({index,...await admitWatchlistItem(env,item,{...options,check})});
  }catch(error){
   const code=String(error?.code||'unclassified');
   if(SYSTEMIC.has(code))return {results,stopped:{index,code,...(error.pendingPair?{pendingPair:error.pendingPair,pendingEvidence:error.pendingEvidence??null}:{})}};
   const source=watchlistSourceOf(item);
   results.push({index,outcome:'failed',terminal:false,reason:code,source,settlement:watchlistSettlementOf({outcome:'failed',reason:code},{lid:source?.lid??null,source}),...(error?.pendingPair?{pendingPair:error.pendingPair,pendingEvidence:error.pendingEvidence??null}:{})});
  }
 }
 return {results,stopped:null};
}
