// AIR-826 / ADR 0241 (Accepted), slice S5a. The WATCHLIST LID-first adoption of the unified admission: a Watchlist source
// reference (the Letterboxd id the snapshot named, with the film slug of that snapshot member) plus the RAW answers of the
// accepted page/TMDB check of that very reference, re-proved here and admitted through the S2 coordinator (the unified
// fenced commit) instead of the older one-key writer. DORMANT: nothing imports this module from a Worker route, job, cron,
// producer, Workflow or Admin action, it is not bundled, it writes nothing at import and it makes NO request of its own: the
// bounded follow + TMDB document fetch is injected by the caller and stays unwired until a later, separately authorized
// slice wires this route (the cutover named in the runbook). It adds no table, queue, scheduler, flag, schema, cache or
// receipt of its own, and it has no dependency on the reverse (TMDB-first) route: the lid is known first, exactly as the
// Watchlist step has always known it.
//
// WHERE IT PLUGS IN. It is the bounded `acquire` of S2's LID-first hold (`admitUnified(env, {lid, acquire})`): the hold
// reserves `admission:lid:<lid>`, this module's re-proof of the original reference runs inside it, the hold is then released
// and S2 reserves lid then tmdb and commits ONCE — the Film (or the one existing owner), BOTH verified claims, the
// page-check evidence row and the applied tail of both receipts in a single fenced batch. Ownership, mint, attach,
// conflict, the ledger veto and the claim predicates stay with S2's commit (re-asserted in its batch); this module decides
// nothing about a Film. A retry that already holds S2's retained envelope (`pendingPair`/`pendingEvidence` from an earlier
// non-committed outcome or thrown failure) resubmits it through the pair-known entry with NO new check, after binding it to
// this source reference (see `admitWatchlistItem`); nothing is queued or stored here.
//
// THE CHECK CONTRACT (injected; in the future wiring the caller performs the existing bounded follow of `boxd.it/<lid>`
// and the TMDB movie fetch — the same answers the live check consumes — and hands them over raw, exactly as the rated-
// archive adoption does): `check(ctx)` returns `{fetched, detail, observedAt?}` where `fetched` is the follow answer for
// THIS item's code (`{html, landing, followCode?}` or a `{stop}` / `{review}` answer in the live shapes; `followCode` is
// the explicit code whose `boxd.it/<code>` request this very follow performed), `detail` is the TMDB movie answer
// (`{detail}` or a `{stop}` / `{review}` answer), or an explicit typed-refusal answer `{state:'refused', policy, digest}`
// named by the checker's closed classifier. `ctx` is S2's hold attempt ({requestId, attempt}), used only to bind a typed
// refusal row to THIS hold's own attempt. No verdict is trusted from the caller: `classifyWatchlistCheck` re-proves the
// check from the raw answers with the existing typed composition (`tmdbCheckState`: complete page, exactly one movie id
// of type `movie`, page title and exactly one page year, an agreeing TMDB movie document) plus this slice's own-reference
// ties over EVERY present observation (legacy and real-markup alike): the landing is the item slug's page; a present
// shortlink, page code field, canonical path or `og:url` that disagrees, conflicts or cannot be read refuses; when the
// page names no code of its own, the captured follow's explicit code is the only tie and it must name this item
// (`follow_provenance_missing` when absent). The proof root is the one common attach root computed HERE from those raw
// answers (`attachRoot`); when it cannot be computed the verdict refuses (`proof_root_unavailable`) — there is no fallback
// to a caller-supplied digest, and the legacy page-check digest is kept only as route lineage on the evidence row, so a
// re-encoding of the same check can never count as independent corroboration.
//
// TRANSPORT STOPS. A challenge, 403, 429 or an enforced shared cooldown is a stop: the verdict and the settlement carry
// `stop:true` and the answer's `until` verbatim, and `admitWatchlistItems` ends the pass there — no later item is checked.
// (The shared cooldown itself stays the existing coordinator's; this module stores nothing.) A missing/false/throwing
// old-writer fence is likewise an uncharged pass stop, never a definite charge against the item.
//
// WHAT IT NEVER DOES. It never mints from an unresolved, refused or conflicting answer (S2 refuses those before any write;
// a typed refusal is only recorded as S3c evidence under the hold's own attempt — never permission to mint, never a Film,
// never absence); it never writes the Watchlist ledger, a snapshot, a member or a slot (membership authority, the
// occurrence, the `letterboxd_slot.closed_at` SLA clock and the ADR 0232 pin/ack contract belong to the Watchlist domain
// and are carried through untouched in `source`); it never settles a Watchlist row by itself — `watchlistSettlementOf` only
// MAPS the outcome onto the vocabulary the Watchlist step already consumes (`resolved` with the existing
// `identity:<tmdb>` form — the actual verified movie id read from the committed claim, never inferred from a Film id
// spelling — or `pending` with the ADR 0207 retry class, so a refusal or a conflict stays pending by its source
// reference); it never waits on purpose (no timer, no poll, no loop — a live reservation surfaces as S2's `wait`); and
// it never touches EPG, availability or any downstream domain.
//
// THE FENCE (per source, composed by the wiring slice; the same contract as the other S5 adoptions):
// `admitWatchlistItem` refuses `old_writer_not_fenced` BEFORE any check or Film read unless
// `options.fenceOldWriter()` resolves to exactly `true` — a missing, false, non-true or throwing fence all fail closed.
// There is no flag, control row or default here and no global toggle that could activate Diary or rated archive with this
// source; the admission marker `d1` pin every batch asserts is enforced beneath the fence. The composing (cutover) slice
// supplies the proof that the older one-key writer refuses the `watchlist_admission` route, so exactly one writer serves
// this source. Rollback of the code does not revert D1 data written by a committed admission.
import {SYSTEMIC,admitUnified,evidenceFault,keyOfScheme,verifiedPair} from './film-admission-unified.js';
import {database,one} from './film-person-authority.js';
import {PAGE_CHECK_ROUTES,planIdentityEvidence} from './identity-evidence.js';
import {recordRefusal as recordTypedRefusal} from './identity-evidence-refusal.js';
import {pageEvidence} from './letterboxd-identity.js';
import {tmdbCheckState} from './domain/letterboxd-rated-admission.js';
import {attachRoot} from './domain/letterboxd-attach-root.js';

