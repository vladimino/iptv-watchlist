// AIR-827 / ADR 0241 (Accepted, decision 4 LID-first and slice S5, decision 10 of this card: Diary bridge), slice S5b. The DIARY BRIDGE
// ADOPTION of the unified admission: a Diary row's lid, checked against the SAME row's slug, admitted through the S2 coordinator with BOTH
// verified claims in one fenced batch. DORMANT: nothing imports this module from a Worker route, job, cron, producer, Workflow or Admin action,
// it is not bundled, it writes nothing at import and it makes NO call of its own: every request goes through an injected transport that is DISABLED
// unless a later, separately authorized activation composes one. It adds no table, queue, scheduler, flag, schema, cache or receipt, and no
// source-specific resolver or evidence store: ownership, mint, attach, conflict, the ledger veto and the claim predicates stay with S2's commit
// (src/film-admission-unified.js), re-asserted in its fenced batch, and typed refusals stay with S3c's writer (src/identity-evidence-refusal.js).
//
// WHERE IT PLUGS IN. It is the bounded `acquire` of S2's LID-first hold (`admitUnified(env,{lid, acquire})`): `createDiaryAcquire(options)`
// returns `async acquire(ctx)` answering `{ok:true, pair, evidence}` (a verified pair and the positive page check of THIS proof) or
// `{ok:false, reason, ...}`. S2 holds `admission:lid:<lid>` around it, RELEASES the hold when the answer is not a verified pair, keeps the
// acquired pair when it is, and then reserves lid then tmdb (ascending, one origin) and commits ONCE: Film (or the one existing owner),
// the trusted `tmdb` and `letterboxd` claims, the admission row, the evidence row and both receipt tails, together or not at all. A settled
// complete pair is answered by S2 BEFORE `acquire` runs, so a verified relation is never re-requested from the source.
//
// THE PROOF (the accepted Diary proof of AIR-489 / ADR 0166, unchanged in substance; ADR 0241 decision 4 keeps it for LID-first sources;
// the present-field discipline is the one the merged S5c adapter applies): `boxd.it/<lid>` lands on `/film/<slug>/` of the SAME Diary row,
// the page is complete and no challenge, EVERY present observation of the page's own code and path agrees (legacy shortlink/canonical and
// the real-markup `boxdCode`/`ogPath` observations; a present malformed, foreign or conflicting field refuses, as does a raw malformed or
// doubled TMDB id/type anywhere in the markup beside a valid parsed one — `pageTmdbObservation`), it carries exactly one movie
// `data-tmdb-id`, and the TMDB movie document agrees with the page title and year (`movieDetailAgrees`). A title, a year or a slug alone
// is never proof. When the page itself names no code, the follow answer must carry the captured provenance of THIS follow
// (`followCode`, the lid argument actually followed, echoed by the transport); a reconstructed field from the item is never provenance.
// The proof digest is the ONE common attach root of the check (ADR 0217 decision 8b, `attachRoot`: the same page checked by Diary,
// Watchlist or rated archive is one root, never independent corroboration); a check whose root cannot be computed proves nothing and is
// never rooted in the legacy Diary page-check digest. The legacy root is ADOPTED instead when a row of this check's legacy key (own
// Diary route, or the Watchlist alternate sharing the Diary legacy digest) already exists — the `evidencePlans` adoption of
// `letterboxd-admission-d1.js`, fail-closed on an unreadable ledger — so one source keeps ONE causal root and no historical row is
// rewritten. The evidence row is the positive `same_work(letterboxd_lid, tmdb_movie)` `page_check` of `ratings_diary` rooted in the
// adopted or common root, exactly what S2's `evidenceFault` accepts.
// The lid of the pair is the ORIGINAL source reference: `sourceCode` is the lid itself, and a check whose page names another lid's slug
// or code is a conflict, never an attribution to an inferred candidate (the inferred route is S6, not this slice).
//
// THE TRANSPORT CONTRACT (injected; the Diary check is a read of two upstreams, never a resolve-or-import):
//   transport = {authorized:true, scope:'letterboxd', follow({lid}), movieDetail({tmdb})}
//   follow       answers the FINAL answer of `boxd.it/<lid>` (redirects followed by the transport; an unfollowed redirect is `unreadable`):
//                {kind:'response', status, headers, html, finalUrl, followCode?} | {kind:'refusal', policy} | {kind:'failure', cause:'timeout'|'network'}
//                `followCode`, when present, is the lid argument THIS follow actually made (the captured provenance of the follow, as the
//                S5a/S5c adapters carry it): present and different from the row's lid refuses; required exactly when the page itself names
//                no code of its own.
//   movieDetail  the TMDB movie document for the id the page named:
//                {kind:'response', status, headers, detail} | {kind:'refusal', policy} | {kind:'failure', cause:'timeout'|'network'}
//   policy       an EXPLICIT documented policy refusal, named by the transport's own closed classifier
//                (`video` | `adult` | `tv` | `import_refused`). This module NEVER infers a refusal from page text.
// Anything that is not exactly one of these shapes, and a transport that is missing, not `authorized === true`, or not scoped `letterboxd`,
// FAILS CLOSED (`transport_not_authorized`, a stop) before any call. So do a Diary row without a usable slug (`slug_missing`: the original
// reference cannot be checked, no request is made), missing page tools (`page_tools_missing`, a stop) and a shared cooldown whose gate
// cannot be read (`cooldown_invalid`, a stop): each gate is read immediately before ITS actual request, in that request's own credential
// scope — `letterboxd` for the follow, `tmdb` for the movie read, the independent scopes the shared coordinator defines — and a sent
// response is recorded once in its scope, because a concurrent caller can write a cooldown while an earlier request is awaited. The gate
// is the coordinator's own contract (`peek`/`after`): an exact `skip === true` stops the request as `upstream_cooldown` (with its `until`);
// `off` and `observe` proceed and record exactly as the live guard does — this module invents no mode of its own. Every transport stop
// (challenge, 403, 429, 5xx, timeout, network, cooldown) carries `stop:true` end-to-end (lifted onto the S2 outcome by
// `admitDiaryUnified`), as the live check stops the step on every transport class.
//
// WHAT IS NEVER DERIVED: a Film, a claim, an alias (beyond S2's own short-code alias of the verified pair), an admission row, a Diary or
// Personal fact, `proven_absent`. Diary and Personal facts keep their own authority and are written by their own writers, before and
// independently of this admission (ADR 0241 decision 4, card scope): this module only returns the canonical `film.id` outcome of S2 to a
// future caller, which relates its facts by that id; it re-attributes nothing. A transport stop (challenge, 403, 429, 5xx, timeout, network,
// cooldown) is `unresolved` and spends no attempt; a 404 or 410 is `gone`; a disagreement is a `conflict`; only a transport-named policy
// refusal is a typed refusal, recorded through S3c's writer under THIS hold's own attempt (`letterboxd_lid` proposition), never permission
// to mint and never proof of absence. The retry classes are the existing Diary ones (ADR 0207 decision 4b): `transport` keeps the queue
// place, `gone` and `definite` charge the caller's attempt with the review backoff, `diaryRetryDelayMs` below.
//
// ORDER OF EVERY `acquire` (bounded: at most one `follow`, then at most one `movieDetail`; no loop, no sleep): static gates -> cooldown gate
// -> follow -> page classification -> cooldown gate -> movie detail -> detail agreement. The page must pass before TMDB is asked at all, as
// in the live check. A settled result is reused by S2 BEFORE `acquire` runs.
// ACTIVATION (not this slice): composing an authorized transport, fencing the replaced Diary writer (`LetterboxdAdmissionD1.admitVerifiedFilm`
// at the marker `d1`) so the two never write side by side (ADR 0227), and the bounded production verification are the source-specific cutover
// of AIR-827 under its own owner GO. The fence is injected and fail-closed: `admitDiaryUnified` refuses with `old_writer_not_fenced` before
// any S2 effect unless `fenceOldWriter` answers an exact `true` for THIS source — there is no flag, control row or default here, and no
// global toggle (the admission marker generation every S2 batch asserts remains the second layer beneath it). Until then this module is
// unreachable and the live Diary bridge is unchanged.
import {allowedHop,isChallenge,isFilmPage,pageEvidence} from './letterboxd-identity.js';
import {PAGE_CHECK_ROUTES,identityEvidenceStatus,planIdentityEvidence,readEvidence} from './identity-evidence.js';
import {movieDetailAgrees,pageTmdbObservation,tvDetailAgrees} from './domain/letterboxd-rated-admission.js';
import {attachRoot} from './domain/letterboxd-attach-root.js';
import {SYSTEMIC,admitUnified,evidenceFault,keyOfScheme,verifiedPair} from './film-admission-unified.js';
import {recordRefusal as recordTypedRefusal} from './identity-evidence-refusal.js';

