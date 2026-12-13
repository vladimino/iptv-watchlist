// AIR-824 / ADR 0241 (Accepted), slice S4a. The REVERSE ROUTE ADAPTER: from a verified TMDB movie id to the Letterboxd id, as a third-party resolve-or-import. DORMANT: nothing imports this module from a Worker route, job, cron, producer,
// Workflow or Admin action, it is not bundled, it writes nothing at import and it makes NO call of its own: every request goes through an injected transport that is DISABLED unless a later, separately authorized slice (S4b, AIR-825)
// composes one. It adds no table, queue, scheduler, flag, schema, cache or receipt.
//
// WHERE IT PLUGS IN. It is the bounded `acquire` of S2's TMDB-first hold (`admitUnified(env,{tmdb, acquire})`, `src/film-admission-unified.js`): `createReverseAcquire(options)` returns `async acquire(ctx)` answering
// `{ok:true, pair, evidence}` (a verified pair and the positive page check of THIS proof) or `{ok:false, reason, ...}`. S2 holds `admission:tmdb:<n>` around it, RELEASES the hold when the answer is not a verified pair, keeps the acquired
// pair when it is, and then reserves lid then tmdb and commits ONCE. This module decides nothing about a Film: ownership, mint, attach, conflict, the ledger veto and the claim predicates stay with S2's commit (they are re-asserted in
// its fenced batch). A settled result is reused by S2 BEFORE `acquire` runs (a complete pair on an owner is answered from D1), so a verified relation is never re-requested.
//
// THE TRANSPORT CONTRACT (injected; `/tmdb/<movie id>` can make Letterboxd IMPORT the film, so it is a side effect, not a read):
//   transport = {authorized:true, scope:'letterboxd', readState({tmdb}), resolveOrImport({tmdb})}
//   readState        READ-ONLY: observes the landing/state for the movie and MUST NOT import. Used only to RECONCILE (after an uncertain send, or for a caller that holds a `priorImport`); it is never a precondition of the first import.
//   resolveOrImport  the side effect. Called at most ONCE per `acquire`, never after an uncertain outcome of itself, and never for a caller that already holds a sent `priorImport`.
//   answer = {kind:'response', status, headers, html, finalUrl}      the FINAL answer of the request (redirects followed by the transport; an unfollowed redirect is `unreadable`)
//          | {kind:'refusal', policy:'video'|'adult'|'tv'|'import_refused', status?}   an EXPLICIT documented policy refusal, named by the transport's own closed classifier. This module NEVER infers a refusal from page text
//          | {kind:'pending'}                                          the import was accepted and is not finished
//          | {kind:'failure', cause:'timeout'|'network'}               no answer (a thrown error is the same class)
// Anything that is not exactly one of these shapes, and a transport that is missing, not `authorized === true`, or not scoped `letterboxd`, FAILS CLOSED (`transport_not_authorized`) before any call. So do a missing shared cooldown that is
// not ENFORCING (`cooldown_not_enforced`), a missing Watchlist-priority probe (`priority_not_provided`) and a route that is not a page-check route (`route_not_allowed`).
//
// WHAT VERIFIES A RELATION (ADR 0241 decision 4, together): the final URL is a `/film/<slug>/` landing; the body is complete (not a challenge page, not truncated, parsed); the page's OWN `data-tmdb-id` equals the requested movie and its
// TMDB type is exactly `movie`; the lid is the page's own `url-field-film-N` value (S1, AIR-806); `og:url` names the landing path; no legacy shortlink/canonical field and no second value contradicts any of it. Nothing else is proof: not a
// slug, a title, a year or a `/tmdb/` redirect target alone. The classification (`classifyReverseAnswer`) is pure.
//
// WHAT IS NEVER DERIVED: a Film, a claim, an alias, an admission row, `proven_absent`. A generic 404, a refusal, a mismatch, a TV page, an unreadable or partial page, a pending import and every transport stop leave NO Film and prove NO
// absence: they are `unresolved` (temporary), `conflict` (ambiguity) or a typed `refused` (evidence of what upstream said, recorded only through S3c's writer under THIS hold's own attempt, never permission to mint).
//
// ORDER OF EVERY `acquire` (bounded: at most one `resolveOrImport` and one `readState`; no loop, no sleep). The static gates (route, transport, tools) are checked once; the DYNAMIC gates (Watchlist priority
// exactly `false`, the shared cooldown an enforcing `skip:false`) are read IMMEDIATELY BEFORE EACH ACTUAL REQUEST, because a concurrent caller can write a cooldown while an earlier request is awaited; a malformed answer never authorizes:
//   no `priorImport`:   gates -> IMPORT once, DIRECTLY (owner decision 2026-12-13, AIR-825: a verified TMDB movie with no settled pair needs no external search, no zero-result recognizer and no `not_imported` proof first;
//                       the absence of a stored pair is not the absence of the film at Letterboxd) -> [uncertain outcome of the import] one read-only RECONCILIATION, never a replay.
//   with `priorImport`: gates -> one read-only RECONCILIATION (a landing that appeared settles it) -> otherwise a typed stop (`import_backoff` while its backoff is in force, `import_unconfirmed` after it). An earlier send that
//                       stayed unconfirmed is NEVER blindly replayed, also across a restart: nothing the read can say proves absence, so it never authorizes a second import.
//   A settled pair on an owner is reused by S2 BEFORE `acquire` runs and costs no request. A 429, 403 or challenge writes the shared cooldown (`cooldown.after`) and stops the call at once: nothing is read or re-sent after it.
//   A lost reply across calls is the caller's `priorImport` (its own work state, nothing is stored here); an invalid record or clock never authorizes an import. EVERY answer after a send (also a gate refusal before the reconciliation and a
//   failure of the answer's own handling) carries `importSent` and the `priorImport` handoff `{sent, at, streak}` the caller must keep; S2 keeps that detail on an unconfirmed release.
import {allowedHop,isChallenge,isFilmPage,pageEvidence} from './letterboxd-identity.js';
import {PAGE_CHECK_ROUTES,planIdentityEvidence} from './identity-evidence.js';
import {SYSTEMIC,keyOfScheme} from './film-admission-unified.js';
import {recordRefusal as recordTypedRefusal} from './identity-evidence-refusal.js';