export const WATCHLIST_ROUTE='watchlist_admission';
export const WATCHLIST_RULE_VERSION='watchlist-lid-admission-v1';
// The only explicit policy refusals a checker may name (the closed set the refusal writer's transport classifier uses);
// anything else is an unresolved answer, never a typed refusal row. A refusal is never inferred from page text.
export const REFUSAL_POLICIES=Object.freeze(['video','adult','tv','import_refused']);
// The retry classes of ADR 0207 decision 4b (the same names and reasons as the existing Diary/Watchlist classifier):
// transport and not_now spend no source attempt; gone and definite are charged by the caller's own attempt policy.
const TRANSPORT_REASONS=new Set(['forbidden','challenge','rate_limited','timeout','network_error','upstream_5xx','tmdb_unavailable','upstream_cooldown','transport','check_failed']);
const NOT_NOW_REASONS=new Set(['deferred','unavailable','admission_closed','admission_unavailable','in_flight','admission_skipped','admission_held','diary_cap','epoch_fenced','persist_failed','owner_requeued','entry_changed','checking','ownership_changed','wait','redirect','unknown','release_uncertain','old_writer_not_fenced']);
const GONE_REASONS=new Set(['not_found']);
// The answers after which a pass must make no further source request (a challenge, a forbidden answer, a rate limit or
// the enforced shared cooldown), matching the live check's stop.
const STOP_REASONS=new Set(['challenge','forbidden','rate_limited','upstream_cooldown']);
export const RETRY_CLASSES=Object.freeze({transport:'transport',not_now:'not_now',gone:'gone',definite:'definite'});