export const DIARY_ADMISSION_ROUTE='ratings_diary';
export const DIARY_RULE_VERSION='diary-bridge-v1';
export const REFUSAL_POLICIES=Object.freeze(['video','adult','tv','import_refused']);
export const MAX_BODY_BYTES=2*1024*1024;
const HOUR=3600000,MINUTE=60000;
// The bounded backoff of the existing Diary retry contract (ADR 0207 decision 4b; the same values the live step charges): transport keeps
// the place due after 15 min * 2^min(streak-1, 5); gone and definite cost a review backoff of 12 h * 2^min(attempts-1, 4), capped at 48 h.
export function diaryRetryDelayMs(retryClass,streak){
 const n=Math.max(1,Math.floor(Number(streak)||1));
 if(retryClass==='transport')return 15*MINUTE*2**Math.min(n-1,5);
 if(retryClass==='gone'||retryClass==='definite')return Math.min(48*HOUR,12*HOUR*2**Math.min(n-1,4));
 return 0;
}

const TMDB=/^[1-9]\d{0,11}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const SLUG=/^[a-z0-9-]{1,200}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const unresolved=(answerClass,reason,retry,extra={})=>({state:'unresolved',answerClass,reason,retry,...extra});
const conflict=(answerClass,reason)=>({state:'conflict',answerClass,reason,retry:'definite'});
const unreadable=reason=>unresolved('unreadable',reason,'definite');
const transportStop=(reason,extra={})=>unresolved(reason,reason,'transport',{stop:true,...extra});