export const REVERSE_RULE_VERSION='reverse-resolve-v1';
export const REVERSE_SCOPE='letterboxd';
export const REFUSAL_POLICIES=Object.freeze(['video','adult','tv','import_refused']);
// The classes of ADR 0207 decision 4b (the same names as the Diary/Watchlist checks): `transport` and `not_now` spend no attempt; `gone` and `definite` are reviews.
export const RETRY_CLASSES=Object.freeze({challenge:'transport',forbidden:'transport',rate_limited:'transport',timeout:'transport',transport:'transport',server_error:'transport',import_pending:'transport',cooldown:'transport',
 not_found:'gone',unreadable:'definite',refused:'definite',mismatch:'definite',ambiguous:'definite'});
export const MAX_BODY_BYTES=2*1024*1024;
const HOUR=3600000,MINUTE=60000;
// Bounded backoff after the n-th consecutive stop (ADR 0207 decision 4b, the values of the existing Diary/Watchlist classifier; not tuned here).
export function reverseRetryDelayMs(retryClass,streak){
 const n=Math.max(1,Math.floor(Number(streak)||1));
 if(retryClass==='transport')return 15*MINUTE*2**Math.min(n-1,5);
 if(retryClass==='gone'||retryClass==='definite')return Math.min(48*HOUR,12*HOUR*2**Math.min(n-1,4));
 return 0;
}

const TMDB=/^[1-9]\d{0,11}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const HEX64=/^[0-9a-f]{64}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const unresolved=(answerClass,reason,extra={})=>({state:'unresolved',answerClass,reason,retry:RETRY_CLASSES[answerClass],...extra});
const conflict=(answerClass,reason)=>({state:'conflict',answerClass,reason,retry:RETRY_CLASSES[answerClass]});