const LID=/^[A-Za-z0-9_-]{1,80}$/;
const SLUG=/^[a-z0-9-]{1,200}$/;
const HEX64=/^[0-9a-f]{64}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const clockOf=now=>typeof now==='function'?now:()=>now||new Date().toISOString();
const sha256Hex=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value))))].map(byte=>byte.toString(16).padStart(2,'0')).join('');

// Pure. The ADR 0207 decision 4b class of one answer reason.
export function classifyWatchlistReason(reason){
 const value=String(reason||'');
 if(TRANSPORT_REASONS.has(value))return 'transport';
 if(NOT_NOW_REASONS.has(value))return 'not_now';
 if(GONE_REASONS.has(value))return 'gone';
 return 'definite';
}
const untilOf=(...answers)=>{for(const answer of answers){if(plain(answer)&&answer.until!==undefined)return answer.until;}return undefined;};
const unresolved=(reason,extra={})=>({state:'unresolved',reason,retry:classifyWatchlistReason(reason),...extra});
const conflict=(reason,extra={})=>({state:'conflict',reason,retry:'definite',...extra});

// The catalogue of one follow answer: a URL object (the live follow returns one) or its href string.
function landingOf(fetched){
 try{return fetched?.landing instanceof URL?fetched.landing:new URL(String(fetched?.landing??''));}
 catch{return null;}
}

// The Watchlist source reference this adapter carries through untouched: the lid, the snapshot slug and the occurrence
// fields the Watchlist ledger owns (first-seen snapshot/version and queue time). Nothing here is rewritten, re-stamped or
// used as a clock: the SLA clock and the pin belong to the Watchlist domain (ADR 0232), and a pending row keeps its
// occurrence verbatim.
export function watchlistSourceOf(item){
 if(!plain(item))return null;
 return {lid:typeof item.lid==='string'?item.lid:null,slug:typeof item.slug==='string'?item.slug:null,
  firstSeenSnapshotId:item.firstSeenSnapshotId??null,firstSeenVersion:item.firstSeenVersion??null,queuedAt:item.queuedAt??null};
}