async function sha256(value){
 const bytes=new TextEncoder().encode(JSON.stringify(value)),digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
 return [...digest].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}

// The transport stops of one FINAL answer, before any body is read: a challenge, 403 and 429 stop the scope (`stop:true`); a 5xx is
// transport; a generic 404 or 410 is `gone`, never absence and never a refusal. -> a verdict | null (the answer may be read).
function answerStop(answer){
 if(!plain(answer))return unreadable('answer_not_an_object');
 if(answer.kind==='failure')return transportStop(answer.cause==='timeout'?'timeout':'network_error');
 if(!Number.isInteger(answer.status))return unreadable('answer_shape_unknown');
 const {status}=answer;
 if(isChallenge(status,answer.headers,typeof answer.html==='string'?answer.html:''))return transportStop('challenge');
 if(status===403)return transportStop('forbidden');
 if(status===429)return transportStop('rate_limited');
 if(status>=500)return unresolved('upstream_5xx','upstream_5xx','transport',{stop:true});
 if(status===404||status===410)return unresolved('not_found','not_found','gone');
 return null;
}

// Pure (pageEvidence reads no network; async only for the refusal digest). The page half of the Diary proof against one Diary row's original
// reference. -> {state:'page_ok', tmdb,title,year,path} | a typed non-verified verdict (the same shapes `classifyDiaryCheck` returns).
async function classifyDiaryPage({lid,slug,page},tools){
 if(typeof lid!=='string'||!LID.test(lid)||lid.startsWith('tmdb_'))return unreadable('invalid_lid');
 if(typeof slug!=='string'||!SLUG.test(slug))return unreadable('slug_missing');
 if(!plain(page))return unreadable('answer_not_an_object');
 if(page.kind==='refusal')return refusalVerdict(page,lid);
 if(page.kind!=='response')return transportStop(page.kind==='failure'?(page.cause==='timeout'?'timeout':'network_error'):'answer_shape_unknown');
 const stopped=answerStop(page);
 if(stopped)return stopped;
 if(page.status!==200)return unreadable('status_'+page.status);
 let landing;
 try{landing=allowedHop(String(page.finalUrl??''));}catch{landing=null;}
 if(!landing||!isFilmPage(landing))return unreadable('not_a_landing');
 const html=typeof page.html==='string'?page.html:'';
 if(!html)return unreadable('body_missing');
 if(html.length>MAX_BODY_BYTES)return unreadable('body_too_large');
 // a complete body: a truncated page can still parse and carry a first id, which is exactly why it is not read
 if(!/<\/html\s*>\s*$/i.test(html))return unreadable('truncated_body');
 const evidence=pageEvidence(html,landing,tools);
 if(!evidence||evidence.kind!=='page')return unreadable(evidence?.kind||'unparsable_page');
 // the page must be the page of THIS Diary row: the original source reference, never another film's page
 if(evidence.path!=='/film/'+slug+'/')return conflict('mismatch','slug_mismatch');
 if(evidence.shortlinkPresent&&evidence.shortCode!==lid)return conflict('mismatch','shortlink_mismatch');
 if(evidence.canonicalPath&&evidence.canonicalPath!==evidence.path)return conflict('mismatch','canonical_mismatch');
 // EVERY present observation of the page's own code and path, legacy and real-markup alike (the S5a/S5c checks):
 // a present field that conflicts or cannot be read refuses; only genuine absence falls through.
 if(evidence.ogPathState==='conflict')return conflict('mismatch','og_url_conflict');
 if(evidence.ogPathState==='invalid'||evidence.ogPathState==='foreign')return conflict('mismatch','og_url_'+evidence.ogPathState);
 if(evidence.ogPathState==='ok'&&evidence.ogPath!==evidence.path)return conflict('mismatch','og_url_disagrees_with_landing');
 if(evidence.boxdCodeState==='conflict')return conflict('ambiguous','code_conflict');
 if(evidence.boxdCodeState==='invalid'||evidence.boxdCodeState==='foreign')return conflict('mismatch','code_'+evidence.boxdCodeState);
 if(evidence.boxdCodeState==='ok'&&evidence.boxdCode!==lid)return conflict('mismatch','original_code_mismatch');
 // The captured follow's own provenance: present, it must name THIS row's lid whatever the page says; absent, it
 // is required exactly when the page itself named no code (no shortlink, no readable page code field).
 const followCode=page.followCode===undefined?null:page.followCode;
 if(followCode!==null&&followCode!==lid)return conflict('mismatch','original_code_mismatch');
 const pageNamesCode=evidence.shortlinkPresent||evidence.boxdCodeState==='ok';
 if(!pageNamesCode&&followCode!==lid)return followCode===null?unreadable('follow_provenance_missing'):conflict('mismatch','original_code_mismatch');
 // The strict raw TMDB observation of the page (`pageTmdbObservation`): a malformed or doubled raw data-tmdb-id
 // or data-tmdb-type anywhere refuses even beside a valid parsed one; the Diary reason names are preserved.
 const observed=pageTmdbObservation({html},evidence);
 if(observed.state!=='page_movie'&&observed.state!=='page_tv'){
  if(evidence.tmdbIds.length>1)return conflict('ambiguous','tmdb_multiple');
  if(!evidence.tmdbIds.length&&observed.state==='tmdb_unreadable')return unreadable('tmdb_missing');
  if(observed.state==='tmdb_tv')return conflict('mismatch','tmdb_not_movie');
  if(!(evidence.tmdbTypes.length===1&&evidence.tmdbTypes[0]==='movie')&&observed.state!=='page_tv')return evidence.tmdbTypes.length?conflict('mismatch','tmdb_not_movie'):unreadable('tmdb_type_missing');
  return conflict('mismatch',observed.state==='tmdb_unreadable'?'tmdb_malformed':(observed.outcome||'tmdb_malformed'));
 }
 if(!evidence.title)return unreadable('title_missing');
 // ADR 0276: a movie page may show no year (the year stays unknown); a TV page still needs exactly one.
 if(evidence.years.length>1)return unreadable('page_year_inconsistent');
 if(!evidence.years.length&&observed.state==='page_tv')return unreadable('page_year_missing');
 return {state:'page_ok',tmdb:observed.tmdbId,scheme:observed.state==='page_tv'?'tmdb_tv':'tmdb',title:evidence.title,year:evidence.years[0]??null,path:evidence.path};
}

