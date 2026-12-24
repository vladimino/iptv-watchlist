// AIR-828 / ADR 0241 (Accepted), slice S5c. The rated-archive LID-first adoption: ONE archive candidate's own
// boxd.it code, proved by the accepted page/TMDB movie check, admitted through the unified coordinator (S2)
// WIRED (AIR-828 wiring, owner-accepted simplified delivery): bundled by scopedImports and reached from the
// rated-archive step's at-`d1` fresh-admission branch and from the archive import job (ADR 0292 section 6,
// `src/letterboxd-archive-job.js`) — no other route, cron, Producer or Admin action calls it. It writes nothing at import and makes no request of its own: the step hands it the
// completed check answers of the follow it just made for the item's own code and the TMDB movie answer.
// Adds no table, queue, scheduler, flag, schema or SQL file, and writes no rating, candidate row or archive
// document: admission identity only, so an unverified rating is never mutated here (the step keeps the
// candidate claim, the rating write and the queue decision around it, exactly as before this wiring).
//
// WHERE IT PLUGS IN. The rated-archive step keeps its queue decision over the whole archive (duplicate
// movie, namesakes, already-imported ids), its candidate row compare-and-swap and its settle-only reconcile
// for recovering rows; for the one accepted fresh item it hands this adapter the item, the follow answer FOR
// THAT ITEM'S CODE (`followCode` captured at composition from the code that follow actually requested) and
// the TMDB answer. This adapter re-proves that one check from the raw answers (no verdict is trusted from
// the caller), decides nothing about a Film itself, and calls the coordinator's pair-known entry
// (`admitUnified` with the verified pair and this check's evidence). Ownership, mint, attach, conflict, the
// ledger veto and the claim predicates stay with the coordinator and are re-asserted in its fenced batch.
//
// THE OLD-WRITER FENCE IS INJECTED, SOURCE-SPECIFIC AND FAIL-CLOSED. Activation must never run this adapter
// beside the live rated writer for the same item (no dual writers, ADR 0227), and no global toggle may
// activate it together with the other S5 sources. The caller supplies
// `fenceOldWriter: async () => boolean` (the rated step: its fresh at-`d1` marker read, defense in depth only;
// the import job: a constant `true`, it has no old writer of its own); anything
// but an exact `true` (missing, false, another value, a throw) refuses BEFORE any admission
// effect with `old_writer_not_fenced`. There is no flag, control row or default here: an uncomposed adapter
// cannot admit. The admission marker `d1` is still enforced by the coordinator beneath this fence. The
// old-writer boundary itself is the sole-caller replacement (the step's fresh path is this adapter only;
// the accepted small straggler risk is recorded in ADR 0241's 2026-12-08 amendment), not this predicate.
//
// WHAT PROVES THE ITEM (all of it, from the raw answers; anything missing is a typed refusal, never a guess):
//   - the item names its own code (the archive candidate's boxd.it code) and its archive digest; the digest
//     is the evidence row's source scope, so archive provenance survives the admission;
//   - the follow answer is a complete film page naming exactly one TMDB movie id of type `movie`, with a
//     page title and no contradicting page years, a movie page may show none (ADR 0277; the existing typed check states of the rated-admission domain);
//   - every code AND path the page itself names agrees with this item and its landing, and present-but-
//     unreadable evidence refuses (the parser distinguishes a present invalid or conflicting field from
//     absence; this proof keeps that distinction): a present shortlink or page code field naming another
//     code is `original_code_mismatch`, two different codes on one page are `code_conflict`, an unreadable
//     page code field is `code_invalid` / `code_foreign`, a canonical path disagreeing with the landing is
//     `canonical_mismatch`, and an `og:url` that conflicts, is unreadable, or names another path refuses as
//     `og_url_conflict` / `og_url_invalid` / `og_url_foreign` / `og_url_disagrees_with_landing` — the live
//     step's own-checks rebuilt over the additive real-markup fields, never only the legacy projection;
//   - when the page names NO code of its own, the legitimate redirect fallback is allowed only on captured
//     follow provenance: `fetched.followCode`, the explicit code whose `boxd.it/<code>` request this very
//     follow performed, populated by the actual follow at composition (never synthesized from the item and
//     never borrowed from another item's check). Missing provenance refuses `follow_provenance_missing`, a
//     provenance naming another code refuses `original_code_mismatch`, in fallback mode and whenever a
//     captured followCode is present at all. A page that names the item's code itself needs no followCode;
//   - the TMDB movie document for that id exists and is that movie (`movieDetailAgrees`; page title and year are
//     not compared with it, ADR 0277 Amendment 1);
//   - a durable intended movie or a historical alias carried by the item, when present, must be the movie
//     the proof names (`source_changed` / `historical_alias_conflict`, the live step's names);
//   - the causal root of the check is the one common attach root of the page (route-independent, so the same
//     page checked by Diary, Watchlist or rated archive is one root, never independent corroboration); when
//     that root cannot be computed from these answers the check refuses (`proof_root_unavailable`), it never
//     falls back to a fabricated or legacy-only root.
// Title and year come from the PAGE and its TMDB document only: the archive item's remembered name and year
// are never agreement evidence, and no link is ever inferred from title/year or from a reverse lookup of
// another code (that inferred route is S6, not this slice).
//
// THE EVIDENCE ROW is the coordinator's positive page check of this pair: subject the letterboxd id (the
// item's code), object the tmdb movie, route `letterboxd_rated_archive`, method `page_check`, rooted in the
// proof root above, scoped to the archive digest. Historical rated rows written under the short-code subject
// are NOT rewritten or migrated by this slice; they stay lineage for the historical reconciliation (S9/S10).
//
// Outcomes mirror the coordinator's vocabulary. A transport stop in either answer is
// `{outcome:'source_unavailable', terminal:false}` (the caller keeps the candidate's place and charges
// nothing); a definite or gone disagreement is `{outcome:'refused', terminal:true}` for definite and
// `terminal:false` for gone, with the existing reason names preserved so the caller's review classes apply.
// Systemic failures of the coordinator (a closed or moved admission marker, the fence, the database) THROW
// as they do there and stop the caller's pass; per-item refusals above never do.
import {pageEvidence} from './letterboxd-identity.js';
import {identityEvidenceStatus,planIdentityEvidence,readEvidence} from './identity-evidence.js';
import {tmdbCheckState} from './domain/letterboxd-rated-admission.js';
import {attachRoot} from './domain/letterboxd-attach-root.js';
import {admitUnified} from './film-admission-unified.js';