// Pure except the two digests. ONE Watchlist reference plus its completed raw check answers -> the typed verdict.
// `check` is `{fetched, detail, observedAt?}` (see the header) or an explicit `{state:'refused', policy, digest}` answer;
// `tools` are the page tools ({parseFilm, attr, extractYear}); without them the page cannot be read and the verdict is an
// uncharged transport-class refusal, never a guess.
//   {state:'verified', tmdb, lid, slug, title, year, path, proofDigest, legacyDigest, observedAt}
//   {state:'refused', policy, digest, reason:'policy_<policy>', retry:'definite'}
//   {state:'unresolved'|'conflict', reason, retry, stop?, until?}
export async function classifyWatchlistCheck(item,check,{tools,now}={}){
 const source=watchlistSourceOf(item);
 if(!source||typeof source.lid!=='string'||!LID.test(source.lid))return unresolved('invalid_lid');
 if(typeof source.slug!=='string'||!SLUG.test(source.slug))return unresolved('slug_missing');
 if(!plain(check))return unresolved('check_unreadable');
 if(check.state==='refused'){
  if(!REFUSAL_POLICIES.includes(check.policy))return unresolved('refusal_policy_unknown');
  if(typeof check.digest!=='string'||!HEX64.test(check.digest))return unresolved('refusal_digest_missing');
  return {state:'refused',policy:check.policy,digest:check.digest,reason:'policy_'+check.policy,retry:'definite'};
 }
 const fetched=check.fetched;
 if(!plain(fetched))return unresolved('check_unreadable');
 if(!tools||typeof tools.parseFilm!=='function')return unresolved('page_tools_missing',{stop:true});
 let evidence=null;
 if(typeof fetched.html==='string'&&fetched.landing!==undefined&&fetched.landing!==null&&!fetched.stop&&!fetched.review){
  const landing=landingOf(fetched);
  if(!landing)return conflict('landing_invalid');
  try{evidence=pageEvidence(fetched.html,landing,tools);}
  catch{evidence=null;}
 }
 // The one typed composition of the accepted check: complete page, exactly one movie id, title + exactly one year, and
 // an agreeing TMDB movie document — the same states the live Watchlist check composes.
 const seen=tmdbCheckState({fetched,evidence,detail:check.detail});
 const until=untilOf(seen,fetched,check.detail);
 if(seen.state==='tmdb_unavailable'){
  const stopped=STOP_REASONS.has(seen.outcome)||(fetched.stop!==undefined&&fetched.stop!==null)||(plain(check.detail)&&check.detail.stop!==undefined&&check.detail.stop!==null);
  return unresolved(seen.outcome||'tmdb_unavailable',{...(stopped?{stop:true}:{}),...(until!==undefined?{until}:{})});
 }
 if(seen.state!=='tmdb_movie'){
  if(seen.state==='page_movie')return unresolved('detail_missing',{...(until!==undefined?{until}:{})});
  const reason=seen.outcome||seen.state;
  return {...unresolved(reason,{...(seen.retryClass?{retry:seen.retryClass}:{})}),...(STOP_REASONS.has(reason)?{stop:true}:{}),...(until!==undefined?{until}:{}),...(seen.tmdbId?{tmdb:seen.tmdbId}:{})};
 }
 const tmdb=seen.tmdbId;
 const bad=reason=>conflict(reason,{tmdb});
 // The item's own lid and slug, against EVERY present observation (the rated-archive present-field guard over the full
 // parser output): a present field that disagrees, conflicts or cannot be read refuses; only genuine absence falls
 // through to the captured-follow fallback below. The same flat answer can therefore never be replayed for another lid
 // that happens to share the slug.
 if(evidence.path!=='/film/'+source.slug+'/')return bad('slug_mismatch');
 if(evidence.shortlinkPresent&&evidence.shortCode!==source.lid)return bad('original_code_mismatch');
 if(evidence.canonicalPath&&evidence.canonicalPath!==evidence.path)return bad('canonical_mismatch');
 if(evidence.ogPathState==='conflict')return bad('og_url_conflict');
 if(evidence.ogPathState==='invalid'||evidence.ogPathState==='foreign')return bad('og_url_'+evidence.ogPathState);
 if(evidence.ogPathState==='ok'&&evidence.ogPath!==evidence.path)return bad('og_url_disagrees_with_landing');
 if(evidence.boxdCodeState==='conflict')return bad('code_conflict');
 if(evidence.boxdCodeState==='invalid'||evidence.boxdCodeState==='foreign')return bad('code_'+evidence.boxdCodeState);
 if(evidence.boxdCodeState==='ok'&&evidence.boxdCode!==source.lid)return bad('original_code_mismatch');
 // The captured follow's own provenance: present, it must name this item whatever the page says; absent, it is required
 // exactly when the page itself named no code (no shortlink, no readable page code field) — the legitimate redirect
 // fallback, where the follow is the only tie between this answer and the item's original code.
 const followCode=fetched.followCode===undefined?null:fetched.followCode;
 if(followCode!==null&&followCode!==source.lid)return bad('original_code_mismatch');
 const pageNamesCode=evidence.shortlinkPresent||evidence.boxdCodeState==='ok';
 if(!pageNamesCode&&followCode!==source.lid)return bad(followCode===null?'follow_provenance_missing':'original_code_mismatch');
 const observedAt=check.observedAt??clockOf(now)();
 if(typeof observedAt!=='string'||!Number.isFinite(Date.parse(observedAt)))return unresolved('invalid_observation_time');
 // The one common attach root, computed here from the raw answers — never a caller-supplied digest, never a legacy
 // fallback. The legacy page-check digest of the same check is kept as route lineage only (below).
 const root=await attachRoot({lid:source.lid,slug:source.slug,path:evidence.path,tmdb,title:evidence.title,year:evidence.years[0],finalUrl:String(fetched.landing?.href??fetched.landing),detail:check.detail?.detail});
 if(!root)return unresolved('proof_root_unavailable',{tmdb});
 const legacyDigest=await sha256Hex({lid:source.lid,slug:source.slug,path:evidence.path,tmdb,title:evidence.title,year:evidence.years[0],source:'letterboxd_diary_page'});
 return {state:'verified',tmdb,lid:source.lid,slug:source.slug,title:evidence.title,year:evidence.years[0],path:evidence.path,proofDigest:root.root,legacyDigest,observedAt};
}