// The TMDB half: the movie document of the id the page named must agree with the page (id, not TV, title and year). The caller passes the
// transport answer; a non-document answer is typed by the same stops as the page. -> {state:'detail_ok'} | a typed verdict.
function classifyDiaryDetail({tmdb,title,year,detail,scheme='tmdb'}){
 if(!plain(detail))return unreadable('answer_not_an_object');
 // a refusal answer is intercepted by the caller (it knows the lid and the rule): reaching here is an unknown shape, fail closed
 if(detail.kind==='refusal')return unreadable('answer_shape_unknown');
 if(detail.kind==='failure')return transportStop(detail.cause==='timeout'?'timeout':'network_error');
 if(detail.kind!=='response'||!Number.isInteger(detail.status))return unreadable('tmdb_failed');
 const stopped=answerStop({...detail,html:''});
 if(stopped)return stopped.state==='unresolved'&&stopped.answerClass==='not_found'?unresolved('not_found','not_found','gone'):stopped;
 if(detail.status!==200)return unreadable('tmdb_failed');
 if(!plain(detail.detail))return unreadable('detail_missing');
 const agree=scheme==='tmdb_tv'?tvDetailAgrees(detail.detail,tmdb,title,year):movieDetailAgrees(detail.detail,tmdb,title,year);
 if(!agree.ok)return agree.reason==='detail_missing'?unreadable('detail_missing'):conflict('mismatch',agree.reason);
 return {state:'detail_ok'};
}

async function refusalVerdict(answer,lid){
 if(!REFUSAL_POLICIES.includes(answer.policy))return unreadable('refusal_policy_unknown');
 // the digest names WHAT was refused under WHICH rule, never when: the same refusal is one ledger row (keep-first)
 return {state:'refused',answerClass:'refused',policy:answer.policy,retry:'definite',reason:'policy_'+answer.policy,
  digest:await sha256({source:'letterboxd_diary_refusal',rule:DIARY_RULE_VERSION,lid,policy:answer.policy})};
}

// The causal root of one verified Diary check: the ONE common attach root (ADR 0217 decision 8b), plus the legacy Diary page-check
// digest kept as route provenance only. -> {root, legacyDigest} | null (no root, no proof: never a legacy fallback).
async function proofRootOf({lid,slug,path,tmdb,title,year,finalUrl,detail,scheme='tmdb'}){
 const root=await attachRoot({lid,slug,path,tmdb,title,year,finalUrl,detail,scheme});
 if(!root)return null;
 const legacyDigest=await sha256({lid,slug,path,tmdb,title,year,source:'letterboxd_diary_page'});
 return {root:root.root,legacyDigest};
}

// Pure (async only for the digests). ONE Diary check (the follow answer and the TMDB answer) against {lid, slug} -> its typed verdict:
//   {state:'verified', lid, slug, tmdb, path, title, year, proofDigest, legacyDigest, observedAt}
//   {state:'refused', policy, answerClass:'refused', retry:'definite', reason, digest}   a transport-named policy refusal only
//   {state:'unresolved', answerClass, reason, retry, stop?}   transport stops (`stop:true`), gone (404/410), unreadable answers
//   {state:'conflict', answerClass:'mismatch'|'ambiguous', reason, retry:'definite'}  the page or the document names another work
// `page` and `detail` are the transport answers above; `detail` is read only after the page passes, as in the live check.
export async function classifyDiaryCheck({lid,slug,page,detail}={},{tools,now}={}){
 if(!tools||typeof tools.parseFilm!=='function')return unreadable('page_tools_missing');
 const seen=await classifyDiaryPage({lid,slug,page},tools);
 if(seen.state==='refused')return seen;
 if(seen.state!=='page_ok')return seen;
 if(plain(detail)&&detail.kind==='refusal')return refusalVerdict(detail,lid);
 const agreed=classifyDiaryDetail({tmdb:seen.tmdb,title:seen.title,year:seen.year,detail,scheme:seen.scheme});
 if(agreed.state!=='detail_ok')return agreed;
 const rooted=await proofRootOf({lid,slug,path:seen.path,tmdb:seen.tmdb,title:seen.title,year:seen.year,finalUrl:String(page.finalUrl??''),detail:detail.detail,scheme:seen.scheme});
 if(!rooted)return unreadable('proof_root_unavailable');
 return {state:'verified',lid,slug,tmdb:seen.tmdb,scheme:seen.scheme||'tmdb',path:seen.path,title:seen.title,year:seen.year,proofDigest:rooted.root,legacyDigest:rooted.legacyDigest,observedAt:typeof now==='string'?now:clockOf(now)()};
}