export const RATED_UNIFIED_ROUTE='letterboxd_rated_archive';
export const RATED_UNIFIED_SOURCE='rated_archive_unified';
// The archive candidate code: the rated queue's own spelling of a boxd.it code (src/domain/letterboxd-rated-admission.js).
const CODE=/^[A-Za-z0-9]{1,16}$/;
const HEX64=/^[0-9a-f]{64}$/;
const TMDB=/^[1-9][0-9]{0,11}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const clockOf=now=>typeof now==='function'?now:()=>(now||new Date().toISOString());
const sha256Hex=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value))))].map(byte=>byte.toString(16).padStart(2,'0')).join('');

const baseOf=item=>({code:typeof item?.code==='string'?item.code:null,archiveSha256:typeof item?.archiveSha256==='string'?item.archiveSha256:null});
const refused=(item,reason,extra={})=>({outcome:'refused',terminal:true,reason,...baseOf(item),...extra});
const unavailable=(item,reason,extra={})=>({outcome:'source_unavailable',terminal:false,reason,...baseOf(item),...extra});

// The catalogue of one follow answer: a URL object (the live follow returns one) or its href string.
function landingOf(fetched){
 try{return fetched?.landing instanceof URL?fetched.landing:new URL(String(fetched?.landing??''));}
 catch{return null;}
}