async function sha256(value){
 const bytes=new TextEncoder().encode(JSON.stringify(value)),digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
 return [...digest].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
const headerOf=(headers,key)=>{try{return headers?.get?.(key)??null;}catch{return null;}};

// Pure (async only for SHA-256). ONE answer of the transport -> its typed state. `tools` are the page tools of src/sources.js ({parseFilm, attr, extractYear}); `now` stamps the observation.
//   {state:'verified', tmdb, lid, slug, path, title, year, proofDigest, observedAt}
//   {state:'refused', policy, answerClass:'refused', digest}  an explicit policy refusal named by the transport
//   {state:'unresolved', answerClass, reason, retry, ...}     temporary or unclassified: no Film, no attempt, never absence
//   {state:'conflict', answerClass:'mismatch'|'ambiguous', reason}
// `stop:true` marks a cooldown signal (challenge, 403, 429): the caller records it in the shared cooldown and stops.
export async function classifyReverseAnswer(answer,{tmdb,tools,now}={}){
 if(typeof tmdb!=='string'||!TMDB.test(tmdb))throw Object.assign(new Error('reverse_invalid_tmdb'),{code:'film_person_invalid'});
 if(!plain(answer))return unresolved('unreadable','answer_not_an_object');
 if(answer.kind==='failure'){
  // a transport-declared typed stop (its send-boundary gates refused before any answer existed) keeps its stop/until/retry: it must never fall through to reconciliation
  if(answer.stop===true)return {...unresolved(answer.cause==='timeout'?'timeout':'transport',typeof answer.reason==='string'&&answer.reason?answer.reason:(answer.cause==='timeout'?'timeout':'network_error')),stop:true,until:answer.until??null,retry:['transport','not_now','gone','definite'].includes(answer.retry)?answer.retry:'transport'};
  return unresolved(answer.cause==='timeout'?'timeout':'transport',answer.cause==='timeout'?'timeout':'network_error');
 }
 if(answer.kind==='pending')return unresolved('import_pending','import_not_finished');
 if(answer.kind==='refusal'){
  if(!REFUSAL_POLICIES.includes(answer.policy))return unresolved('unreadable','refusal_policy_unknown');
  // the digest names WHAT was refused under WHICH rule, never when: the same refusal is one ledger row (keep-first)
  return {state:'refused',answerClass:'refused',policy:answer.policy,retry:RETRY_CLASSES.refused,reason:'policy_'+answer.policy,digest:await sha256({source:'letterboxd_reverse_refusal',rule:REVERSE_RULE_VERSION,tmdb,policy:answer.policy})};
 }
 if(answer.kind!=='response'||!Number.isInteger(answer.status))return unresolved('unreadable','answer_shape_unknown');
 const {status,headers}=answer,html=typeof answer.html==='string'?answer.html:'';
 // transport stops first: a challenge, 403 and 429 pause the scope (the caller writes the cooldown) and are never a missing film
 if(isChallenge(status,headers,html))return unresolved('challenge','challenge',{stop:true});
 if(status===403)return unresolved('forbidden','forbidden',{stop:true});
 if(status===429)return unresolved('rate_limited','rate_limited',{stop:true});
 if(status>=500)return unresolved('server_error','upstream_5xx');
 // a generic 404 or 410 is `not_found`: unresolved, never `proven_absent`, never a refusal (only the transport's named policy refusal is one)
 if(status===404||status===410)return unresolved('not_found','not_found');
 if(status!==200)return unresolved('unreadable','status_'+status);
 let landing;
 try{landing=allowedHop(String(answer.finalUrl??''));}catch{landing=null;}
 if(!landing||!isFilmPage(landing))return unresolved('unreadable','not_a_landing');
 if(!html)return unresolved('unreadable','body_missing');
 if(html.length>MAX_BODY_BYTES)return unresolved('unreadable','body_too_large');
 // a complete body: a truncated page can still parse and carry a first id, which is exactly why it is not read
 if(!/<\/html\s*>\s*$/i.test(html))return unresolved('unreadable','truncated_body');
 const evidence=pageEvidence(html,landing,tools);
 if(!evidence||evidence.kind!=='page')return unresolved('unreadable',evidence?.kind||'unparsable_page');
 // the page's OWN movie id, exactly one, of type `movie`, equal to the requested id
 if(evidence.tmdbIds.length>1)return conflict('ambiguous','tmdb_multiple');
 if(evidence.tmdbTypes.includes('tv'))return conflict('mismatch','tmdb_tv');
 if(!evidence.tmdbIds.length)return unresolved('unreadable','tmdb_missing');
 if(!(evidence.tmdbTypes.length===1&&evidence.tmdbTypes[0]==='movie'))return unresolved('unreadable',evidence.tmdbTypes.length?'tmdb_not_movie':'tmdb_type_missing');
 if(evidence.tmdbIds[0]!==tmdb)return conflict('mismatch','tmdb_mismatch');
 // the lid from the page's own `url-field-film-N` (S1), the landing path from `og:url`; a present value that cannot be read is never absence
 if(evidence.boxdCodeState==='conflict')return conflict('ambiguous','lid_conflict');
 if(evidence.boxdCodeState!=='ok')return unresolved('unreadable','lid_'+evidence.boxdCodeState);
 if(!LID.test(evidence.boxdCode)||evidence.boxdCode.startsWith('tmdb_'))return unresolved('unreadable','lid_invalid');
 if(evidence.ogPathState==='conflict')return conflict('ambiguous','og_url_conflict');
 if(evidence.ogPathState!=='ok')return unresolved('unreadable','og_url_'+evidence.ogPathState);
 if(evidence.ogPath!==evidence.path)return conflict('ambiguous','og_url_disagrees_with_landing');
 // the legacy link-rel fields only cross-check: a present value that disagrees is a contradiction
 if(evidence.shortlinkPresent&&evidence.shortCode!==evidence.boxdCode)return conflict('ambiguous','shortlink_mismatch');
 if(evidence.canonicalPath&&evidence.canonicalPath!==evidence.path)return conflict('ambiguous','canonical_mismatch');
 if(evidence.years.length>1)return conflict('ambiguous','page_year_inconsistent');
 if(!evidence.title)return unresolved('unreadable','title_missing');
 const year=evidence.years.length?evidence.years[0]:null;
 const proofDigest=await sha256({source:'letterboxd_reverse_landing',rule:REVERSE_RULE_VERSION,tmdb,lid:evidence.boxdCode,path:evidence.path,title:evidence.title,year});
 return {state:'verified',tmdb,lid:evidence.boxdCode,slug:evidence.path.slice(6,-1),path:evidence.path,title:evidence.title,year,proofDigest,observedAt:now};
}

// The positive page check of a verified relation: exactly the `same_work(letterboxd_lid, tmdb_movie)` row S2's `evidenceFault` accepts, rooted in THIS proof's digest. `route` is one of the page-check routes (decision 7 of ADR 0213).
export async function reverseEvidence(verified,{route}){
 if(!PAGE_CHECK_ROUTES.includes(route))throw Object.assign(new Error('reverse_route_not_allowed'),{code:'film_person_invalid'});
 return planIdentityEvidence({subject:{kind:'letterboxd_lid',value:verified.lid},relation:'same_work',object:{kind:'tmdb_movie',value:verified.tmdb},polarity:'asserts',route,method:'page_check',sourceRoot:verified.proofDigest,
  sourceRef:'reverse:'+REVERSE_RULE_VERSION,observedAt:verified.observedAt});
}

const clockOf=now=>typeof now==='function'?now:()=>now||new Date().toISOString();
const callable=(object,name)=>plain(object)&&typeof object[name]==='function';

// The `acquire` of S2's TMDB-first hold. options:
//   tmdb (the verified movie id this hold is for), route (a page-check route), tools (page tools), transport, cooldown (the shared coordinator, ENFORCING), yieldToWatchlist (async () => boolean: Watchlist work is due),
//   priorImport? ({sent:true, at, streak}: the caller's own work state of an earlier uncertain or stopped import), now?,
//   env?, coverageEpoch? (both only to record a typed refusal; without them a refusal is returned UNRECORDED), recordRefusal? (the S3c writer; injected in tests)
// -> `async acquire(ctx)`; ctx is S2's attempt context ({requestId, attempt}), used only to bind a refusal row to THIS hold's own attempt.
export function createReverseAcquire(options={}){
 const clock=clockOf(options.now);
 return async function acquire(ctx){
  const tmdb=typeof options.tmdb==='number'?String(options.tmdb):options.tmdb;
  const calls={read:0,import:0};
  let importAt=null;
  const prior=options.priorImport;
  // The retry handoff of a SENT import: the caller keeps it in its own work state and passes it back as `priorImport` (nothing is stored here). It is part of EVERY answer after the send, including the failures of the answer's own handling.
  // With no NEW send in this call a caller that supplied a well-formed record gets that SAME record back unchanged (no new stamp, no new streak): its work state must never lose the sent import across repeated unresolved or gated reads. A malformed record is never repaired or re-issued (it stays fail-closed and invents nothing).
  const priorValid=plain(prior)&&prior.sent===true&&typeof prior.at==='string'&&Number.isFinite(Date.parse(prior.at))&&Number.isInteger(prior.streak)&&prior.streak>=1;
  const handoff=()=>calls.import>0?{importSent:true,priorImport:{sent:true,at:importAt,streak:(plain(prior)&&Number.isInteger(prior.streak)&&prior.streak>0?prior.streak:0)+1}}:priorValid?{importSent:true,priorImport:{sent:true,at:prior.at,streak:prior.streak}}:{importSent:plain(prior)&&prior.sent===true};
  const stop=(reason,extra={})=>({ok:false,reason,calls,...handoff(),...extra});
  if(typeof tmdb!=='string'||!TMDB.test(tmdb))return stop('invalid_tmdb');
  if(!PAGE_CHECK_ROUTES.includes(options.route))return stop('route_not_allowed');
  const transport=options.transport;
  if(!plain(transport)||transport.authorized!==true||transport.scope!==REVERSE_SCOPE||!callable(transport,'readState')||!callable(transport,'resolveOrImport'))return stop('transport_not_authorized');
  if(!options.tools||typeof options.tools.parseFilm!=='function')return stop('page_tools_missing');
  if(typeof options.yieldToWatchlist!=='function')return stop('priority_not_provided');
  const cooldown=options.cooldown;
  if(!callable(cooldown,'peek')||!callable(cooldown,'after'))return stop('cooldown_not_provided');

  // The gates are read IMMEDIATELY BEFORE EACH ACTUAL REQUEST (the existing cooldown contract: the row is read before each request; a concurrent Letterboxd caller can write a cooldown, or a Watchlist check can fall due, while an earlier
  // request was awaited). Only an exact answer authorizes: Watchlist priority must be exactly `false` (`true` yields; anything else is `priority_invalid`) and the coordinator must answer an ENFORCING mode with `skip === false`.
  // A refusal here makes no request and keeps the already-sent import represented in the handoff.
  const gates=async()=>{
   let due;
   try{due=await options.yieldToWatchlist();}catch{return stop('priority_invalid',{retry:'not_now'});}
   if(due===true)return stop('yield_to_watchlist',{retry:'not_now'});
   if(due!==false)return stop('priority_invalid',{retry:'not_now'});
   let gate;
   try{gate=await cooldown.peek(REVERSE_SCOPE);}catch{return stop('cooldown_invalid',{retry:'transport'});}
   if(!plain(gate)||gate.mode!=='enforce'||typeof gate.skip!=='boolean')return stop(plain(gate)&&gate.mode!=='enforce'&&typeof gate.mode==='string'?'cooldown_not_enforced':'cooldown_invalid',{retry:'transport'});
   if(gate.skip)return stop('upstream_cooldown',{retry:'transport',until:gate.until??null,answerClass:'cooldown'});
   return null;
  };
  // ONE actual request: gates first (`{skipped}` when refused, with no transport call), then the transport, the shared-cooldown record of a sent response, and the classification.
  const observe=async operation=>{
   const refused=await gates();
   if(refused)return {skipped:refused};
   if(operation==='resolveOrImport'){
    // the timestamp that WILL be recorded is validated before the send (a retry record must be reusable) and before the sent count grows
    const stamp=clock();
    if(typeof stamp!=='string'||!Number.isFinite(Date.parse(stamp)))return {skipped:stop('clock_invalid',{retry:'transport',answerClass:'import_pending'})};
    importAt=stamp;calls.import++;
   }else calls.read++;
   let answer;
   try{answer=await transport[operation]({tmdb});}catch{answer={kind:'failure',cause:'network'};}
   // a response that WAS sent is recorded once in the shared cooldown (it writes only for 429, a challenge or a 403)
   if(plain(answer)&&answer.kind==='response'&&Number.isInteger(answer.status))await cooldown.after(REVERSE_SCOPE,{status:answer.status,headers:answer.headers,html:typeof answer.html==='string'?answer.html:''});
   return classifyReverseAnswer(answer,{tmdb,tools:options.tools,now:clock()});
  };
  const verdict=async seen=>{
   if(seen.skipped)return seen.skipped;
   if(seen.state==='verified'){
    const evidence=await reverseEvidence(seen,{route:options.route});
    return {ok:true,pair:{tmdb:seen.tmdb,lid:seen.lid,kind:'page_check',proofDigest:seen.proofDigest,sourceCode:seen.lid,title:seen.title,year:seen.year},evidence,calls};
   }
   if(seen.state==='refused')return refusal(seen);
   const {state,...rest}=seen;
   return stop(seen.reason,{...rest,outcome:state});
  };
  // a typed refusal is EVIDENCE, recorded only through S3c's writer under this hold's own attempt; it never creates a Film and is never absence
  const refusal=async seen=>{
   const base={outcome:'refused',answerClass:'refused',policy:seen.policy,retry:seen.retry};
   if(!options.env||typeof options.coverageEpoch!=='string'||!plain(ctx)||typeof ctx.requestId!=='string'||!Number.isInteger(ctx.attempt))return stop(seen.reason,{...base,refusalRecorded:false,refusalNotRecorded:'no_attempt_or_epoch'});
   const write=options.recordRefusal||recordTypedRefusal;
   try{
    const out=await write(options.env,{proposition:{scheme:'tmdb_movie',id:tmdb},answerClass:'refused',digest:seen.digest,ruleVersion:REVERSE_RULE_VERSION,observedAt:clock(),route:options.route,sourceScope:options.coverageEpoch,
     mark:{operationKey:keyOfScheme('tmdb',tmdb),requestId:ctx.requestId,attempt:ctx.attempt},now:clock});
    return stop(seen.reason,{...base,refusalRecorded:out?.state==='recorded',...(out?.state==='recorded'?{}:{refusalNotRecorded:out?.reason||out?.state||'unknown'})});
   }catch(error){
    // the marker, the fence and the database stop a pass; one Film's failed recording is not recorded and spends nothing here
    if(SYSTEMIC.has(String(error?.code)))throw error;
    return stop(seen.reason,{...base,refusalRecorded:false,refusalNotRecorded:String(error?.code||'unclassified')});
   }
  };
  const run=async()=>{
   // A caller that holds a record of an earlier import that may have been sent (its own work state) is RECONCILING: one read-only observation, never a second import. A landing that appeared meanwhile settles it, whatever the
   // record says (an invalid record or clock never authorizes anything, it only fails to settle).
   if(prior!==undefined&&prior!==null){
    const seen=await observe('readState');
    if(seen.skipped||seen.state==='verified'||seen.state==='refused'||seen.state==='conflict'||seen.stop)return verdict(seen);
    if(!(plain(prior)&&prior.sent===true))return stop('prior_import_invalid',{retry:'transport',answerClass:'import_pending'});
    const at=Date.parse(prior.at),streak=prior.streak,now=Date.parse(clock());
    if(typeof prior.at!=='string'||!Number.isFinite(at)||!Number.isInteger(streak)||streak<1)return stop('prior_import_invalid',{retry:'transport',answerClass:'import_pending'});
    if(!Number.isFinite(now))return stop('clock_invalid',{retry:'transport',answerClass:'import_pending'});
    const due=at+reverseRetryDelayMs('transport',streak);
    if(now<due)return stop('import_backoff',{retry:'transport',until:new Date(due).toISOString(),answerClass:'import_pending'});
    return stop('import_unconfirmed',{retry:'transport',answerClass:'import_pending',outcome:'unresolved',importOutcome:'unknown',reconciled:seen.reason});
   }
   // THE FIRST IMPORT of a verified movie with no settled pair: direct, once, under the gates read immediately before the send
   const imported=await observe('resolveOrImport');
   if(imported.skipped)return imported.skipped;
   if(imported.state==='verified'||imported.state==='refused'||imported.state==='conflict'||imported.stop)return verdict(imported);
   // an UNCERTAIN outcome of the import (a lost reply, a timeout, a 5xx, a pending or unreadable answer): ONE read-only reconciliation of the landing, never a replay of the import. It is a request like any other and passes the gates again
   const reconciled=await observe('readState');
   if(reconciled.skipped)return {...reconciled.skipped,importOutcome:'unknown',reason:reconciled.skipped.reason,afterImport:imported.reason};
   if(reconciled.state==='verified'||reconciled.state==='refused'||reconciled.state==='conflict'||reconciled.stop)return verdict(reconciled);
   return stop(imported.reason,{answerClass:imported.answerClass,retry:imported.retry,outcome:'unresolved',importOutcome:'unknown',reconciled:reconciled.reason});
  };
  try{return await run();}
  catch(error){
   // a failure of the handling AFTER a send never drops the sent-import handoff: a systemic error propagates (carrying it), anything else is a typed, non-terminal answer
   if(SYSTEMIC.has(String(error?.code))){if(error&&typeof error==='object'){const h=handoff();error.importSent=h.importSent;if(h.priorImport)error.priorImport=h.priorImport;}throw error;}
   return stop('acquire_failed',{retry:'transport',acquireError:String(error?.code||error?.name||'unclassified'),importOutcome:calls.import>0?'unknown':undefined});
  }
 };
}