// The positive page check of a verified Diary relation: exactly the `same_work(letterboxd_lid, tmdb_movie)` row S2's `evidenceFault`
// accepts, rooted in THIS proof's digest — the common attach root, OR the adopted legacy root when an earlier Diary/Watchlist check of
// the same source already recorded under the legacy key (`adoptedLegacyRoot` below; pair and evidence roots stay consistent) — under
// the Diary route; the legacy Diary digest rides as route provenance in
// `sourceRef` only. `route` defaults to it; any page-check route is accepted for the shared
// check (the live step checks one page for both its callers), the proof itself never changes with the route.
export async function diaryEvidence(verified,{route=DIARY_ADMISSION_ROUTE}={}){
 if(!PAGE_CHECK_ROUTES.includes(route))throw Object.assign(new Error('diary_route_not_allowed'),{code:'film_person_invalid'});
 return planIdentityEvidence({subject:{kind:'letterboxd_lid',value:verified.lid},relation:'same_work',object:{kind:verified.scheme==='tmdb_tv'?'tmdb_tv':'tmdb_movie',value:verified.tmdb},polarity:'asserts',route,method:'page_check',sourceRoot:verified.proofDigest,
  sourceRef:'diary:'+verified.lid+':page_check'+(typeof verified.legacyDigest==='string'?':legacy:'+verified.legacyDigest:''),observedAt:verified.observedAt});
}

const clockOf=now=>typeof now==='function'?now:()=>now||new Date().toISOString();
const callable=(object,name)=>plain(object)&&typeof object[name]==='function';

// ADR 0217 decision 8b legacy adoption, the `evidencePlans` semantics of `letterboxd-admission-d1.js` for this
// source: when a row of this check's LEGACY key — own `ratings_diary` route, or the `watchlist_admission`
// alternate sharing the Diary legacy digest (the live Diary check alternates exactly these) — already exists,
// this check records under THAT legacy root, so one source keeps ONE causal root and the later check neither adds
// a second root beside it nor counts as independent corroboration. No legacy row records under the common root.
// Fail-closed: only an ABSENT ledger means "no legacy row"; an unreadable ledger or failed read throws
// (`film_person_unavailable`, systemic), so an uncertain lookup can never mint a second root. The probe key is the
// ledger's own v1 key over proposition/route/method/root — sourceRef and observedAt are not in it. Read-only:
// no historical row is rewritten. -> the legacy root to adopt, or null.
async function adoptedLegacyRoot(env,{lid,tmdb,legacyDigest,observedAt,scheme='tmdb'}){
 if(!env||typeof legacyDigest!=='string')return null;
 if(scheme==='tmdb_tv')return null;
 if(await identityEvidenceStatus(env)==='absent')return null;
 for(const route of [DIARY_ADMISSION_ROUTE,'watchlist_admission']){
  const probe=await planIdentityEvidence({subject:{kind:'letterboxd_lid',value:lid},relation:'same_work',object:{kind:'tmdb_movie',value:tmdb},polarity:'asserts',route,method:'page_check',sourceRoot:legacyDigest,
   sourceRef:'diary:'+lid+':legacy:'+legacyDigest,observedAt});
  if(await readEvidence(env,probe.evidenceKey))return legacyDigest;
 }
 return null;
}