// Pure except the proof root's digest (and `now` is only consulted for the observation stamp): ONE archive
// item plus its completed check answers -> the typed verdict. `check` is `{fetched, detail, observedAt?}`:
// `fetched` is the follow answer for the item's own code (`{html, landing, followCode?}` or a `{stop}` /
// `{review}` answer in the live step's shapes; `followCode` is the code that follow actually requested —
// required exactly when the page names no code of its own, see the header) and `detail` is the TMDB movie
// answer (`{detail}` or a `{stop}` / `{review}` answer in the same shapes). `tools` are the page tools
// ({parseFilm, attr, extractYear}); without them the page cannot be read and the verdict is a non-terminal
// refusal, never a guess.
//   {state:'verified', code, archiveSha256, tmdb, title, year, path, slug, proofDigest, legacyDigest, observedAt}
//   {state:'unavailable', reason, retryClass}   a transport stop: no attempt is spent by this verdict
//   {state:'refused', reason, retryClass}       definite or gone: the existing reason names, kept for the caller
export async function classifyRatedArchiveCheck(item,check,{tools,now}={}){
 const bad=(reason,extra={})=>({state:'refused',reason,retryClass:'definite',...extra});
 if(!plain(item)||typeof item.code!=='string'||!CODE.test(item.code))return bad('invalid_code');
 if(typeof item.archiveSha256!=='string'||!HEX64.test(item.archiveSha256))return bad('invalid_archive');
 if(!plain(check))return bad('check_missing');
 const intended=item.intendedTmdb!==undefined&&item.intendedTmdb!==null?String(item.intendedTmdb):null;
 const historical=item.historicalTmdb!==undefined&&item.historicalTmdb!==null?String(item.historicalTmdb):null;
 if((intended!==null&&!TMDB.test(intended))||(historical!==null&&!TMDB.test(historical)))return bad('invalid_intent');
 if(!tools||typeof tools.parseFilm!=='function')return {state:'refused',reason:'page_tools_missing',retryClass:'transport'};
 const fetched=check.fetched;
 if(!plain(fetched))return bad('check_missing');
 let evidence=null;
 if(typeof fetched.html==='string'&&fetched.landing!==undefined&&fetched.landing!==null&&!fetched.stop&&!fetched.review){
  const landing=landingOf(fetched);
  if(!landing)return bad('landing_invalid');
  try{evidence=pageEvidence(fetched.html,landing,tools);}
  catch{evidence=null;}
 }
 // The one typed composition of the accepted check (page observation, page title/year demand, TMDB document
 // agreement) — the same states the dormant Diary composition returns, so a transport stop, a TV page, a
 // disagreement and a missing page keep their established classes and reasons.
 const seen=tmdbCheckState({fetched,evidence,detail:check.detail});
 if(seen.state==='tmdb_unavailable')return {state:'unavailable',reason:seen.outcome||seen.state,retryClass:'transport'};
 if(seen.state!=='tmdb_movie'&&seen.state!=='tmdb_tv_verified')return {state:'refused',reason:seen.outcome||seen.state,retryClass:seen.retryClass||'definite',tmdb:seen.tmdbId??null};
 const tmdb=seen.tmdbId;
 const scheme=seen.state==='tmdb_tv_verified'?'tmdb_tv':'tmdb';
 // The item's own code and landing, against EVERY present observation of both, legacy and real-markup alike
 // (the live step's own-checks over the full parser output): a present field that disagrees, conflicts or
 // cannot be read refuses; only genuine absence falls through to the captured-follow fallback below.
 if(evidence.shortlinkPresent&&evidence.shortCode!==item.code)return bad('original_code_mismatch',{tmdb});
 if(evidence.canonicalPath&&evidence.canonicalPath!==evidence.path)return bad('canonical_mismatch',{tmdb});
 if(evidence.ogPathState==='conflict')return bad('og_url_conflict',{tmdb});
 if(evidence.ogPathState==='invalid'||evidence.ogPathState==='foreign')return bad('og_url_'+evidence.ogPathState,{tmdb});
 if(evidence.ogPathState==='ok'&&evidence.ogPath!==evidence.path)return bad('og_url_disagrees_with_landing',{tmdb});
 if(evidence.boxdCodeState==='conflict')return bad('code_conflict',{tmdb});
 if(evidence.boxdCodeState==='invalid'||evidence.boxdCodeState==='foreign')return bad('code_'+evidence.boxdCodeState,{tmdb});
 if(evidence.boxdCodeState==='ok'&&evidence.boxdCode!==item.code)return bad('original_code_mismatch',{tmdb});
 // The captured follow's own provenance. Present, it must name this item whatever the page says; absent,
 // it is required exactly when the page itself named no code (no shortlink, no readable page code field),
 // because then the follow is the only tie between this answer and the item's original code.
 const followCode=fetched.followCode===undefined?null:fetched.followCode;
 if(followCode!==null&&followCode!==item.code)return bad('original_code_mismatch',{tmdb});
 const pageNamesCode=evidence.shortlinkPresent||evidence.boxdCodeState==='ok';
 if(!pageNamesCode&&followCode!==item.code)return bad(followCode===null?'follow_provenance_missing':'original_code_mismatch',{tmdb});
 if(intended!==null&&intended!==tmdb)return bad('source_changed',{tmdb,intendedTmdb:intended});
 if(historical!==null&&historical!==tmdb)return bad('historical_alias_conflict',{tmdb,historicalTmdb:historical});
 const observedAt=check.observedAt??clockOf(now)();
 if(typeof observedAt!=='string'||!Number.isFinite(Date.parse(observedAt)))return {state:'refused',reason:'invalid_observation_time',retryClass:'transport'};
 const slug=String(evidence.path||'').replace(/^\/film\/|\/$/g,'');
 const year=evidence.years[0]??null;
 const root=await attachRoot({lid:item.code,slug,path:evidence.path,tmdb,title:evidence.title,year,finalUrl:String(fetched.landing?.href??fetched.landing),detail:check.detail?.detail,scheme});
 if(!root)return bad('proof_root_unavailable',{tmdb});
 // The live step's legacy digest of the same check, kept as route provenance on the evidence row only
 // (replay compatibility with rows the old writer recorded; the root above is the proof).
 const legacyDigest=await sha256Hex({code:item.code,path:evidence.path,tmdb,title:evidence.title,year,source:'letterboxd_rated_archive_page'});
 return {state:'verified',code:item.code,archiveSha256:item.archiveSha256,tmdb,scheme,title:evidence.title,year,path:evidence.path,slug,proofDigest:root.root,legacyDigest,observedAt};
}