// The positive page check of a verified Watchlist relation: exactly the `same_work(letterboxd_lid, tmdb_movie)` row S2's
// commit accepts, rooted in the common attach root of this check, on the one page-check route this source records under.
// `sourceRef` keeps the legacy digest as route provenance (replay compatibility with rows the older writer recorded).
export async function watchlistEvidence(verified){
 if(!verified||verified.state!=='verified')throw Object.assign(new Error('watchlist_not_verified'),{code:'film_person_invalid'});
 if(!PAGE_CHECK_ROUTES.includes(WATCHLIST_ROUTE))throw Object.assign(new Error('watchlist_route_not_allowed'),{code:'film_person_invalid'});
 return planIdentityEvidence({subject:{kind:'letterboxd_lid',value:verified.lid},relation:'same_work',object:{kind:'tmdb_movie',value:verified.tmdb},polarity:'asserts',route:WATCHLIST_ROUTE,method:'page_check',sourceRoot:verified.proofDigest,
  sourceRef:'watchlist:'+WATCHLIST_RULE_VERSION+':legacy:'+verified.legacyDigest,observedAt:verified.observedAt});
}

const clockOfValue=now=>typeof now==='function'?now:()=>now||new Date().toISOString();

// The `acquire` of S2's LID-first hold for ONE Watchlist reference. options:
//   item        {lid, slug, firstSeenSnapshotId?, firstSeenVersion?, queuedAt?} (the source reference; carried, never rewritten)
//   check       the injected bounded check returning the raw answers (see the header); absence fails closed before any call
//   tools       the page tools the re-proof reads the page with; absence fails closed before any call
//   env?, coverageEpoch?   only to record a typed refusal under the hold's own attempt (without them a refusal is returned unrecorded)
//   recordRefusal?         the refusal writer (injected in tests); now?
// -> `async acquire(ctx)`; ctx is S2's hold attempt ({requestId, attempt}). A transport stop answers `{ok:false, stop:true,
// until?}` so the caller ends its pass without another source request.
export function createWatchlistAcquire(options={}){
 const item=options.item,clock=clockOfValue(options.now);
 const source=watchlistSourceOf(item);
 return async function acquire(ctx){
  const stop=(reason,extra={})=>({ok:false,reason,retry:classifyWatchlistReason(reason),...extra});
  if(!source||typeof source.lid!=='string'||!LID.test(source.lid))return stop('invalid_lid');
  if(typeof source.slug!=='string'||!SLUG.test(source.slug))return stop('slug_missing');
  if(typeof options.check!=='function')return stop('check_not_provided');
  if(!options.tools||typeof options.tools.parseFilm!=='function')return stop('page_tools_missing',{stop:true});
  let answer;
  try{answer=await options.check(ctx);}
  catch(error){
   if(error&&SYSTEMIC.has(String(error?.code)))throw error;
   return stop('check_failed');
  }
  let seen;
  try{seen=await classifyWatchlistCheck(item,answer,{tools:options.tools,now:clock});}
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
 // A typed refusal is EVIDENCE, recorded only through the refusal writer under THIS hold's own attempt; the item stays
 // pending by its source reference and nothing is minted. Without an env, a coverage epoch or the attempt, the refusal
 // is returned unrecorded (never inferred, never stored under a foreign attempt).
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
// (with that row's own token guard, in its own batch — this module never writes the ledger). A committed admission, an
// attach and a complete `present` resolve the row (`identity:<tmdb>` — the actual verified movie id, taken from the
// committed claim by the caller-side entry, never inferred from a Film id spelling; `identity:verified` only where no
// movie identity exists to read). EVERY other outcome — conflict, typed refusal, wait, redirect, an unavailable source,
// an uncertain or failed attempt, and the uncharged old-writer fence refusal — stays `pending` by the source reference,
// with the ADR 0207 retry class to charge (or not) under the caller's existing attempt policy, the transport stop/`until`
// preserved, and the retained pair/evidence handoff riding along so a retry never re-checks the source for a pair already
// acquired.
export function watchlistSettlementOf(outcome,{lid=null,tmdb=null,source=null}={}){
 const base={lid,outcome:outcome?.outcome??null,source,...(outcome?.pendingPair?{pendingPair:outcome.pendingPair,pendingEvidence:outcome.pendingEvidence??null}:{})};
 const pending=(reason,retry,extra={})=>({...base,state:'pending',terminal:false,reason:reason??null,retry,...extra});
 if(!outcome||typeof outcome!=='object')return pending('unresolved','not_now');
 if(outcome.outcome==='admitted'||outcome.outcome==='attached'||outcome.outcome==='present')
  return {...base,state:'resolved',terminal:true,filmId:outcome.id??null,resolvedBy:tmdb?'identity:'+tmdb:'identity:verified'};
 // The uncharged gate refusal: no source was checked and no attempt may be spent on it (an unavailable operational
 // fence, read again next pass), never a definite source refusal.
 if(outcome.reason==='old_writer_not_fenced')return pending('old_writer_not_fenced','not_now');
 if(outcome.outcome==='conflict')return pending(outcome.reason??'conflict','definite');
 if(outcome.outcome==='refused')return pending(outcome.reason??'refused','definite');
 if(outcome.outcome==='wait')return pending('in_flight','not_now',{...(outcome.dueAt?{retryAt:outcome.dueAt}:{})});
 if(outcome.outcome==='redirect')return pending('redirect','not_now');
 if(outcome.outcome==='source_unavailable'){
  const detail=plain(outcome.detail)?outcome.detail:null;
  const until=detail?.until;
  return pending(outcome.reason??'source_unavailable',detail?.retry||classifyWatchlistReason(outcome.reason),{
   ...(detail?.stop===true?{stop:true}:{}),
   ...(until!==undefined?{until,...(typeof until==='string'?{retryAt:until}:Number.isFinite(until)?{retryAt:new Date(until).toISOString()}:{})}:{}),
   ...(detail?.outcome?{answerOutcome:detail.outcome}:{}),...(detail?.refusalRecorded!==undefined?{refusalRecorded:detail.refusalRecorded,refusalNotRecorded:detail.refusalNotRecorded??null,policy:detail.policy??null}:{})});
 }
 if(outcome.outcome==='history_exhausted')return pending('history_exhausted','definite');
 if(outcome.outcome==='unknown'||outcome.outcome==='failed')return pending(outcome.reason??outcome.outcome,'not_now');
 return pending(outcome.reason??'deferred','not_now');
}

// Read-only. The trusted movie identity a Film actually holds (the committed claim), for the settlement's
// `identity:<tmdb>` label; null when the Film holds none or the read fails. Never inferred from an id spelling.
async function filmTmdb(env,filmId){
 try{
  const db=database(env);
  if(!db||typeof filmId!=='string'||!filmId)return null;
  const row=await one(db,"SELECT value FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND trusted=1 AND conflicting=0 ORDER BY value LIMIT 1",[filmId]);
  return row?.value?String(row.value):null;
 }catch{return null;}
}

// The retained-pair envelope of an earlier non-committed attempt, normalized from either spelling
// (`{pair,evidence}` — S2's own resubmission input — or `{pendingPair,pendingEvidence}`). -> {pair,evidence,source?} | null
function envelopeOf(options){
 const raw=plain(options?.envelope)?options.envelope:(options?.pendingPair!==undefined||options?.pendingEvidence!==undefined?{pair:options.pendingPair,evidence:options.pendingEvidence}:null);
 if(!raw)return null;
 return {pair:raw.pair??null,evidence:raw.evidence??null,source:plain(raw.source)?raw.source:null};
}

// ONE Watchlist reference through the unified commit, LID-first. options: {fenceOldWriter, check, tools, envelope?,
// env?, coverageEpoch?, recordRefusal?, now?, policy?} — `fenceOldWriter` is REQUIRED and exact-true (see the header:
// per source, composed by the wiring slice; anything else refuses `old_writer_not_fenced` before any check or Film read,
// uncharged). With `envelope` (an S2 retained pair+evidence from an earlier attempt that did not commit), the envelope
// is validated against THIS source reference (pair lid/source code and, when the envelope carries a source, its
// occurrence fields) and resubmitted through S2's pair-known entry with NO source check; a mismatched or incomplete
// envelope refuses `pending_pair_mismatch` / `pending_pair_incomplete` without effects and without a check.
// env/coverageEpoch only bind a typed refusal, as in `createWatchlistAcquire`. -> the S2 outcome plus `source` (the
// reference carried through) and `settlement` (above). A per-Film refusal is an outcome, never a throw; the marker, the
// fence and the database throw exactly as S2 throws (SYSTEMIC), with the retained pair on the error for the caller to keep.
export async function admitWatchlistItem(env,item,options={}){
 const source=watchlistSourceOf(item);
 let fenced=false;
 try{fenced=typeof options.fenceOldWriter==='function'&&await options.fenceOldWriter()===true;}catch{fenced=false;}
 if(!fenced){
  const out={outcome:'refused',terminal:false,tmdb:null,lid:source?.lid??null,reason:'old_writer_not_fenced'};
  return {...out,source,settlement:watchlistSettlementOf(out,{lid:source?.lid??null,source})};
 }
 const envelope=envelopeOf(options);
 if(envelope){
  const refusedEnvelope=reason=>{
   const out={outcome:'refused',terminal:false,tmdb:typeof envelope.pair?.tmdb==='string'?envelope.pair.tmdb:null,lid:source?.lid??null,reason};
   return {...out,source,settlement:watchlistSettlementOf(out,{lid:source?.lid??null,tmdb:out.tmdb,source})};
  };
  if(!plain(envelope.pair)||!plain(envelope.evidence?.row)||typeof envelope.evidence?.evidenceKey!=='string')return refusedEnvelope('pending_pair_incomplete');
  const checked=verifiedPair(envelope.pair);
  if(!checked.ok)return refusedEnvelope('pending_pair_mismatch');
  const pair=checked.proof;
  if(pair.lid!==source?.lid||pair.sourceCode!==source?.lid)return refusedEnvelope('pending_pair_mismatch');
  // The applicable occurrence/reference, when the envelope carries one, must be this item's: a pair retained for another
  // snapshot occurrence of another lid (or the same lid first seen elsewhere) is never resubmitted here.
  if(envelope.source){
   const there=watchlistSourceOf(envelope.source);
   if(there?.lid!==source?.lid)return refusedEnvelope('pending_pair_mismatch');
   if(there.firstSeenSnapshotId!==null&&there.firstSeenSnapshotId!==undefined&&source.firstSeenSnapshotId!==null&&source.firstSeenSnapshotId!==undefined&&String(there.firstSeenSnapshotId)!==String(source.firstSeenSnapshotId))return refusedEnvelope('pending_pair_mismatch');
   if(there.firstSeenVersion!==null&&there.firstSeenVersion!==undefined&&source.firstSeenVersion!==null&&source.firstSeenVersion!==undefined&&Number(there.firstSeenVersion)!==Number(source.firstSeenVersion))return refusedEnvelope('pending_pair_mismatch');
  }
  if(await evidenceFault(pair,envelope.evidence))return refusedEnvelope('pending_pair_mismatch');
  const out=await admitUnified(env,{pair:envelope.pair,evidence:envelope.evidence,...(options.now!==undefined?{now:options.now}:{}),...(options.policy?{policy:options.policy}:{})});
  const tmdb=out?.pendingPair?.tmdb??pair.tmdb;
  return {...out,source,settlement:watchlistSettlementOf(out,{lid:source?.lid??null,tmdb,source})};
 }
 let seenTmdb=null;
 const check=typeof options.check==='function'?async ctx=>{const got=await options.check(ctx);if(plain(got)&&plain(got.detail)&&plain(got.detail.detail)&&got.detail.detail.id!==undefined)seenTmdb=String(got.detail.detail.id);return got;}:options.check;
 const acquire=createWatchlistAcquire({item,check,tools:options.tools,...(options.env!==undefined?{env:options.env}:{}),...(options.coverageEpoch!==undefined?{coverageEpoch:options.coverageEpoch}:{}),...(options.recordRefusal!==undefined?{recordRefusal:options.recordRefusal}:{}),...(options.now!==undefined?{now:options.now}:{})});
 const out=await admitUnified(env,{lid:item?.lid,acquire,...(options.now!==undefined?{now:options.now}:{}),...(options.policy?{policy:options.policy}:{})});
 let tmdb=seenTmdb&&/^[1-9]\d{0,11}$/.test(seenTmdb)?seenTmdb:(out?.pendingPair?.tmdb??null);
 if(!tmdb&&(out?.outcome==='admitted'||out?.outcome==='attached'||out?.outcome==='present')&&out?.id)tmdb=await filmTmdb(env,out.id);
 return {...out,source,settlement:watchlistSettlementOf(out,{lid:source?.lid??null,tmdb,source})};
}

// A pass over independent Watchlist references, in order: one Film's typed refusal, conflict or unavailable source never
// blocks the others (ADR 0228 per-Film isolation, as the Watchlist step has always isolated rows) — EXCEPT a transport
// stop (challenge/403/429/enforced cooldown) and the uncharged old-writer fence refusal, which end the pass at once:
// no later item is checked. A systemic failure (a closed or moved marker, a lost fence, an unavailable database) likewise
// stops the pass with the current item's retained pair and every later item untouched. options.checkFor(item) supplies
// each item's bounded check; options.fenceOldWriter is evaluated per item exactly as in `admitWatchlistItem`.
// -> {results:[{index, ...outcome, source, settlement}], stopped:null|{index, code, reason?, pendingPair?, pendingEvidence?}}
export async function admitWatchlistItems(env,items,options={}){
 if(!Array.isArray(items))throw Object.assign(new Error('film_person_invalid'),{code:'film_person_invalid'});
 const results=[];
 for(let index=0;index<items.length;index++){
  const item=items[index];
  try{
   const check=typeof options.checkFor==='function'?options.checkFor(item):options.check;
   const out=await admitWatchlistItem(env,item,{...options,check});
   results.push({index,...out});
   if(out?.reason==='old_writer_not_fenced')return {results,stopped:{index,code:'old_writer_not_fenced',reason:out.reason}};
   if(out?.settlement?.stop===true||out?.detail?.stop===true)return {results,stopped:{index,code:'transport_stop',reason:out.reason??null,...(out.pendingPair?{pendingPair:out.pendingPair,pendingEvidence:out.pendingEvidence??null}:{})}};
  }catch(error){
   const code=String(error?.code||'unclassified');
   if(SYSTEMIC.has(code))return {results,stopped:{index,code,...(error.pendingPair?{pendingPair:error.pendingPair,pendingEvidence:error.pendingEvidence??null}:{})}};
   const source=watchlistSourceOf(item);
   results.push({index,outcome:'failed',terminal:false,reason:code,source,settlement:watchlistSettlementOf({outcome:'failed',reason:code},{lid:source?.lid??null,source}),...(error?.pendingPair?{pendingPair:error.pendingPair,pendingEvidence:error.pendingEvidence??null}:{})});
  }
 }
 return {results,stopped:null};
}