// The `acquire` of S2's LID-first hold, for one Diary row. options:
//   lid, slug (the Diary row: the original source reference), tools (page tools), transport, cooldown (the shared
//   coordinator; each request is gated/recorded in its own scope), now?,
//   env?, coverageEpoch? (env also binds the legacy-root adoption lookup; without env a typed refusal is returned
//   UNRECORDED and no adoption lookup is made), recordRefusal? (the S3c writer; injected in tests)
// -> `async acquire(ctx)`; ctx is S2's attempt context ({requestId, attempt}), used only to bind a refusal row to THIS hold's own attempt.
// `intendedTmdb`, when supplied by the wiring caller, is the durable intended movie of an earlier verified check: an acquired pair naming
// a DIFFERENT movie is `source_changed` (charged definite) BEFORE any commit — the proof is never silently admitted over a durable intent.
export function createDiaryAcquire(options={}){
 const clock=clockOf(options.now);
 return async function acquire(ctx){
  const {lid,slug}=options;
  const calls={follow:0,detail:0};
  const stop=(reason,extra={})=>({ok:false,reason,calls,...extra});
  if(typeof lid!=='string'||!LID.test(lid)||lid.startsWith('tmdb_'))return stop('invalid_lid',{outcome:'unresolved',retry:'definite'});
  if(typeof slug!=='string'||!SLUG.test(slug))return stop('slug_missing',{outcome:'unresolved',retry:'definite'});
  const transport=options.transport;
  if(!plain(transport)||transport.authorized!==true||transport.scope!=='letterboxd'||!callable(transport,'follow')||!callable(transport,'movieDetail'))return stop('transport_not_authorized',{retry:'not_now',stop:true});
  if(!options.tools||typeof options.tools.parseFilm!=='function')return stop('page_tools_missing',{retry:'not_now',stop:true});
  const cooldown=options.cooldown;
  if(!callable(cooldown,'peek')||!callable(cooldown,'after'))return stop('cooldown_not_provided',{retry:'not_now',stop:true});

  // The gate is read IMMEDIATELY BEFORE EACH ACTUAL REQUEST (the existing cooldown contract: a concurrent caller can write a cooldown while
  // an earlier request is awaited), in THE REQUEST'S OWN scope — `letterboxd` for the follow, `tmdb` for the movie read, the independent
  // credential scopes the coordinator defines (a TMDB cooldown never cools Letterboxd and vice versa). Only an exact answer authorizes:
  // the coordinator's own `peek` shape, with a boolean `skip`.
  const gate=async scope=>{
   let seen;
   try{seen=await cooldown.peek(scope);}catch{return stop('cooldown_invalid',{retry:'transport',stop:true});}
   if(!plain(seen)||typeof seen.skip!=='boolean')return stop('cooldown_invalid',{retry:'transport',stop:true});
   if(seen.skip)return stop('upstream_cooldown',{retry:'transport',stop:true,until:seen.until??null,answerClass:'cooldown',outcome:'unresolved'});
   return null;
  };
  // ONE actual request: the gate first (`{skipped}` when refused, with no transport call), then the transport, then the
  // shared-cooldown record of a sent response IN THE SAME scope (it writes only for a challenge, a 403 or a 429).
  // A composition that already recorded the actual bounded responses (the live per-request guard inside the
  // bounded fetch) marks its answers `cooldownRecorded:true`; re-recording a synthetic final status would lose
  // Retry-After/challenge fidelity and could spuriously extend a cooldown, so those answers are never re-recorded.
  const observe=async(operation,scope,request)=>{
   const refused=await gate(scope);
   if(refused)return {skipped:refused};
   calls[operation==='tvDetail'?'detail':operation]++;
   let answer;
   try{answer=await transport[operation](request);}catch{answer={kind:'failure',cause:'network'};}
   if(plain(answer)&&answer.kind==='response'&&Number.isInteger(answer.status)&&answer.cooldownRecorded!==true)await cooldown.after(scope,{status:answer.status,headers:answer.headers,html:typeof answer.html==='string'?answer.html:''});
   return answer;
  };
  // a typed refusal is EVIDENCE, recorded only through S3c's writer under this hold's own attempt; it never creates a Film and is never absence
  const refusal=async seen=>{
   const base={outcome:'refused',answerClass:'refused',policy:seen.policy,retry:'definite'};
   if(!options.env||typeof options.coverageEpoch!=='string'||!plain(ctx)||typeof ctx.requestId!=='string'||!Number.isInteger(ctx.attempt))return stop(seen.reason,{...base,refusalRecorded:false,refusalNotRecorded:'no_attempt_or_epoch'});
   const write=options.recordRefusal||recordTypedRefusal;
   try{
    const out=await write(options.env,{proposition:{scheme:'letterboxd_lid',id:lid},answerClass:'refused',digest:seen.digest,ruleVersion:DIARY_RULE_VERSION,observedAt:clock(),route:DIARY_ADMISSION_ROUTE,sourceScope:options.coverageEpoch,
     mark:{operationKey:keyOfScheme('lid',lid),requestId:ctx.requestId,attempt:ctx.attempt},now:clock});
    return stop(seen.reason,{...base,refusalRecorded:out?.state==='recorded',...(out?.state==='recorded'?{}:{refusalNotRecorded:out?.reason||out?.state||'unknown'})});
   }catch(error){
    // the marker, the fence and the database stop a pass; one Film's failed recording is not recorded and spends nothing here
    if(SYSTEMIC.has(String(error?.code)))throw error;
    return stop(seen.reason,{...base,refusalRecorded:false,refusalNotRecorded:String(error?.code||'unclassified')});
   }
  };
  const verdict=async seen=>{
   if(seen?.skipped)return seen.skipped;
   if(seen.state==='refused')return refusal(seen);
   const {state,...rest}=seen;
   return stop(seen.reason,{...rest,outcome:state});
  };
  const run=async()=>{
   // 1. the bounded follow of the ORIGINAL source reference, in the `letterboxd` scope: `boxd.it/<lid>` must land on this Diary row's film page
   const page=await observe('follow','letterboxd',{lid});
   if(page?.skipped)return page.skipped;
   const seen=await classifyDiaryPage({lid,slug,page},options.tools);
   if(seen.state==='refused')return refusal(seen);
   if(seen.state!=='page_ok')return verdict(seen);
   // 2. the TMDB movie document of the id the page named, in the `tmdb` scope: asked only after the page passes, as in the live check
   const detailOp=seen.scheme==='tmdb_tv'?'tvDetail':'movieDetail';
   if(seen.scheme==='tmdb_tv'&&!callable(transport,detailOp))return stop('transport_not_authorized',{retry:'not_now',stop:true});
   const detail=await observe(detailOp,'tmdb',{tmdb:seen.tmdb});
   if(detail?.skipped)return detail.skipped;
   if(plain(detail)&&detail.kind==='refusal')return refusal(await refusalVerdict(detail,lid));
   const agreed=classifyDiaryDetail({tmdb:seen.tmdb,title:seen.title,year:seen.year,detail,scheme:seen.scheme});
   if(agreed.state!=='detail_ok')return verdict(agreed);
   const rooted=await proofRootOf({lid,slug,path:seen.path,tmdb:seen.tmdb,title:seen.title,year:seen.year,finalUrl:String(page.finalUrl??''),detail:plain(detail)?detail.detail:undefined,scheme:seen.scheme});
   if(!rooted)return verdict(unreadable('proof_root_unavailable'));
   const observedAt=clock();
   // ADR 0217 8b legacy adoption: an existing legacy-key row for this source keeps the root (pair and evidence
   // consistent); no legacy row keeps the common root. An unreadable ledger throws systemic and mints no second root.
   const adopted=await adoptedLegacyRoot(options.env,{lid,tmdb:seen.tmdb,legacyDigest:rooted.legacyDigest,observedAt,scheme:seen.scheme});
   const proofDigest=adopted??rooted.root;
   // the durable intended movie, when the wiring caller carries one, binds BEFORE any commit: a proof naming
   // another movie is a charged source change, never an admission over the intent (the live writer's semantics)
   if(options.intendedTmdb!==undefined&&String(options.intendedTmdb)!==seen.tmdb)return stop('source_changed',{outcome:'source_changed',retry:'definite',charged:true});
   const proven={state:'verified',lid,slug,tmdb:seen.tmdb,scheme:seen.scheme||'tmdb',path:seen.path,title:seen.title,year:seen.year,proofDigest,legacyDigest:rooted.legacyDigest,observedAt};
   const evidence=await diaryEvidence(proven);
   return {ok:true,pair:{tmdb:seen.tmdb,scheme:seen.scheme||'tmdb',lid,kind:'page_check',proofDigest,sourceCode:lid,title:seen.title,year:seen.year},evidence,calls};
  };
  try{return await run();}
  catch(error){
   if(SYSTEMIC.has(String(error?.code)))throw error;
   return stop('acquire_failed',{retry:'transport',stop:true,acquireError:String(error?.code||error?.name||'unclassified')});
  }
 };
}