// The root this check records under: the ONE common attach root, unless a legacy row of the same source
// already stands — the archive route's own legacy digest (short-code subject, this archive's scope) or the
// Diary/Watchlist legacy digest of the same page (lid subject, no scope), probed in that order exactly as
// the older coordinator's evidence adoption does. An existing legacy row is adopted (ONE root per source,
// never independent corroboration beside it); only an ABSENT ledger means no legacy row, and an unreadable
// probe throws (fail closed, never mint a second root). Returns the adopted root or the common proof root.
export async function ratedLegacyRoot(env,verified){
 if(!verified||verified.state!=='verified'||typeof verified.proofDigest!=='string')return null;
 if(verified.scheme==='tmdb_tv')return verified.proofDigest;
 if((await identityEvidenceStatus(env))==='absent')return verified.proofDigest;
 const probe=async(route,subject,root,sourceScope)=>{
  if(!root)return null;
  const plan=await planIdentityEvidence({subject,relation:'same_work',object:{kind:verified.scheme==='tmdb_tv'?'tmdb_tv':'tmdb_movie',value:verified.tmdb},polarity:'asserts',route,method:'page_check',sourceRoot:root,sourceRef:'rated-legacy-probe',sourceScope,observedAt:verified.observedAt});
  return await readEvidence(env,plan.evidenceKey)?root:null;
 };
 const own=await probe('letterboxd_rated_archive',{kind:'letterboxd_short_code',value:verified.code},verified.legacyDigest,verified.archiveSha256);
 if(own)return own;
 if(verified.slug){
  const diaryLegacy=await sha256Hex({lid:verified.code,slug:verified.slug,path:verified.path,tmdb:verified.tmdb,title:verified.title,year:verified.year,source:'letterboxd_diary_page'});
  for(const route of ['ratings_diary','watchlist_admission']){
   const hit=await probe(route,{kind:'letterboxd_lid',value:verified.code},diaryLegacy,null);
   if(hit)return hit;
  }
 }
 return verified.proofDigest;
}