// The retained-pair envelope of an earlier non-committed attempt, normalized from either spelling (`pendingPair`/
// `pendingEvidence` — S2's own outcome/error fields — with the `source` that attempt's outcome/error carried, or an
// `envelope` carrying pair, evidence and its `source`). The source is REQUIRED on both spellings and is never
// reconstructed from the submitting call's fields: an envelope without its original Diary source proves nothing
// about which Diary row it was acquired for. -> {pair, evidence, source} | null
function diaryEnvelopeOf(options){
 const raw=plain(options?.envelope)?options.envelope:(options?.pendingPair!==undefined||options?.pendingEvidence!==undefined?{pair:options.pendingPair,evidence:options.pendingEvidence,source:options?.source??null}:null);
 if(!raw)return null;
 return {pair:raw.pair??null,evidence:raw.evidence??null,source:plain(raw.source)?raw.source:null};
}

// A transport stop recorded by `acquire` rides in S2's outcome `detail`; lift it (and its `until`/`retry`) onto the
// outcome itself, so the caller's pass stops exactly as the live check stops — one Film's stop ends the pass, a
// definite per-Film answer never does. Committed outcomes carry no detail stop and pass through untouched.
function liftDiaryStop(out){
 if(!plain(out)||!plain(out.detail)||out.detail.stop!==true)return out;
 return {...out,stop:true,...(out.detail.until!==undefined?{until:out.detail.until}:{}),...(typeof out.detail.retry==='string'?{retry:out.detail.retry}:{})};
}

// The Diary adoption entry: the LID-first hold (`admission:lid:<lid>`) over `createDiaryAcquire`, then S2's ordered
// pair commit — or, when the caller resubmits an earlier attempt's retained envelope (`pendingPair`/`pendingEvidence`
// from that attempt's outcome or thrown error, optionally wrapped as `envelope` with its `source`), S2's pair-known
// entry with NO source request (a committed lost reply reconciles from current state; an acquired-but-uncommitted
// pair retries with zero new upstream calls). `env` is the coordinator's env (and, when `coverageEpoch` is given,
// the refusal writer's). input: {lid, slug, transport, tools, cooldown, now?, policy?, coverageEpoch?,
// recordRefusal?, fenceOldWriter, envelope?, pendingPair?, pendingEvidence?, source?). The injected source-specific
// old-writer fence is read FIRST and only an exact `true` proceeds — anything else (missing, false, another value,
// a throw) refuses with `old_writer_not_fenced` and `stop:true` before any S2 effect and before any source request,
// so this adapter can never write beside the replaced Diary writer (ADR 0227); the admission marker generation every
// S2 batch asserts remains the second layer beneath it. An envelope is accepted only with its ORIGINAL source
// object (the `source:{lid,slug}` an earlier outcome or thrown error carried back), exactly equal to this call's
// lid and slug on BOTH spellings — a missing source is `pending_pair_incomplete`, a partial or different one
// `pending_pair_mismatch` — on the Diary route, with a pair and
// evidence that validate exactly as S2 validates them; a mismatched or incomplete envelope refuses without effects,
// requests or charges, `retry:'not_now'` (as does the uncharged fence refusal, which additionally stops the pass). Every outcome (and any
// thrown systemic error carrying S2's retained pair) carries the original reference back as `source:{lid,slug}` —
// with S2's own `pendingPair`/`pendingEvidence` on every non-committed outcome — so a retry never re-checks the
// source for a pair already acquired; the coordinator's own owner `id` is preserved untouched. -> S2's typed outcome
// ({outcome:'admitted'|'attached'|'present'|'conflict'|'refused'|'wait'|'source_unavailable'|...}) or the fence/
// envelope refusal; a non-verified check surfaces as `source_unavailable` with the check's reason (and a transport
// stop lifted to `stop:true` with its `until`) and nothing written. Systemic failures (the marker, the fence, the
// database) THROW, as in S2.
export async function admitDiaryUnified(env,{lid,slug,transport,tools,cooldown,now,policy,coverageEpoch,recordRefusal,fenceOldWriter,envelope,pendingPair,pendingEvidence,source:envelopeSource,intendedTmdb}={}){
 let fenced=false;
 try{fenced=typeof fenceOldWriter==='function'&&await fenceOldWriter()===true;}catch{fenced=false;}
 const source={lid:typeof lid==='string'?lid:null,slug:typeof slug==='string'?slug:null};
 if(!fenced)return {outcome:'refused',terminal:false,reason:'old_writer_not_fenced',lid:source.lid,retry:'not_now',stop:true,source};
 const kept=diaryEnvelopeOf({envelope,pendingPair,pendingEvidence,source:envelopeSource});
 try{
  if(kept){
   const refusedEnvelope=reason=>({outcome:'refused',terminal:false,tmdb:typeof kept.pair?.tmdb==='string'?kept.pair.tmdb:null,lid:source.lid,reason,retry:'not_now',source});
   if(!plain(kept.pair)||!plain(kept.evidence?.row)||typeof kept.evidence?.evidenceKey!=='string')return refusedEnvelope('pending_pair_incomplete');
   if(typeof lid!=='string'||!LID.test(lid)||lid.startsWith('tmdb_')||typeof slug!=='string'||!SLUG.test(slug))return refusedEnvelope('pending_pair_incomplete');
   if(!plain(kept.source))return refusedEnvelope('pending_pair_incomplete');
   if(kept.source.lid!==lid||kept.source.slug!==slug)return refusedEnvelope('pending_pair_mismatch');
   const checked=verifiedPair(kept.pair);
   if(!checked.ok)return refusedEnvelope('pending_pair_mismatch');
   const pair=checked.proof;
   if(pair.lid!==lid||pair.sourceCode!==lid)return refusedEnvelope('pending_pair_mismatch');
   if(kept.evidence.row.route!==DIARY_ADMISSION_ROUTE)return refusedEnvelope('pending_pair_mismatch');
   if(await evidenceFault(pair,kept.evidence))return refusedEnvelope('pending_pair_mismatch');
   if(intendedTmdb!==undefined&&String(intendedTmdb)!==pair.tmdb)return refusedEnvelope('pending_pair_mismatch');
   const out=await admitUnified(env,{pair:kept.pair,evidence:kept.evidence,now,policy});
   return {...liftDiaryStop(out),source,...(kept.evidence?.row?.sourceRoot?{evidenceRoot:kept.evidence.row.sourceRoot}:{}),pair:kept.pair};
  }
  let acquiredPair=null;
  const acquire=async ctx=>{const got=await createDiaryAcquire({lid,slug,transport,tools,cooldown,now,env,coverageEpoch,recordRefusal,intendedTmdb})(ctx);if(got?.ok)acquiredPair=got.pair;return got;};
  const out=await admitUnified(env,{lid,acquire,now,policy});
  // committed outcomes carry the acquired pair and its root back (the wiring caller's link/handoff reads the
  // actual owner/TMDB/title/year from them; S2's committed outcome itself carries only the owner id)
  return {...liftDiaryStop(out),source,...(acquiredPair?{pair:acquiredPair,evidenceRoot:acquiredPair.proofDigest}:{})};
 }catch(error){
  // S2 already kept the acquired pair on the thrown error (`pendingPair`/`pendingEvidence`); carry the Diary
  // source reference with it so the caller can resubmit the exact envelope without re-deriving it.
  if(error&&typeof error==='object'&&error.pendingPair)error.source=source;
  throw error;
 }
}