// The positive page-check evidence of a verified verdict: exactly the row the coordinator accepts for this
// pair (subject the letterboxd id, object the tmdb movie), on the rated-archive route and scoped to the
// archive, rooted in the proof digest. `sourceRef` keeps the archive and the legacy digest as provenance.
export async function ratedArchiveEvidence(verified){
 if(!verified||verified.state!=='verified')throw Object.assign(new Error('rated_archive_not_verified'),{code:'film_person_invalid'});
 return planIdentityEvidence({
  subject:{kind:'letterboxd_lid',value:verified.code},
  relation:'same_work',
  object:{kind:verified.scheme==='tmdb_tv'?'tmdb_tv':'tmdb_movie',value:verified.tmdb},
  polarity:'asserts',
  route:RATED_UNIFIED_ROUTE,
  method:'page_check',
  sourceRoot:verified.proofDigest,
  sourceRef:'rated-archive-unified:'+verified.archiveSha256.slice(0,12)+':legacy:'+verified.legacyDigest,
  sourceScope:verified.archiveSha256,
  observedAt:verified.observedAt,
 });
}

// ONE archive item through the unified coordinator. `input` is `{item, check, tools, now?, policy?}` and
// `options` is `{fenceOldWriter}` (see the header: required, exact-true, source-specific). The result is the
// coordinator's own outcome (admitted | attached | present | conflict | refused | wait | redirect |
// deferred | unknown | failed | history_exhausted) plus `{code, archiveSha256}`, or this adapter's typed
// refusal / source-unavailable outcome when the check itself does not verify. Nothing is written on a
// refusal before the coordinator is called, and no rating or candidate state is written on any outcome.
export async function admitRatedArchiveUnified(env,{item,check,tools,now,policy}={},options={}){
 // The fence is read before anything else that could matter, and only an exact true proceeds: a missing or
 // throwing fence is the same refusal, before any read of a Film and before any effect.
 let fenced=false;
 try{fenced=typeof options.fenceOldWriter==='function'&&await options.fenceOldWriter()===true;}
 catch{fenced=false;}
 if(!fenced)return refused(item,'old_writer_not_fenced');
 const seenRaw=check?.verified?.state==='verified'?check.verified:await classifyRatedArchiveCheck(item,check,{tools,now});
 if(seenRaw.state==='unavailable')return {...unavailable(item,seenRaw.reason),retryClass:seenRaw.retryClass};
 if(seenRaw.state!=='verified'){
  const out={...refused(item,seenRaw.reason,{retryClass:seenRaw.retryClass})};
  if(seenRaw.retryClass==='transport')out.terminal=false;
  else if(seenRaw.retryClass==='gone')out.terminal=false;
  if(seenRaw.tmdb)out.tmdb=seenRaw.tmdb;
  return out;
 }
 const seen=check?.verified?.state==='verified'?seenRaw:{...seenRaw,proofDigest:await ratedLegacyRoot(env,seenRaw)||seenRaw.proofDigest};
 let evidence;
 try{evidence=await ratedArchiveEvidence(seen);}
 catch{return refused(item,'evidence_invalid',{tmdb:seen.tmdb});}
 const pair={tmdb:seen.tmdb,scheme:seen.scheme||'tmdb',lid:seen.code,kind:'page_check',proofDigest:seen.proofDigest,sourceCode:seen.code,title:seen.title,year:seen.year};
 const out=await admitUnified(env,{pair,evidence,now,policy});
 return {...out,code:seen.code,archiveSha256:seen.archiveSha256};
}
